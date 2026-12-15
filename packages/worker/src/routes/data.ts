/**
 * Data Portability (Uncapped Export / Atomic Transactional Restore with Tombstone
 * Reconciliation) and Authorized Historical Episode Import.
 *
 * Security & Reliability invariants (hardened per Codex REV-002):
 * - Exports strictly exclude password hashes, salts, auth sessions, API tokens, and encrypted LLM keys.
 * - Export includes ALL user conversations, episodes, summaries, summary links, and tombstones (no 200-row cap).
 * - Restore pre-validates references & episode SHA-256 hashes, reconciles live + archived deletion
 *   tombstones (preventing forgotten memories from resurrecting), computes embeddings BEFORE mutating D1,
 *   and executes clear + full replacement inside ONE atomic `db.batch()` transaction so any failure rolls back cleanly.
 */

import { z } from 'zod';
import {
  providerSchema,
  backupArchiveSchema,
  backupArchiveV2Schema,
  normalizeForFtsDocument,
} from '@pme/shared';
import type {
  AuditLogRecord,
  BackupArchiveV2,
  ConsolidationRunRecord,
  ConversationSession,
  Episode,
  EpisodeSummary,
  GraphEdgeRecord,
  GraphEntity,
  MemoryEntityLink,
  MemoryRecord,
  MemoryVersionRecord,
  ProviderId,
  UsageLedgerRecord,
  User,
} from '@pme/shared';
import type { AuthContext, WorkerEnv } from '../env.js';
import { generateId, sha256Hex } from '../auth/crypto.js';
import { writeAuditLog } from '../auth/middleware.js';
import { DEFAULT_MODEL_ROUTING } from '../gateway/providers.js';
import {
  allocateFtsRowId,
  episodeAppendStatements,
  prepareEpisode,
  embedTextForUser,
  rowToMemoryRecord,
  type MemoryRow,
} from '../memory/store.js';
import { nameStatements } from '../memory/temporal.js';
import { extractAndStoreFromEpisode } from '../memory/retrieval.js';
import { upsertMemoryVectorStatements } from '../memory/vectorIndex.js';

