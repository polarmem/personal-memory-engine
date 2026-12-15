/**
 * Episodic & Semantic Memory Store with Atomic D1 FTS5, Version Snapshots,
 * Evidence Junction, Vector Index + Outbox, and Cascade Deletion.
 * Strictly conforms to `0001_initial.sql`, ADR-001, ADR-003, ADR-004.
 */

import {
  classifySensitivity,
  detectMemoryPoisoning,
  normalizeForFtsDocument,
} from '@pme/shared';
import type {
  ConversationSession,
  Episode,
  EpistemicType,
  MemoryCategory,
  MemoryEvidenceRecord,
  MemoryRecord,
  MemoryStatus,
  MemoryVersionRecord,
  ModelRoutingConfig,
  ProviderId,
  ReviewStatus,
  SensitivityLevel,
} from '@pme/shared';
import type { AuthContext, WorkerEnv } from '../env.js';
import { eligibleMemory } from './temporal.js';
import { generateId, sha256Hex } from '../auth/crypto.js';
import { writeAuditLog } from '../auth/middleware.js';
import {
  callEmbeddingModel,
  DEFAULT_MODEL_ROUTING,
  embeddingSpaceForRoute,
  getDecryptedProviderKey,
} from '../gateway/providers.js';
import {
  deleteMemoryVectorStatements,
  upsertMemoryVectorStatements,
} from './vectorIndex.js';

export class VersionConflictError extends Error {
  constructor(message = 'Memory version conflict') {
    super(message);
    this.name = 'VersionConflictError';
  }
}

export class MemoryPoisoningError extends Error {
  constructor(public readonly matchedRules: string[]) {
    super(`Blocked suspected memory poisoning (${matchedRules.join(', ')})`);
    this.name = 'MemoryPoisoningError';
  }
}

export interface MemoryRow {
  id: string;
  user_id: string;
  fts_rowid: number;
  content: string;
  category: MemoryCategory;
  epistemic_type: EpistemicType;
  review_status: ReviewStatus;
  status: MemoryStatus;
  sensitivity: SensitivityLevel;
  canonical_key: string | null;
  single_valued: number;
  confidence: number;
  importance: number;
  version: number;
  generation_id: number;
  conflict_with_id: string | null;
  supersedes_id: string | null;
  access_count: number;
  last_accessed_at: number | null;
  valid_from: number | null;
  valid_until: number | null;
  created_at: number;
  updated_at: number;
}