export async function exportBackupArchive(
  db: D1Database,
  auth: AuthContext,
): Promise<BackupArchiveV2> {
  const userId = auth.userId;
  // Consistent single-batch snapshot of all restorable user tables (REV-002: single D1 batch!)
  const batchResults = await db.batch([
    db.prepare('SELECT id, email, daily_usd_limit, restore_generation, created_at FROM users WHERE id = ?').bind(userId),
    db.prepare('SELECT chat_json, extraction_json, embedding_json FROM model_configs WHERE user_id = ?').bind(userId),
    db.prepare('SELECT id, user_id, title, created_at, updated_at, closed_at FROM conversation_sessions WHERE user_id = ? ORDER BY created_at ASC').bind(userId),
    db.prepare('SELECT * FROM episodes WHERE user_id = ? ORDER BY created_at ASC').bind(userId),
    db.prepare('SELECT * FROM episode_summaries WHERE user_id = ?').bind(userId),
    db.prepare('SELECT user_id, summary_id, episode_id FROM summary_episodes WHERE user_id = ?').bind(userId),
    db.prepare('SELECT * FROM memories WHERE user_id = ?').bind(userId),
    // Also protect exports from deletions made before historical snapshots were scrubbed.
    db.prepare(`SELECT v.user_id, v.memory_id, v.version, v.created_at,
        CASE WHEN m.status = 'deleted' THEN json_set(v.snapshot_json, '$.content', '', '$.status', 'deleted')
             ELSE v.snapshot_json END AS snapshot_json
      FROM memory_versions v JOIN memories m ON m.user_id = v.user_id AND m.id = v.memory_id
      WHERE v.user_id = ?`).bind(userId),
    db.prepare(`SELECT me.* FROM memory_evidence me JOIN memories m ON me.user_id=m.user_id AND me.memory_id=m.id WHERE me.user_id=? AND m.status<>'deleted' AND m.review_status<>'rejected' AND NOT EXISTS (SELECT 1 FROM deleted_tombstones t WHERE t.user_id=m.user_id AND t.memory_id=m.id AND t.suppress_reextraction=1)`).bind(userId),
    db.prepare('SELECT * FROM graph_entities WHERE user_id = ?').bind(userId),
    db.prepare('SELECT * FROM graph_edges WHERE user_id = ?').bind(userId),
    db.prepare('SELECT user_id, memory_id, entity_id, role FROM memory_entity_links WHERE user_id = ?').bind(userId),
    db.prepare('SELECT user_id, memory_id, canonical_key, content_sha256, suppress_reextraction, deleted_at FROM deleted_tombstones WHERE user_id = ?').bind(userId),
    db.prepare('SELECT * FROM consolidation_runs WHERE user_id = ? ORDER BY started_at DESC LIMIT 200').bind(userId),
    db.prepare('SELECT * FROM audit_logs WHERE user_id = ? ORDER BY created_at DESC LIMIT 500').bind(userId),
    db.prepare('SELECT * FROM usage_ledger WHERE user_id = ? ORDER BY created_at DESC LIMIT 500').bind(userId),
    db.prepare('SELECT id,user_id AS userId,edge_id AS edgeId,event_type AS eventType,evidence_id AS evidenceId,created_at AS createdAt FROM graph_edge_events WHERE user_id=? ORDER BY created_at,id').bind(userId),
  ]);

  const userRow = (batchResults[0]?.results as Array<{
    id: string;
    email: string;
    daily_usd_limit: number;
    restore_generation: number;
    created_at: number;
  }> | undefined)?.[0];
  if (!userRow) throw new Error('User not found');

  const user: User = {
    id: userRow.id,
    email: userRow.email,
    dailyUsdLimit: userRow.daily_usd_limit,
    restoreGeneration: userRow.restore_generation,
    createdAt: userRow.created_at,
  };

  const cfgRow = (batchResults[1]?.results as Array<{
    chat_json: string;
    extraction_json: string;
    embedding_json: string;
  }> | undefined)?.[0];
  const modelConfig = cfgRow
    ? {
        chat: JSON.parse(cfgRow.chat_json),
        extraction: JSON.parse(cfgRow.extraction_json),
        embedding: JSON.parse(cfgRow.embedding_json),
      }
    : structuredClone(DEFAULT_MODEL_ROUTING);

  const convRes = { results: (batchResults[2]?.results ?? []) as Array<{ id: string; user_id: string; title: string; created_at: number; updated_at: number; closed_at: number | null }> };
  const epRes = { results: (batchResults[3]?.results ?? []) as Array<{ id: string; user_id: string; session_id: string; role: Episode['role']; content: string; content_sha256: string; modality: Episode['modality']; artifact_ref: string | null; source: Episode['source']; provider: ProviderId | null; model_id: string | null; event_type: Episode['eventType']; importance_hint: number; metadata_json: string; created_at: number }> };
  const sumRes = { results: (batchResults[4]?.results ?? []) as Array<{ id: string; user_id: string; session_id: string; content: string; stale: number; created_at: number; updated_at: number }> };
  const sumEpRes = { results: (batchResults[5]?.results ?? []) as Array<{ user_id: string; summary_id: string; episode_id: string }> };
  const memRes = { results: (batchResults[6]?.results ?? []) as MemoryRow[] };
  const verRes = { results: (batchResults[7]?.results ?? []) as Array<{ user_id: string; memory_id: string; version: number; snapshot_json: string; created_at: number }> };
  const evRes = { results: (batchResults[8]?.results ?? []) as Array<{ id:string; created_at:number; user_id: string; memory_id: string; memory_version: number; episode_id: string; quote: string; char_start: number; char_end: number }> };
  const entRes = { results: (batchResults[9]?.results ?? []) as Array<{ id: string; user_id: string; entity_type: GraphEntity['entityType']; canonical_name: string; aliases_json: string; summary: string; created_at: number; updated_at: number }> };
  const edgeRes = { results: (batchResults[10]?.results ?? []) as Array<{ version:number;review_status:GraphEdgeRecord['reviewStatus'];valid_from:number|null;valid_until:number|null; id: string; user_id: string; src_entity_id: string; dst_entity_id: string; relation_type: string; weight: number; confidence: number; evidence_memory_id: string | null; status: 'active' | 'outdated'; created_at: number; updated_at: number }> };
  const linkRes = { results: (batchResults[11]?.results ?? []) as Array<{ user_id: string; memory_id: string; entity_id: string; role: string }> };
  const tombRes = { results: (batchResults[12]?.results ?? []) as Array<{ user_id: string; memory_id: string; canonical_key: string | null; content_sha256: string; suppress_reextraction: number; deleted_at: number }> };
  const consRes = { results: (batchResults[13]?.results ?? []) as Array<{ id: string; user_id: string; started_at: number; finished_at: number | null; status: ConsolidationRunRecord['status']; counts_json: string; duration_ms: number | null }> };
  const auditRes = { results: (batchResults[14]?.results ?? []) as Array<{ id: string; user_id: string | null; actor_type: AuditLogRecord['actorType']; actor_id: string | null; action: string; severity: AuditLogRecord['severity']; resource_type: string; resource_id: string | null; detail_json: string; created_at: number }> };
  const usageRes = { results: (batchResults[15]?.results ?? []) as Array<{ id: string; user_id: string; provider: ProviderId; model_id: string; input_tokens: number; output_tokens: number; cost_usd: number; created_at: number }> };

  const conversations: ConversationSession[] = convRes.results.map((c) => ({
    id: c.id,
    userId: c.user_id,
    title: c.title,
    createdAt: c.created_at,
    updatedAt: c.updated_at,
    closedAt: c.closed_at,
  }));

  const episodes: Episode[] = epRes.results.map((r) => ({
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

  const summaries: EpisodeSummary[] = sumRes.results.map((s) => ({
    id: s.id,
    userId: s.user_id,
    sessionId: s.session_id,
    content: s.content,
    stale: s.stale === 1,
    createdAt: s.created_at,
    updatedAt: s.updated_at,
  }));

  const memories: MemoryRecord[] = memRes.results.map(rowToMemoryRecord);
  const versions: MemoryVersionRecord[] = verRes.results.map((v) => ({
    userId: v.user_id,
    memoryId: v.memory_id,
    version: v.version,
    snapshot: JSON.parse(v.snapshot_json) as MemoryRecord,
    createdAt: v.created_at,
  }));

  const evidence: BackupArchiveV2['evidence'] = evRes.results.map((e) => ({
    id:e.id,createdAt:e.created_at,
    userId: e.user_id,
    memoryId: e.memory_id,
    memoryVersion: e.memory_version,
    episodeId: e.episode_id,
    quote: e.quote,
    charStart: e.char_start,
    charEnd: e.char_end,
  }));

  const entities: GraphEntity[] = entRes.results.map((e) => ({
    id: e.id,
    userId: e.user_id,
    entityType: e.entity_type,
    canonicalName: e.canonical_name,
    aliases: JSON.parse(e.aliases_json) as string[],
    summary: e.summary,
    createdAt: e.created_at,
    updatedAt: e.updated_at,
  }));

  const edges: GraphEdgeRecord[] = edgeRes.results.map((e) => ({
    validFrom:e.valid_from,validUntil:e.valid_until,version:e.version,reviewStatus:e.review_status,
    id: e.id,
    userId: e.user_id,
    srcEntityId: e.src_entity_id,
    dstEntityId: e.dst_entity_id,
    relationType: e.relation_type,
    weight: e.weight,
    confidence: e.confidence,
    evidenceMemoryId: e.evidence_memory_id,
    status: e.status,
    createdAt: e.created_at,
    updatedAt: e.updated_at,
  }));

  const links: MemoryEntityLink[] = linkRes.results.map((l) => ({
    userId: l.user_id,
    memoryId: l.memory_id,
    entityId: l.entity_id,
    role: l.role,
  }));

  const evidenceIds=new Set(evidence.map(item=>item.id));
  const archive: BackupArchiveV2 = {
    format: 'pme_backup_v2',
    edgeEvents: (batchResults[16]!.results as BackupArchiveV2['edgeEvents']).filter(event=>evidenceIds.has(event.evidenceId)),
    exportedAt: Date.now(),
    user,
    modelConfig,
    conversations,
    episodes,
    summaries,
    summaryEpisodes: sumEpRes.results.map((se) => ({
      userId: se.user_id,
      summaryId: se.summary_id,
      episodeId: se.episode_id,
    })),
    memories,
    versions,
    evidence,
    entities,
    edges,
    links,
    tombstones: tombRes.results.map((t) => ({
      userId: t.user_id,
      memoryId: t.memory_id,
      canonicalKey: t.canonical_key,
      contentSha256: t.content_sha256,
      suppressReextraction: t.suppress_reextraction === 1,
      deletedAt: t.deleted_at,
    })),
    consolidationRuns: consRes.results.map((c) => ({
      id: c.id,
      userId: c.user_id,
      startedAt: c.started_at,
      finishedAt: c.finished_at,
      status: c.status,
      counts: JSON.parse(c.counts_json) as Record<string, number>,
      durationMs: c.duration_ms,
    })),
    auditLogs: auditRes.results.map((a) => ({
      id: a.id,
      userId: a.user_id,
      actorType: a.actor_type,
      actorId: a.actor_id,
      action: a.action,
      severity: a.severity,
      resourceType: a.resource_type,
      resourceId: a.resource_id,
      detail: JSON.parse(a.detail_json) as AuditLogRecord['detail'],
      createdAt: a.created_at,
    })),
    usage: usageRes.results.map((u) => ({
      id: u.id,
      userId: u.user_id,
      provider: u.provider,
      modelId: u.model_id,
      inputTokens: u.input_tokens,
      outputTokens: u.output_tokens,
      costUsd: u.cost_usd,
      createdAt: u.created_at,
    })),
  };

  await writeAuditLog(db, {
    userId,
    actorType: auth.actorType,
    actorId: auth.actorId,
    action: 'data.exported',
    severity: 'info',
    resourceType: 'backup',
    resourceId: null,
    detail: { memories: memories.length, episodes: episodes.length, summaries: summaries.length },
  });

  return backupArchiveV2Schema.parse(archive);
}

export async function restoreBackupArchive(
  db: D1Database,
  env: WorkerEnv,
  auth: AuthContext,
  rawArchive: unknown,
): Promise<{
  ok: true;
  restoredGeneration: number;
  suppressedByTombstones: number;
  counts: Record<string, number>;
}> {
  // Phase 1: Complete pre-validation BEFORE mutating a single row in D1!
  const archive = backupArchiveSchema.parse(rawArchive);
  const userId = auth.userId;
  const now = Date.now();

  const convIdSet = new Set(archive.conversations.map((c) => c.id));
  const epIdSet = new Set(archive.episodes.map((e) => e.id));
  const sumIdSet = new Set(archive.summaries.map((s) => s.id));
  const memIdSet = new Set(archive.memories.map((m) => m.id));
  const entIdSet = new Set(archive.entities.map((e) => e.id));

if(archive.format==='pme_backup_v2') {
    const edgeIds=new Set(archive.edges.map(edge=>edge.id));
    const evidenceById=new Map(archive.evidence.map(item=>[item.id,item]));
    const episodesById=new Map(archive.episodes.map(episode=>[episode.id,episode]));
    for(const event of archive.edgeEvents) {
      const evidence=evidenceById.get(event.evidenceId), episode=evidence && episodesById.get(evidence.episodeId);
      if(!edgeIds.has(event.edgeId)||!evidence||episode?.role!=='user'||episode.content.slice(evidence.charStart,evidence.charEnd)!==evidence.quote) throw new Error('Archive integrity error: invalid graph event evidence');
    }
  }
  for (const ep of archive.episodes) {
    if (!convIdSet.has(ep.sessionId)) {
      throw new Error(`Archive integrity error: episode ${ep.id} references missing session ${ep.sessionId}`);
    }
    const recomputedHash = await sha256Hex(ep.content);
    if (recomputedHash !== ep.contentSha256) {
      throw new Error(`Archive integrity error: episode ${ep.id} SHA-256 mismatch`);
    }
  }
  for (const sum of archive.summaries) {
    if (!convIdSet.has(sum.sessionId)) {
      throw new Error(`Archive integrity error: summary ${sum.id} references missing session ${sum.sessionId}`);
    }
  }
  for (const se of archive.summaryEpisodes) {
    if (!sumIdSet.has(se.summaryId) || !epIdSet.has(se.episodeId)) {
      throw new Error(`Archive integrity error: dangling summary_episode (${se.summaryId}, ${se.episodeId})`);
    }
  }
  for (const ev of archive.evidence) {
    if (!memIdSet.has(ev.memoryId) || !epIdSet.has(ev.episodeId)) {
      throw new Error(`Archive integrity error: dangling evidence for memory ${ev.memoryId}`);
    }
  }
  for (const ed of archive.edges) {
    if (!entIdSet.has(ed.srcEntityId) || !entIdSet.has(ed.dstEntityId)) {
      throw new Error(`Archive integrity error: edge ${ed.id} references missing entity`);
    }
  }
  for (const l of archive.links) {
    if (!memIdSet.has(l.memoryId) || !entIdSet.has(l.entityId)) {
      throw new Error(`Archive integrity error: link references missing memory or entity`);
    }
  }

  // Phase 2: Read current generation, existing FTS rows, and LIVE deletion tombstones (reconcile!)
  const [userRow, existingFts, liveTombRes] = await Promise.all([
    db
      .prepare('SELECT restore_generation FROM users WHERE id = ?')
      .bind(userId)
      .first<{ restore_generation: number }>(),
    db
      .prepare('SELECT fts_rowid FROM memories WHERE user_id = ?')
      .bind(userId)
      .all<{ fts_rowid: number }>(),
    db
      .prepare('SELECT memory_id, canonical_key, content_sha256, suppress_reextraction, deleted_at FROM deleted_tombstones WHERE user_id = ?')
      .bind(userId)
      .all<{
        memory_id: string;
        canonical_key: string | null;
        content_sha256: string;
        suppress_reextraction: number;
        deleted_at: number;
      }>(),
  ]);

  if (!userRow) throw new Error('User not found');
  const nextGen = userRow.restore_generation + 1;

  // Union live tombstones + archived tombstones so forgotten items CANNOT resurrect on older backup restore!
  const suppressedMemoryIds = new Set<string>();
  const suppressedHashes = new Set<string>();
  const suppressedKeys = new Set<string>();
  const mergedTombstones = new Map<
    string,
    { memoryId: string; canonicalKey: string | null; contentSha256: string; suppressReextraction: boolean; deletedAt: number }
  >();

  for (const t of liveTombRes.results) {
    const key = `${t.memory_id}:${t.content_sha256}`;
    mergedTombstones.set(key, {
      memoryId: t.memory_id,
      canonicalKey: t.canonical_key,
      contentSha256: t.content_sha256,
      suppressReextraction: t.suppress_reextraction === 1,
      deletedAt: t.deleted_at,
    });
  }
  for (const t of archive.tombstones) {
    const key = `${t.memoryId}:${t.contentSha256}`;
    const existingTomb = mergedTombstones.get(key);
    if (!existingTomb) {
      mergedTombstones.set(key, {
        memoryId: t.memoryId,
        canonicalKey: t.canonicalKey,
        contentSha256: t.contentSha256,
        suppressReextraction: t.suppressReextraction,
        deletedAt: t.deletedAt,
      });
    } else {
      mergedTombstones.set(key, {
        ...existingTomb,
        suppressReextraction: existingTomb.suppressReextraction || t.suppressReextraction,
        canonicalKey: existingTomb.canonicalKey ?? t.canonicalKey,
      });
    }
  }
  for (const t of mergedTombstones.values()) {
    if (t.suppressReextraction) {
      suppressedMemoryIds.add(t.memoryId);
      suppressedHashes.add(t.contentSha256);
      if (t.canonicalKey) suppressedKeys.add(t.canonicalKey);
    }
  }

  // Phase 3: Prepare all FTS rowids, reconciled memories, derived-data cleanup sets, and embeddings BEFORE mutating D1
  let suppressedByTombstones = 0;
  const suppressedInRestoreIds = new Set<string>();
  const suppressedOriginalContents = new Set<string>();
  const preparedMemories: Array<{
    ftsRowId: number;
    record: MemoryRecord;
    versions: MemoryVersionRecord[];
    embedded: Awaited<ReturnType<typeof embedTextForUser>>;
  }> = [];

  for (const m of archive.memories) {
    const ftsRowId = await allocateFtsRowId(db);
    const contentHash = m.content ? await sha256Hex(m.content) : '';
    const isSuppressed =
      m.status === 'deleted' ||
      suppressedMemoryIds.has(m.id) ||
      (contentHash !== '' && suppressedHashes.has(contentHash)) ||
      (m.singleValued && m.canonicalKey !== null && suppressedKeys.has(m.canonicalKey));

    let rewritten: MemoryRecord;
    if (isSuppressed) {
      if (m.status !== 'deleted') suppressedByTombstones++;
      suppressedInRestoreIds.add(m.id);
      if (m.content) suppressedOriginalContents.add(m.content);
      rewritten = {
        ...m,
        userId,
        generationId: nextGen,
        status: 'deleted',
        content: '',
        updatedAt: Math.max(m.updatedAt, now),
      };
    } else {
      rewritten = { ...m, userId, generationId: nextGen };
    }

    const memVersions = archive.versions
      .filter((v) => v.memoryId === m.id)
      .map((v) => ({
        ...v,
        userId,
        snapshot: isSuppressed
          ? { ...v.snapshot, userId, id: m.id, version: v.version, status: 'deleted' as const, content: '' }
          : { ...v.snapshot, userId, id: m.id, version: v.version },
      }));

    if (memVersions.length === 0 || !memVersions.some((v) => v.version === rewritten.version)) {
      memVersions.push({
        userId,
        memoryId: rewritten.id,
        version: rewritten.version,
        snapshot: rewritten,
        createdAt: rewritten.updatedAt,
      });
    }

    const embedded =
      rewritten.status === 'active' && rewritten.content.trim()
        ? await embedTextForUser(db, env, userId, rewritten.content)
        : null;

    preparedMemories.push({ ftsRowId, record: rewritten, versions: memVersions, embedded });
  }

  // Phase 4: Build ONE SINGLE ATOMIC `db.batch()` transaction (clear + restore + index rebuild).
  // Concurrency guard (REV-003): verifies restore_generation, tombstone count, AND suppressed tombstone sum
  // so competing restores, concurrent deletions, AND in-place suppression upgrades abort the entire batch!
  const expectedLiveTombstoneCount = liveTombRes.results.length;
  const expectedLiveSuppressedSum = liveTombRes.results.reduce((s, t) => s + t.suppress_reextraction, 0);
  const liveTombMap = new Map(
    liveTombRes.results.map((t) => [
      `${t.memory_id}:${t.content_sha256}`,
      { suppress: t.suppress_reextraction === 1, canonicalKey: t.canonical_key },
    ]),
  );

  const atomicStmts: D1PreparedStatement[] = [
    db
      .prepare(
        `UPDATE users
         SET restore_generation = CASE
           WHEN restore_generation = ?1
            AND (SELECT count(*) FROM deleted_tombstones WHERE user_id = ?2) = ?3
            AND (SELECT coalesce(sum(suppress_reextraction), 0) FROM deleted_tombstones WHERE user_id = ?2) = ?4
           THEN ?5 ELSE -1 END,
           updated_at = max(created_at, ?6)
         WHERE id = ?2`,
      )
      .bind(
        userRow.restore_generation,
        userId,
        expectedLiveTombstoneCount,
        expectedLiveSuppressedSum,
        nextGen,
        now,
      ),
    ...existingFts.results.map((r) => db.prepare('DELETE FROM memories_fts WHERE rowid = ?').bind(r.fts_rowid)),
    db.prepare('DELETE FROM memory_vectors WHERE user_id = ?').bind(userId),
    db.prepare('DELETE FROM memory_entity_links WHERE user_id = ?').bind(userId),
    db.prepare('DELETE FROM graph_edges WHERE user_id = ?').bind(userId),
    db.prepare('DELETE FROM graph_entities WHERE user_id = ?').bind(userId),
    db.prepare('DELETE FROM memory_evidence WHERE user_id = ?').bind(userId),
    db.prepare('DELETE FROM memory_versions WHERE user_id = ?').bind(userId),
    db.prepare('DELETE FROM memories WHERE user_id = ?').bind(userId),
    db.prepare('DELETE FROM summary_episodes WHERE user_id = ?').bind(userId),
    db.prepare('DELETE FROM episode_summaries WHERE user_id = ?').bind(userId),
    db.prepare('DELETE FROM episodes WHERE user_id = ?').bind(userId),
    db.prepare('DELETE FROM conversation_sessions WHERE user_id = ?').bind(userId),
  ];

  if (archive.modelConfig) {
    atomicStmts.push(
      db
        .prepare(
          `INSERT INTO model_configs (user_id, chat_json, extraction_json, embedding_json, updated_at)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(user_id) DO UPDATE SET
             chat_json = excluded.chat_json,
             extraction_json = excluded.extraction_json,
             embedding_json = excluded.embedding_json,
             updated_at = excluded.updated_at`,
        )
        .bind(
          userId,
          JSON.stringify(archive.modelConfig.chat),
          JSON.stringify(archive.modelConfig.extraction),
          JSON.stringify(archive.modelConfig.embedding),
          now,
        ),
    );
  }

  for (const c of archive.conversations) {
    atomicStmts.push(
      db
        .prepare(
          `INSERT INTO conversation_sessions (id, user_id, title, created_at, updated_at, closed_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .bind(c.id, userId, c.title, c.createdAt, c.updatedAt, c.closedAt),
    );
  }

  for (const ep of archive.episodes) {
    atomicStmts.push(
      db
        .prepare(
          `INSERT INTO episodes (
            id, user_id, session_id, role, content, content_sha256,
            modality, artifact_ref, source, provider, model_id,
            event_type, importance_hint, metadata_json, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(
          ep.id,
          userId,
          ep.sessionId,
          ep.role,
          ep.content,
          ep.contentSha256,
          ep.modality,
          ep.artifactRef,
          ep.source,
          ep.provider,
          ep.modelId,
          ep.eventType,
          ep.importanceHint,
          JSON.stringify(ep.metadata),
          ep.createdAt,
        ),
    );
  }

  for (const s of archive.summaries) {
    atomicStmts.push(
      db
        .prepare(
          `INSERT INTO episode_summaries (id, user_id, session_id, content, stale, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(s.id, userId, s.sessionId, s.content, suppressedByTombstones > 0 ? 1 : (s.stale ? 1 : 0), s.createdAt, s.updatedAt),
    );
  }

  for (const se of archive.summaryEpisodes) {
    atomicStmts.push(
      db
        .prepare('INSERT INTO summary_episodes (user_id, summary_id, episode_id) VALUES (?, ?, ?) ON CONFLICT DO NOTHING')
        .bind(userId, se.summaryId, se.episodeId),
    );
  }

  // Monotonically append new tombstones AND upgrade live suppress_reextraction + canonical_key in-place (REV-004)
  for (const [key, t] of mergedTombstones.entries()) {
    const existingLive = liveTombMap.get(key);
    if (existingLive === undefined) {
      atomicStmts.push(
        db
          .prepare(
            `INSERT INTO deleted_tombstones (id, user_id, memory_id, canonical_key, content_sha256, suppress_reextraction, deleted_at)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
          )
          .bind(generateId('tomb'), userId, t.memoryId, t.canonicalKey, t.contentSha256, t.suppressReextraction ? 1 : 0, t.deletedAt),
      );
    } else if ((!existingLive.suppress && t.suppressReextraction) || (existingLive.canonicalKey === null && t.canonicalKey !== null)) {
      atomicStmts.push(
        db
          .prepare(
            `UPDATE deleted_tombstones
             SET suppress_reextraction = CASE WHEN ?1 = 1 THEN 1 ELSE suppress_reextraction END,
                 canonical_key = coalesce(canonical_key, ?2)
             WHERE user_id = ?3 AND memory_id = ?4 AND content_sha256 = ?5`,
          )
          .bind(t.suppressReextraction ? 1 : 0, t.canonicalKey, userId, t.memoryId, t.contentSha256),
      );
    }
  }

  const activeMemoryIds = new Set<string>();
  for (const { ftsRowId, record, versions, embedded } of preparedMemories) {
    if (record.status === 'active') activeMemoryIds.add(record.id);
    atomicStmts.push(
      db
        .prepare(
          `INSERT INTO memories (
            id, user_id, fts_rowid, content, category, epistemic_type, review_status,
            status, sensitivity, canonical_key, single_valued, confidence, importance,
            version, generation_id, conflict_with_id, supersedes_id,
            access_count, last_accessed_at, valid_from, valid_until, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(
          record.id,
          userId,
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
          record.accessCount,
          record.lastAccessedAt,
          record.validFrom,
          record.validUntil,
          record.createdAt,
          record.updatedAt,
        ),
    );

    for (const v of versions) {
      atomicStmts.push(
        db
          .prepare(
            `INSERT INTO memory_versions (user_id, memory_id, version, snapshot_json, created_at)
             VALUES (?, ?, ?, ?, ?)`,
          )
          .bind(userId, record.id, v.version, JSON.stringify(v.snapshot), v.createdAt),
      );
    }

    if (record.status === 'active' && record.content.trim()) {
      atomicStmts.push(
        db
          .prepare(
            `INSERT INTO memories_fts (rowid, content_tokens, category, user_id, memory_id)
             VALUES (?, ?, ?, ?, ?)`,
          )
          .bind(ftsRowId, normalizeForFtsDocument(record.content), record.category, userId, record.id),
      );
      if (embedded) {
        atomicStmts.push(
          ...upsertMemoryVectorStatements(db, {
            userId,
            memoryId: record.id,
            memoryVersion: record.version,
            embeddingSpaceId: embedded.embeddingSpaceId,
            vector: embedded.vector,
            nowMs: now,
            hasRemoteVectorize: Boolean(env.VECTORIZE),
          }),
        );
      }
    }
  }

  // REV-002: Do NOT reintroduce evidence quotes for suppressed/deleted memories!
  for (const ev of archive.evidence) {
    if (suppressedInRestoreIds.has(ev.memoryId)) continue;
    atomicStmts.push(
      db
        .prepare(
          `INSERT INTO memory_evidence (id, user_id, memory_id, memory_version, episode_id, quote, char_start, char_end, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .bind('id' in ev ? ev.id : generateId('ev'), userId, ev.memoryId, ev.memoryVersion, ev.episodeId, ev.quote, ev.charStart, ev.charEnd, 'createdAt' in ev ? ev.createdAt : now),
    );
  }

  // REV-003: Rebuild/clear summaries on ANY entity touched by a suppressed/forgotten memory from surviving active memories only!
  const activeContentById = new Map(
    preparedMemories.filter((p) => p.record.status === 'active').map((p) => [p.record.id, p.record.content]),
  );
  const suppressedEntityIds = new Set(
    archive.links.filter((l) => suppressedInRestoreIds.has(l.memoryId)).map((l) => l.entityId),
  );
  for (const ent of archive.entities) {
    let cleanSummary = ent.summary;
    const summaryMentionsSuppressed = Array.from(suppressedOriginalContents).some(
      (txt) => txt.length > 0 && ent.summary.includes(txt),
    );
    if (suppressedEntityIds.has(ent.id) || summaryMentionsSuppressed) {
      const survivingTexts = archive.links
        .filter((l) => l.entityId === ent.id && activeContentById.has(l.memoryId))
        .map((l) => activeContentById.get(l.memoryId)!)
        .slice(0, 2);
      cleanSummary = survivingTexts.join('；').slice(0, 2000);
    }
    atomicStmts.push(
      db
        .prepare(
          `INSERT INTO graph_entities (id, user_id, entity_type, canonical_name, aliases_json, summary, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(ent.id, userId, ent.entityType, ent.canonicalName, JSON.stringify(ent.aliases), cleanSummary, ent.createdAt, ent.updatedAt),
      ...nameStatements(db,userId,ent.id),
    );
  }

const imports:GraphEdgeRecord[]=archive.format==='pme_backup_v2'?archive.edges:archive.edges.map(edge=>({...edge,reviewStatus:'unreviewed',validFrom:null,validUntil:null,version:1}));
  const visibleMemories=new Set(preparedMemories.filter(({record})=>record.status==='active' && ['unreviewed','confirmed'].includes(record.reviewStatus)).map(({record})=>record.id));
  const seenLive=new Set<string>();
  const visibleEvents=archive.format==='pme_backup_v2'?new Map(archive.evidence.filter(item=>!suppressedInRestoreIds.has(item.memoryId)).map(item=>[item.id,item.memoryId])):new Map<string,string>();
  const backed=new Set(archive.format==='pme_backup_v2'?archive.edgeEvents.filter(event=>event.eventType==='assert'&&visibleMemories.has(visibleEvents.get(event.evidenceId)??'')).map(event=>event.edgeId):[]);
  for(const edge of [...imports].sort((left,right)=>Number(!!right.evidenceMemoryId)-Number(!!left.evidenceMemoryId)||right.updatedAt-left.updatedAt||(left.id<right.id?-1:1))) {
    let status=edge.status;
    if(edge.evidenceMemoryId&&!visibleMemories.has(edge.evidenceMemoryId)&&!backed.has(edge.id)) status='outdated';
    const key=JSON.stringify([edge.srcEntityId,edge.dstEntityId,edge.relationType]);
    if(status==='active' && ['confirmed','unreviewed'].includes(edge.reviewStatus)) {
      if(archive.format==='pme_backup_v1'&&seenLive.has(key)) status='outdated';
      seenLive.add(key);
    }
    atomicStmts.push(db.prepare(`INSERT INTO graph_edges (id,user_id,src_entity_id,dst_entity_id,relation_type,weight,confidence,evidence_memory_id,status,created_at,updated_at,review_status,valid_from,valid_until,version) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).bind(edge.id,userId,edge.srcEntityId,edge.dstEntityId,edge.relationType,edge.weight,edge.confidence,edge.evidenceMemoryId,status,edge.createdAt,edge.updatedAt,edge.reviewStatus,edge.validFrom,edge.validUntil,edge.version));
  }
  if(archive.format==='pme_backup_v2') for(const event of archive.edgeEvents) {
    if(!visibleEvents.has(event.evidenceId)) continue;
    atomicStmts.push(db.prepare('INSERT INTO graph_edge_events(id,user_id,edge_id,event_type,evidence_id,created_at) VALUES (?,?,?,?,?,?)').bind(event.id,userId,event.edgeId,event.eventType,event.evidenceId,event.createdAt));
  }

  for (const l of archive.links) {
    if (!activeMemoryIds.has(l.memoryId)) continue;
    atomicStmts.push(
      db
        .prepare('INSERT INTO memory_entity_links (user_id, memory_id, entity_id, role) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING')
        .bind(userId, l.memoryId, l.entityId, l.role),
    );
  }

  await db.batch(atomicStmts);

  await writeAuditLog(db, {
    userId,
    actorType: auth.actorType,
    actorId: auth.actorId,
    action: 'data.restored',
    severity: 'info',
    resourceType: 'backup',
    resourceId: null,
    detail: {
      generation: nextGen,
      memories: archive.memories.length,
      episodes: archive.episodes.length,
      summaries: archive.summaries.length,
      suppressedByTombstones,
    },
  });

  return {
    ok: true,
    restoredGeneration: nextGen,
    suppressedByTombstones,
    counts: {
      conversations: archive.conversations.length,
      episodes: archive.episodes.length,
      summaries: archive.summaries.length,
      memories: archive.memories.length,
      entities: archive.entities.length,
    },
  };
}

const importText = z.string().trim().min(1).max(131072);
export const importSchema = z.object({
  title: z.string().trim().max(256).default('Authorized Historical Import'),
  sessionId: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/).optional(),
  idempotencyKey: z.string().trim().min(1).max(256).optional(),
  source: z.enum(['web', 'mcp', 'api', 'import']).default('import'),
  provider: providerSchema.nullish(),
  modelId: z.string().trim().min(1).max(128).nullish(),
  content: importText.optional(),
  turns: z.array(z.object({
    role: z.enum(['user', 'assistant', 'system_import']),
    content: importText,
  })).min(1).max(12).optional(),
  extractMemories: z.boolean().default(true),
}).refine(input => Boolean(input.content) !== Boolean(input.turns), 'Provide content or turns');

export async function importAuthorizedHistoricalText(
  db: D1Database,
  env: WorkerEnv,
  auth: AuthContext,
  input: z.infer<typeof importSchema>,
) {
  const { userId } = auth;
  const { source, provider, modelId, extractMemories } = input;
  const turns = input.turns ?? [{ role: 'system_import' as const, content: input.content! }];
  const sessionId = input.sessionId ?? generateId('conv');
  const session = input.sessionId && await db.prepare(
    'SELECT updated_at FROM conversation_sessions WHERE user_id=? AND id=?',
  ).bind(userId, sessionId).first<{updated_at: number}>();
  if (input.sessionId && !session) return { error: 'session_not_found' } as const;

  // Store the request identity on the immutable episodes so retries survive export/restore.
  // Legacy multi-turn clients can replay a batch within the same conversation. An explicit
  // key also works if the first response (including the assigned session ID) was lost.
  const digest = await sha256Hex(JSON.stringify([source, provider, modelId, extractMemories, turns]));
  const identity = input.idempotencyKey
    ? ['request', userId, source, input.idempotencyKey]
    : ['session', userId, sessionId, turns.length > 1 ? digest : generateId('single')];
  const batchId = await sha256Hex(JSON.stringify(identity));
  const episodeIds = turns.map((_, i) => `ep_${batchId}_${i}`);
  const replay = async () => {
    const { results } = await db.prepare(`SELECT id, session_id, json_extract(metadata_json,'$.importDigest') AS digest
      FROM episodes WHERE user_id=? AND id IN (SELECT value FROM json_each(?))`)
      .bind(userId, JSON.stringify(episodeIds)).all<{id: string; session_id: string; digest: string}>();
    if (!results.length) return null;
    const existing = results[0]!.session_id;
    if (results.length !== turns.length || (input.sessionId && existing !== input.sessionId) ||
        results.some(row => row.session_id !== existing || row.digest !== digest)) {
      return { error: 'idempotency_conflict' } as const;
    }
    return { sessionId: existing, episodeId: episodeIds[0]!, episodeIds, replayed: true,
      extractedCount: 0, blockedPoisoningCount: 0 };
  };
  const previous = await replay();
  if (previous) return previous;

  const now = Math.max(Date.now(), session ? session.updated_at + 1 : 0);
  const episodes = await Promise.all(turns.map((turn, i) => prepareEpisode({
    userId, sessionId, role: turn.role, content: turn.content, source, provider, modelId,
    eventType: source === 'import' ? 'import' : 'message',
    importanceHint: turn.role === 'assistant' ? 0.45 : 0.75,
    metadata: { importDigest: digest },
  }, episodeIds[i], now + i)));
  const writes = episodeAppendStatements(db, episodes);
  if (!input.sessionId) {
    writes.unshift(db.prepare(`INSERT INTO conversation_sessions (id,user_id,title,created_at,updated_at)
      VALUES (?,?,?,?,?)`).bind(sessionId, userId, input.title || 'Authorized Import', now, now));
  }
  try {
    await db.batch(writes);
  } catch (error) {
    // A concurrent duplicate loses the episode PK race and rolls back its entire batch.
    const winner = await replay();
    if (winner) return winner;
    throw error;
  }

  let extractedCount = 0;
  let blockedPoisoningCount = 0;
  for (const episode of episodes) {
    if (!extractMemories || episode.role === 'assistant') continue;
    const ext = await extractAndStoreFromEpisode(db, env, auth, episode);
    extractedCount += ext.created.length + ext.updated.length;
    blockedPoisoningCount += ext.blockedPoisoning.length;
  }
  return { sessionId, episodeId: episodeIds[0]!, episodeIds, replayed: false, extractedCount, blockedPoisoningCount };
}