export function rowToMemoryRecord(r: MemoryRow): MemoryRecord {
  return {
    id: r.id,
    userId: r.user_id,
    content: r.content,
    category: r.category,
    epistemicType: r.epistemic_type,
    reviewStatus: r.review_status,
    status: r.status,
    sensitivity: r.sensitivity,
    canonicalKey: r.canonical_key,
    singleValued: r.single_valued === 1,
    confidence: r.confidence,
    importance: r.importance,
    version: r.version,
    generationId: r.generation_id,
    conflictWithId: r.conflict_with_id,
    supersedesId: r.supersedes_id,
    accessCount: r.access_count,
    lastAccessedAt: r.last_accessed_at,
    validFrom: r.valid_from,
    validUntil: r.valid_until,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

export async function getUserModelConfig(db: D1Database, userId: string): Promise<ModelRoutingConfig> {
  const row = await db
    .prepare('SELECT chat_json, extraction_json, embedding_json FROM model_configs WHERE user_id = ?')
    .bind(userId)
    .first<{ chat_json: string; extraction_json: string; embedding_json: string }>();

  if (!row) return structuredClone(DEFAULT_MODEL_ROUTING);
  try {
    return {
      chat: JSON.parse(row.chat_json) as ModelRoutingConfig['chat'],
      extraction: JSON.parse(row.extraction_json) as ModelRoutingConfig['extraction'],
      embedding: JSON.parse(row.embedding_json) as ModelRoutingConfig['embedding'],
    };
  } catch {
    return structuredClone(DEFAULT_MODEL_ROUTING);
  }
}

export async function embedTextForUser(
  db: D1Database,
  env: WorkerEnv,
  userId: string,
  text: string,
  preloadedConfig?: ModelRoutingConfig,
) {
  const cfg = preloadedConfig ?? (await getUserModelConfig(db, userId));
  const cred = await getDecryptedProviderKey(db, env, userId, cfg.embedding.provider);
  return callEmbeddingModel({
    route: cfg.embedding,
    text,
    apiKey: cred?.apiKey,
    endpointUrl: cred?.endpointUrl,
    env,
  });
}

// Re-embed only currently visible records; never edit or delete a memory.
export async function backfillCurrentEmbeddings(db: D1Database, env: WorkerEnv, userId: string, cursor: string, limit: number) {
  const config = await getUserModelConfig(db, userId);
  const space = embeddingSpaceForRoute(config.embedding);
  if (!space) return null;
  const { results } = await db.prepare(`SELECT m.id,m.version,m.content FROM memories m
    WHERE m.user_id=? AND m.id>? AND m.status='active' AND m.review_status IN ('confirmed','unreviewed')
      AND NOT EXISTS (SELECT 1 FROM memory_vectors v WHERE v.user_id=m.user_id AND v.memory_id=m.id
        AND v.memory_version=m.version AND v.embedding_space_id=?) ORDER BY m.id LIMIT ?`)
    .bind(userId, cursor, space.embeddingSpaceId, limit + 1).all<{id:string;version:number;content:string}>();
  const page = results.slice(0,limit);
  let indexed = 0, failed = 0;
  for (const m of page) {
    const embedded = await embedTextForUser(db, env, userId, m.content, config);
    if (!embedded) { failed++; continue; }
    const current = await db.prepare(`SELECT 1 FROM memories WHERE user_id=? AND id=? AND version=?
      AND status='active' AND review_status IN ('confirmed','unreviewed')`).bind(userId,m.id,m.version).first();
    if (!current) { failed++; continue; }
    try {
      await db.batch(upsertMemoryVectorStatements(db,{userId,memoryId:m.id,memoryVersion:m.version,
        embeddingSpaceId:space.embeddingSpaceId,vector:embedded.vector,nowMs:Date.now(),hasRemoteVectorize:!!env.VECTORIZE}));
      indexed++;
    } catch { failed++; }
  }
  return { indexed, failed, nextCursor: results.length > limit ? page.at(-1)!.id : null, embeddingSpaceId:space.embeddingSpaceId };
}

// --- Episodic Memory Store ---

export async function createConversation(
  db: D1Database,
  userId: string,
  title: string,
): Promise<ConversationSession> {
  const now = Date.now();
  const id = generateId('conv');
  await db
    .prepare(
      `INSERT INTO conversation_sessions (id, user_id, title, created_at, updated_at, closed_at)
       VALUES (?, ?, ?, ?, ?, NULL)`,
    )
    .bind(id, userId, title.trim() || 'Untitled Conversation', now, now)
    .run();

  return { id, userId, title: title.trim() || 'Untitled Conversation', createdAt: now, updatedAt: now, closedAt: null };
}

export async function listConversations(
  db: D1Database,
  userId: string,
  limit = 50,
): Promise<ConversationSession[]> {
  const { results } = await db
    .prepare(
      `SELECT id, user_id, title, created_at, updated_at, closed_at
       FROM conversation_sessions
       WHERE user_id = ?
       ORDER BY updated_at DESC, id DESC
       LIMIT ?`,
    )
    .bind(userId, Math.max(1, Math.min(200, limit)))
    .all<{
      id: string;
      user_id: string;
      title: string;
      created_at: number;
      updated_at: number;
      closed_at: number | null;
    }>();

  return results.map((r) => ({
    id: r.id,
    userId: r.user_id,
    title: r.title,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    closedAt: r.closed_at,
  }));
}

export interface AppendEpisodeInput {
  userId: string;
  sessionId: string;
  role: 'user' | 'assistant' | 'system_import';
  content: string;
  source: 'web' | 'mcp' | 'api' | 'import';
  provider?: ProviderId | null;
  modelId?: string | null;
  eventType?: 'message' | 'milestone' | 'import';
  importanceHint?: number;
  modality?: 'text' | 'image' | 'audio' | 'document';
  artifactRef?: string | null;
  metadata?: Record<string, string | number | boolean | null>;
}

export async function prepareEpisode(input: AppendEpisodeInput, id = generateId('ep'), now = Date.now()): Promise<Episode> {
  return {
    id, userId: input.userId, sessionId: input.sessionId, role: input.role,
    content: input.content, contentSha256: await sha256Hex(input.content),
    modality: input.modality ?? 'text', artifactRef: input.artifactRef ?? null,
    source: input.source, provider: input.provider ?? null, modelId: input.modelId ?? null,
    eventType: input.eventType ?? 'message',
    importanceHint: Math.max(0, Math.min(1, input.importanceHint ?? 0.5)),
    metadata: input.metadata ?? {}, createdAt: now,
  };
}

// Both chat and imports must invalidate the old summary in the append transaction.
export function episodeAppendStatements(db: D1Database, episodes: Episode[]) {
  const last = episodes.at(-1);
  if (!last || episodes.some(ep => ep.userId !== last.userId || ep.sessionId !== last.sessionId)) {
    throw new Error('Expected one non-empty session batch');
  }
  return [
    ...episodes.map(ep => db.prepare(`INSERT INTO episodes (
        id, user_id, session_id, role, content, content_sha256,
        modality, artifact_ref, source, provider, model_id,
        event_type, importance_hint, metadata_json, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .bind(ep.id, ep.userId, ep.sessionId, ep.role, ep.content, ep.contentSha256,
        ep.modality, ep.artifactRef, ep.source, ep.provider, ep.modelId,
        ep.eventType, ep.importanceHint, JSON.stringify(ep.metadata), ep.createdAt)),
    db.prepare('UPDATE conversation_sessions SET updated_at = max(updated_at, ?) WHERE user_id = ? AND id = ?')
      .bind(last.createdAt, last.userId, last.sessionId),
    db.prepare(`UPDATE episode_summaries SET stale=1, updated_at=max(updated_at,?)
      WHERE user_id=? AND session_id=? AND stale=0`)
      .bind(last.createdAt, last.userId, last.sessionId),
  ];
}

export async function appendEpisode(db: D1Database, input: AppendEpisodeInput): Promise<Episode> {
  const episode = await prepareEpisode(input);
  await db.batch(episodeAppendStatements(db, [episode]));
  return episode;
}

export async function listEpisodes(
  db: D1Database,
  userId: string,
  filters: { sessionId?: string; provider?: string; source?: string; limit?: number } = {},
): Promise<Episode[]> {
  const clauses = ['user_id = ?'];
  const binds: unknown[] = [userId];

  if (filters.sessionId) {
    clauses.push('session_id = ?');
    binds.push(filters.sessionId);
  }
  if (filters.provider) {
    clauses.push('provider = ?');
    binds.push(filters.provider);
  }
  if (filters.source) {
    clauses.push('source = ?');
    binds.push(filters.source);
  }

  const order = 'ORDER BY created_at DESC, id DESC';
  const limit = Math.max(1, Math.min(2000, filters.limit ?? 80));
  binds.push(limit);

  const { results } = await db
    .prepare(
      `SELECT id, user_id, session_id, role, content, content_sha256, modality, artifact_ref,
              source, provider, model_id, event_type, importance_hint, metadata_json, created_at
       FROM episodes
       WHERE ${clauses.join(' AND ')}
       ${order}
       LIMIT ?`,
    )
    .bind(...binds)
    .all<{
      id: string;
      user_id: string;
      session_id: string;
      role: Episode['role'];
      content: string;
      content_sha256: string;
      modality: Episode['modality'];
      artifact_ref: string | null;
      source: Episode['source'];
      provider: ProviderId | null;
      model_id: string | null;
      event_type: Episode['eventType'];
      importance_hint: number;
      metadata_json: string;
      created_at: number;
    }>();

  const mapped = results.map((r) => ({
    id: r.id,
    userId: r.user_id,
    sessionId: r.session_id,
    role: r.role,
    content: r.content,
    contentSha256: r.content_sha256,
    modality: r.modality,
    artifactRef: r.artifact_ref,
    source: r.source,
    provider: r.provider,
    modelId: r.model_id,
    eventType: r.event_type,
    importanceHint: r.importance_hint,
    metadata: JSON.parse(r.metadata_json) as Episode['metadata'],
    createdAt: r.created_at,
  }));

  // For single-session chronological rendering, fetch newest N first then reverse to chronological order
  return filters.sessionId ? mapped.reverse() : mapped;
}

// --- Semantic Memory Store ---

export async function allocateFtsRowId(db: D1Database): Promise<number> {
  const row = await db
    .prepare('UPDATE fts_rowid_seq SET last_id = last_id + 1 WHERE singleton = 1 RETURNING last_id')
    .first<{ last_id: number }>();
  if (!row) throw new Error('Failed to allocate fts_rowid');
  return row.last_id;
}

export interface CreateMemoryInput {
  content: string;
  category: MemoryCategory;
  epistemicType?: EpistemicType;
  reviewStatus?: ReviewStatus;
  sensitivity?: SensitivityLevel;
  canonicalKey?: string | null;
  singleValued?: boolean;
  confidence?: number;
  importance?: number;
  validFrom?: number | null;
  validUntil?: number | null;
  conflictWithId?: string | null;
  supersedesId?: string | null;
  evidence?: Array<{ episodeId: string; quote: string; charStart: number; charEnd: number }>;
  preloaded?: { modelConfig?: ModelRoutingConfig; generationId?: number };
}

export async function createMemory(
  db: D1Database,
  env: WorkerEnv,
  auth: AuthContext,
  input: CreateMemoryInput,
): Promise<MemoryRecord> {
  const content = input.content.trim();
  const poisoning = detectMemoryPoisoning(content);
  if (poisoning.blocked) {
    await writeAuditLog(db, {
      userId: auth.userId,
      actorType: auth.actorType,
      actorId: auth.actorId,
      action: 'memory.poisoning_blocked',
      severity: 'warning',
      resourceType: 'memory',
      resourceId: null,
      detail: { rules: poisoning.matchedRules.join(',') },
    });
    throw new MemoryPoisoningError(poisoning.matchedRules);
  }

  const now = Date.now();
  const id = generateId('mem');
  const ftsRowId = await allocateFtsRowId(db);
  let generationId = input.preloaded?.generationId;
  if (generationId === undefined) {
    const userRow = await db
      .prepare('SELECT restore_generation FROM users WHERE id = ?')
      .bind(auth.userId)
      .first<{ restore_generation: number }>();
    generationId = userRow?.restore_generation ?? 0;
  }

  const epistemicType: EpistemicType = input.epistemicType ?? 'user_statement';
  const sensitivity: SensitivityLevel = input.sensitivity ?? classifySensitivity(content, input.category);
  let confidence = Math.max(0.05, Math.min(1, input.confidence ?? (epistemicType === 'model_inference' ? 0.6 : 0.9)));
  if (epistemicType === 'model_inference') {
    confidence = Math.min(0.65, confidence);
  }
  const reviewStatus: ReviewStatus =
    input.reviewStatus ??
    (epistemicType === 'model_inference' && sensitivity === 'sensitive'
      ? 'pending_confirmation'
      : 'unreviewed');

  const record: MemoryRecord = {
    id,
    userId: auth.userId,
    content,
    category: input.category,
    epistemicType,
    reviewStatus,
    status: 'active',
    sensitivity,
    canonicalKey: input.canonicalKey ?? null,
    singleValued: Boolean(input.singleValued),
    confidence,
    importance: Math.max(0, Math.min(1, input.importance ?? 0.7)),
    version: 1,
    generationId,
    conflictWithId: input.conflictWithId ?? null,
    supersedesId: input.supersedesId ?? null,
    accessCount: 0,
    lastAccessedAt: null,
    validFrom: input.validFrom ?? null,
    validUntil: input.validUntil ?? null,
    createdAt: now,
    updatedAt: now,
  };

  const embedded = await embedTextForUser(db, env, auth.userId, content, input.preloaded?.modelConfig);
  const ftsTokens = normalizeForFtsDocument(content);

  const stmts: D1PreparedStatement[] = [
    db
      .prepare(
        `INSERT INTO memories (
          id, user_id, fts_rowid, content, category, epistemic_type, review_status,
          status, sensitivity, canonical_key, single_valued, confidence, importance,
          version, generation_id, conflict_with_id, supersedes_id,
          access_count, last_accessed_at, valid_from, valid_until, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, NULL, ?, ?, ?, ?)`,
      )
      .bind(
        record.id,
        record.userId,
        ftsRowId,
        record.content,
        record.category,
        record.epistemicType,
        record.reviewStatus,
        record.status,
        record.sensitivity,
        record.canonicalKey,
        record.singleValued ? 1 : 0,
        record.confidence,
        record.importance,
        record.version,
        record.generationId,
        record.conflictWithId,
        record.supersedesId,
        record.validFrom,
        record.validUntil,
        record.createdAt,
        record.updatedAt,
      ),
    db
      .prepare(
        `INSERT INTO memory_versions (user_id, memory_id, version, snapshot_json, created_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .bind(record.userId, record.id, record.version, JSON.stringify(record), now),
    db
      .prepare(
        `INSERT INTO memories_fts (rowid, content_tokens, category, user_id, memory_id)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .bind(ftsRowId, ftsTokens, record.category, record.userId, record.id),
  ];

  for (const ev of input.evidence ?? []) {
    stmts.push(
      db
        .prepare(
          `INSERT INTO memory_evidence (id, user_id, memory_id, memory_version, episode_id, quote, char_start, char_end, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(generateId('ev'), record.userId, record.id, 1, ev.episodeId, ev.quote, ev.charStart, ev.charEnd, now),
    );
  }

  if (embedded) {
    stmts.push(
      ...upsertMemoryVectorStatements(db, {
        userId: record.userId,
        memoryId: record.id,
        memoryVersion: 1,
        embeddingSpaceId: embedded.embeddingSpaceId,
        vector: embedded.vector,
        nowMs: now,
        hasRemoteVectorize: Boolean(env.VECTORIZE),
      }),
    );
  }

  stmts.push(
    db
      .prepare(
        `INSERT INTO audit_logs (id, user_id, actor_type, actor_id, action, severity, resource_type, resource_id, detail_json, created_at)
         VALUES (?, ?, ?, ?, 'memory.created', 'info', 'memory', ?, ?, ?)`,
      )
      .bind(
        generateId('audit'),
        auth.userId,
        auth.actorType,
        auth.actorId,
        record.id,
        JSON.stringify({ category: record.category, epistemicType: record.epistemicType, version: 1 }),
        now,
      ),
  );

  await db.batch(stmts);

  return record;
}

export async function listMemories(
  db: D1Database,
  userId: string,
  filters: {
    status?: string;
    category?: string;
    epistemicType?: string;
    reviewStatus?: string;
    q?: string;
    limit?: number;
  } = {},
): Promise<MemoryRecord[]> {
  const clauses = ['user_id = ?'];
  const binds: unknown[] = [userId];

  if (filters.status) {
    clauses.push('status = ?');
    binds.push(filters.status);
  } else {
    clauses.push("status <> 'deleted'");
  }
  if (filters.category) {
    clauses.push('category = ?');
    binds.push(filters.category);
  }
  if (filters.epistemicType) {
    clauses.push('epistemic_type = ?');
    binds.push(filters.epistemicType);
  }
  if (filters.reviewStatus) {
    clauses.push('review_status = ?');
    binds.push(filters.reviewStatus);
  }
  if (filters.q) {
    clauses.push('content LIKE ?');
    binds.push(`%${filters.q}%`);
  }

  binds.push(Math.max(1, Math.min(200, filters.limit ?? 100)));

  const { results } = await db
    .prepare(
      `SELECT * FROM memories
       WHERE ${clauses.join(' AND ')}
       ORDER BY updated_at DESC, id DESC
       LIMIT ?`,
    )
    .bind(...binds)
    .all<MemoryRow>();

  return results.map(rowToMemoryRecord);
}

export async function getMemoryDetail(
  db: D1Database,
  userId: string,
  memoryId: string,
  options: { includeEpisodeContent?: boolean } = {},
): Promise<{
  memory: MemoryRecord;
  versions: MemoryVersionRecord[];
  evidence: Array<MemoryEvidenceRecord & { episode?: Episode }>;
} | null> {
  const row = await db
    .prepare('SELECT * FROM memories WHERE user_id = ? AND id = ?')
    .bind(userId, memoryId)
    .first<MemoryRow>();
  if (!row) return null;

  const isDeleted = row.status === 'deleted';
  const includeEpisodeContent = Boolean(options.includeEpisodeContent) && !isDeleted;

  const [verRes, evRes] = await db.batch([
    db
      .prepare(
        `SELECT user_id, memory_id, version, snapshot_json, created_at
         FROM memory_versions
         WHERE user_id = ? AND memory_id = ?
         ORDER BY version DESC`,
      )
      .bind(userId, memoryId),
    db
      .prepare(
        `SELECT me.user_id, me.memory_id, me.memory_version, me.episode_id, me.quote, me.char_start, me.char_end,
                ep.session_id, ep.role, ep.content AS ep_content, ep.content_sha256, ep.modality, ep.artifact_ref,
                ep.source, ep.provider, ep.model_id, ep.event_type, ep.importance_hint, ep.metadata_json, ep.created_at AS ep_created_at
         FROM memory_evidence me
         LEFT JOIN episodes ep ON ep.user_id = me.user_id AND ep.id = me.episode_id
         WHERE me.user_id = ? AND me.memory_id = ?
         ORDER BY me.memory_version DESC, me.created_at DESC`,
      )
      .bind(userId, memoryId),
  ]);

  const versions = (verRes?.results as Array<{
    user_id: string;
    memory_id: string;
    version: number;
    snapshot_json: string;
    created_at: number;
  }> ?? []).map((v) => {
    const snap = JSON.parse(v.snapshot_json) as MemoryRecord;
    return {
      userId: v.user_id,
      memoryId: v.memory_id,
      version: v.version,
      snapshot: isDeleted ? { ...snap, status: 'deleted' as const, content: '' } : snap,
      createdAt: v.created_at,
    };
  });

  const evidence = (evRes?.results as Array<{
    user_id: string;
    memory_id: string;
    memory_version: number;
    episode_id: string;
    quote: string;
    char_start: number;
    char_end: number;
    session_id: string | null;
    role: Episode['role'] | null;
    ep_content: string | null;
    content_sha256: string | null;
    modality: Episode['modality'] | null;
    artifact_ref: string | null;
    source: Episode['source'] | null;
    provider: ProviderId | null;
    model_id: string | null;
    event_type: Episode['eventType'] | null;
    importance_hint: number | null;
    metadata_json: string | null;
    ep_created_at: number | null;
  }> ?? []).map((e) => ({
    userId: e.user_id,
    memoryId: e.memory_id,
    memoryVersion: e.memory_version,
    episodeId: e.episode_id,
    quote: isDeleted ? '[redacted]' : e.quote,
    charStart: e.char_start,
    charEnd: e.char_end,
    episode:
      includeEpisodeContent &&
      e.session_id &&
      e.role &&
      e.ep_content !== null &&
      e.content_sha256 &&
      e.modality &&
      e.source &&
      e.event_type
        ? {
            id: e.episode_id,
            userId: e.user_id,
            sessionId: e.session_id,
            role: e.role,
            content: e.ep_content,
            contentSha256: e.content_sha256,
            modality: e.modality,
            artifactRef: e.artifact_ref,
            source: e.source,
            provider: e.provider,
            modelId: e.model_id,
            eventType: e.event_type,
            importanceHint: e.importance_hint ?? 0.5,
            metadata: JSON.parse(e.metadata_json ?? '{}') as Episode['metadata'],
            createdAt: e.ep_created_at ?? 0,
          }
        : undefined,
  }));

  return { memory: rowToMemoryRecord(row), versions, evidence };
}

export interface UpdateMemoryInput {
  expectedVersion: number;
  content?: string;
  category?: MemoryCategory;
  sensitivity?: SensitivityLevel;
  importance?: number;
  confidence?: number;
  canonicalKey?: string | null;
  singleValued?: boolean;
  status?: MemoryStatus;
  validFrom?: number | null;
  validUntil?: number | null;
  newEvidence?: Array<{ episodeId: string; quote: string; charStart: number; charEnd: number }>;
}

export async function updateMemory(
  db: D1Database,
  env: WorkerEnv,
  auth: AuthContext,
  memoryId: string,
  input: UpdateMemoryInput,
): Promise<MemoryRecord> {
  const existing = await db
    .prepare('SELECT * FROM memories WHERE user_id = ? AND id = ?')
    .bind(auth.userId, memoryId)
    .first<MemoryRow>();

  if (!existing || existing.status === 'deleted') {
    throw new Error('Memory not found');
  }
  if (existing.version !== input.expectedVersion) {
    throw new VersionConflictError(
      `Expected version ${input.expectedVersion}, actual ${existing.version}`,
    );
  }

  const nextContent = (input.content ?? existing.content).trim();
  const poisoning = detectMemoryPoisoning(nextContent);
  if (poisoning.blocked) {
    await writeAuditLog(db, {
      userId: auth.userId,
      actorType: auth.actorType,
      actorId: auth.actorId,
      action: 'memory.poisoning_blocked',
      severity: 'warning',
      resourceType: 'memory',
      resourceId: memoryId,
      detail: { rules: poisoning.matchedRules.join(',') },
    });
    throw new MemoryPoisoningError(poisoning.matchedRules);
  }

  const now = Math.max(Date.now(), existing.updated_at);
  const nextVersion = existing.version + 1;
  const nextCategory = input.category ?? existing.category;
  const nextSensitivity = input.sensitivity ?? existing.sensitivity;
  const nextStatus = input.status ?? existing.status;

  const updated: MemoryRecord = {
    ...rowToMemoryRecord(existing),
    content: nextContent,
    category: nextCategory,
    sensitivity: nextSensitivity,
    importance: input.importance ?? existing.importance,
    confidence: input.confidence ?? existing.confidence,
    canonicalKey: input.canonicalKey !== undefined ? input.canonicalKey : existing.canonical_key,
    singleValued: input.singleValued !== undefined ? input.singleValued : existing.single_valued === 1,
    status: nextStatus,
    validFrom: input.validFrom !== undefined ? input.validFrom : existing.valid_from,
    validUntil: input.validUntil !== undefined ? input.validUntil : existing.valid_until,
    version: nextVersion,
    updatedAt: now,
  };

  const embedded = nextStatus === 'active' ? await embedTextForUser(db, env, auth.userId, nextContent) : null;
  const ftsTokens = normalizeForFtsDocument(nextContent);

  const stmts: D1PreparedStatement[] = [
    db
      .prepare(
        `UPDATE memories
         SET content = ?, category = ?, sensitivity = ?, importance = ?, confidence = ?,
             canonical_key = ?, single_valued = ?, status = ?, valid_from = ?, valid_until = ?,
             version = ?, updated_at = ?
         WHERE user_id = ? AND id = ? AND version = ?`,
      )
      .bind(
        updated.content,
        updated.category,
        updated.sensitivity,
        updated.importance,
        updated.confidence,
        updated.canonicalKey,
        updated.singleValued ? 1 : 0,
        updated.status,
        updated.validFrom,
        updated.validUntil,
        updated.version,
        updated.updatedAt,
        auth.userId,
        memoryId,
        input.expectedVersion,
      ),
    db
      .prepare(
        `INSERT INTO memory_versions (user_id, memory_id, version, snapshot_json, created_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .bind(auth.userId, memoryId, nextVersion, JSON.stringify(updated), now),
    db.prepare('DELETE FROM memories_fts WHERE rowid = ?').bind(existing.fts_rowid),
  ];

  if (nextStatus === 'active') {
    stmts.push(
      db
        .prepare(
          `INSERT INTO memories_fts (rowid, content_tokens, category, user_id, memory_id)
           VALUES (?, ?, ?, ?, ?)`,
        )
        .bind(existing.fts_rowid, ftsTokens, updated.category, auth.userId, memoryId),
    );
  }

  for (const ev of input.newEvidence ?? []) {
    stmts.push(
      db
        .prepare(
          `INSERT INTO memory_evidence (id, user_id, memory_id, memory_version, episode_id, quote, char_start, char_end, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(generateId('ev'), auth.userId, memoryId, nextVersion, ev.episodeId, ev.quote, ev.charStart, ev.charEnd, now),
    );
  }

  if (embedded && nextStatus === 'active') {
    stmts.push(
      ...upsertMemoryVectorStatements(db, {
        userId: auth.userId,
        memoryId,
        memoryVersion: nextVersion,
        embeddingSpaceId: embedded.embeddingSpaceId,
        vector: embedded.vector,
        nowMs: now,
        hasRemoteVectorize: Boolean(env.VECTORIZE),
      }),
    );
  } else if (nextStatus !== 'active') {
    stmts.push(
      ...deleteMemoryVectorStatements(db, {
        userId: auth.userId,
        memoryId,
        memoryVersion: nextVersion,
        nowMs: now,
        hasRemoteVectorize: Boolean(env.VECTORIZE),
      }),
    );
  }

  const batchRes = await db.batch(stmts);
  if ((batchRes[0]?.meta.changes ?? 0) !== 1) {
    throw new VersionConflictError();
  }

  await writeAuditLog(db, {
    userId: auth.userId,
    actorType: auth.actorType,
    actorId: auth.actorId,
    action: 'memory.updated',
    severity: 'info',
    resourceType: 'memory',
    resourceId: memoryId,
    detail: { fromVersion: input.expectedVersion, toVersion: nextVersion, status: nextStatus },
  });

  return updated;
}

export async function reviewMemory(
  db: D1Database,
  env: WorkerEnv,
  auth: AuthContext,
  memoryId: string,
  expectedVersion: number,
  action: 'confirm' | 'reject',
): Promise<MemoryRecord> {
  const existing = await db
    .prepare('SELECT * FROM memories WHERE user_id = ? AND id = ?')
    .bind(auth.userId, memoryId)
    .first<MemoryRow>();

  if (!existing || existing.status === 'deleted') throw new Error('Memory not found');
  if (existing.version !== expectedVersion) throw new VersionConflictError();

  const now = Math.max(Date.now(), existing.updated_at);
  const nextVersion = existing.version + 1;
  const nextReview: ReviewStatus = action === 'confirm' ? 'confirmed' : 'rejected';

  // ADR-003: preserve epistemic_type verbatim while changing review_status
  const updated: MemoryRecord = {
    ...rowToMemoryRecord(existing),
    reviewStatus: nextReview,
    version: nextVersion,
    updatedAt: now,
  };

  const stmts: D1PreparedStatement[] = [
    db
      .prepare(
        `UPDATE memories SET review_status = ?, version = ?, updated_at = ?
         WHERE user_id = ? AND id = ? AND version = ?`,
      )
      .bind(nextReview, nextVersion, now, auth.userId, memoryId, expectedVersion),
    db
      .prepare(
        `INSERT INTO memory_versions (user_id, memory_id, version, snapshot_json, created_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .bind(auth.userId, memoryId, nextVersion, JSON.stringify(updated), now),
  ];

  // Keep version-bound vector index synchronized on review so confirmed inferences become vector-searchable
  if (action === 'confirm' && updated.status === 'active') {
    const embedded = await embedTextForUser(db, env, auth.userId, updated.content);
    if (embedded) {
      stmts.push(
        ...upsertMemoryVectorStatements(db, {
          userId: auth.userId,
          memoryId,
          memoryVersion: nextVersion,
          embeddingSpaceId: embedded.embeddingSpaceId,
          vector: embedded.vector,
          nowMs: now,
          hasRemoteVectorize: Boolean(env.VECTORIZE),
        }),
      );
    }
  } else if (action === 'reject') {
    stmts.push(
      ...deleteMemoryVectorStatements(db, {
        userId: auth.userId,
        memoryId,
        memoryVersion: nextVersion,
        nowMs: now,
        hasRemoteVectorize: Boolean(env.VECTORIZE),
      }),
    );
  }

  const res = await db.batch(stmts);
  if ((res[0]?.meta.changes ?? 0) !== 1) throw new VersionConflictError();

  await writeAuditLog(db, {
    userId: auth.userId,
    actorType: auth.actorType,
    actorId: auth.actorId,
    action: action === 'confirm' ? 'memory.confirmed' : 'memory.rejected',
    severity: 'info',
    resourceType: 'memory',
    resourceId: memoryId,
    detail: { epistemicType: updated.epistemicType, reviewStatus: nextReview, version: nextVersion },
  });

  return updated;
}

export async function deleteMemory(
  db: D1Database,
  env: WorkerEnv,
  auth: AuthContext,
  memoryId: string,
  expectedVersion: number,
  suppressReextraction = true,
): Promise<{ ok: true }> {
  const existing = await db
    .prepare('SELECT * FROM memories WHERE user_id = ? AND id = ?')
    .bind(auth.userId, memoryId)
    .first<MemoryRow>();

  if (!existing || existing.status === 'deleted') {
    throw new Error('Memory not found');
  }
  if (existing.version !== expectedVersion) {
    throw new VersionConflictError();
  }

  const now = Math.max(Date.now(), existing.updated_at);
  const nextVersion = existing.version + 1;
  const contentHash = await sha256Hex(existing.content);

  const deletedSnapshot: MemoryRecord = {
    ...rowToMemoryRecord(existing),
    content: '',
    status: 'deleted',
    version: nextVersion,
    updatedAt: now,
  };

  const stmts: D1PreparedStatement[] = [
    db
      .prepare(
        `UPDATE memories SET status = 'deleted', content = '', version = ?, updated_at = ?
         WHERE user_id = ? AND id = ? AND version = ?`,
      )
      .bind(nextVersion, now, auth.userId, memoryId, expectedVersion),
    db
      .prepare(
        `INSERT INTO memory_versions (user_id, memory_id, version, snapshot_json, created_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .bind(auth.userId, memoryId, nextVersion, JSON.stringify(deletedSnapshot), now),
    // Keep the version keys needed for provenance, but erase every historical body.
    db.prepare(`UPDATE memory_versions
      SET snapshot_json = json_set(snapshot_json, '$.content', '', '$.status', 'deleted')
      WHERE user_id = ? AND memory_id = ? AND version < ?`)
      .bind(auth.userId, memoryId, nextVersion),
    db.prepare('DELETE FROM memories_fts WHERE rowid = ?').bind(existing.fts_rowid),
    ...deleteMemoryVectorStatements(db, {
      userId: auth.userId,
      memoryId,
      memoryVersion: nextVersion,
      nowMs: now,
      hasRemoteVectorize: Boolean(env.VECTORIZE),
    }),
    db
      .prepare(
        `UPDATE graph_entities SET summary = '', updated_at = max(created_at, ?)
         WHERE user_id = ? AND id IN (
           SELECT entity_id FROM memory_entity_links WHERE user_id = ? AND memory_id = ?
         ) AND summary = ?`,
      )
      .bind(now, auth.userId, auth.userId, memoryId, existing.content),
    db
      .prepare('DELETE FROM memory_entity_links WHERE user_id = ? AND memory_id = ?')
      .bind(auth.userId, memoryId),
    db
      .prepare(
`UPDATE graph_edges AS g SET version=version+1,updated_at=max(updated_at,?1),status=CASE
           WHEN g.status='active' AND NOT EXISTS (SELECT 1 FROM memories m WHERE m.user_id=g.user_id
             AND m.id=g.evidence_memory_id AND ${eligibleMemory}) AND NOT EXISTS (
             SELECT 1 FROM graph_edge_events ev JOIN memory_evidence me ON me.user_id=ev.user_id AND me.id=ev.evidence_id
             JOIN memories m ON m.user_id=me.user_id AND m.id=me.memory_id
             WHERE ev.user_id=g.user_id AND ev.edge_id=g.id AND ev.event_type='assert' AND ${eligibleMemory}
           ) THEN 'outdated' ELSE g.status END
         WHERE g.user_id=?2 AND (g.evidence_memory_id=?3 OR g.id IN (SELECT ev.edge_id FROM graph_edge_events ev
           JOIN memory_evidence me ON me.user_id=ev.user_id AND me.id=ev.evidence_id WHERE me.user_id=?2 AND me.memory_id=?3))`,

      )
      .bind(now, auth.userId, memoryId),
    db
      .prepare(
        `UPDATE episode_summaries SET stale = 1, updated_at = max(created_at, ?)
         WHERE user_id = ? AND id IN (
           SELECT se.summary_id FROM summary_episodes se
           JOIN memory_evidence me ON me.user_id = se.user_id AND me.episode_id = se.episode_id
           WHERE me.user_id = ? AND me.memory_id = ?
         )`,
      )
      .bind(now, auth.userId, auth.userId, memoryId),
    db
      .prepare(
        `INSERT INTO deleted_tombstones (id, user_id, memory_id, canonical_key, content_sha256, suppress_reextraction, deleted_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        generateId('tomb'),
        auth.userId,
        memoryId,
        existing.canonical_key,
        contentHash,
        suppressReextraction ? 1 : 0,
        now,
      ),
  ];

  const res = await db.batch(stmts);
  if ((res[0]?.meta.changes ?? 0) !== 1) {
    throw new VersionConflictError();
  }

  await writeAuditLog(db, {
    userId: auth.userId,
    actorType: auth.actorType,
    actorId: auth.actorId,
    action: 'memory.deleted',
    severity: 'info',
    resourceType: 'memory',
    resourceId: memoryId,
    detail: { suppressReextraction, version: nextVersion },
  });

  return { ok: true };
}
