import { cosineSimilarityNormalized, float32ToLittleEndianBytes, littleEndianBytesToFloat32, normalizeVector } from '@pme/shared';
import type { WorkerEnv } from '../env.js';

export interface VectorHit { memoryId: string; memoryVersion: number; score: number }
export interface VectorSearchOutput { hits: VectorHit[]; backend: 'vectorize' | 'd1' | 'none'; degradationReason: string | null }
interface Mutation { userId: string; memoryId: string; memoryVersion: number; nowMs: number; hasRemoteVectorize: boolean }
interface Upsert extends Mutation { embeddingSpaceId: string; vector: Float32Array }
interface Search { userId: string; embeddingSpaceId: string; queryVector: Float32Array; candidateIds?: string[]; topK?: number; maxPayloadBytes?: number }

// Versioned remote IDs keep delayed deletes from removing a newer embedding. Capture
// old identities before replacing/removing the local rows in the caller's D1 batch.
function enqueueDeletes(db: D1Database, p: Mutation, space?: string) {
  const scope = space === undefined ? 'memory_version <= ?3' : 'memory_version < ?3 AND embedding_space_id=?5';
  const stmt = db.prepare(`INSERT INTO outbox_jobs(id,user_id,job_type,idempotency_key,payload_json,next_attempt_at,created_at,updated_at)
    SELECT lower(hex(randomblob(16))),user_id,'vectorize_delete',json_array('delete',user_id,memory_id,memory_version,embedding_space_id),
      json_object('memoryId',memory_id,'memoryVersion',memory_version,'embeddingSpaceId',embedding_space_id),?4,?4,?4
    FROM memory_vectors WHERE user_id=?1 AND memory_id=?2 AND ${scope} ON CONFLICT(idempotency_key) DO NOTHING`);
  const args = [p.userId,p.memoryId,p.memoryVersion,p.nowMs];
  return stmt.bind(...(space === undefined ? args : [...args,space]));
}
export function upsertMemoryVectorStatements(db: D1Database, p: Upsert): D1PreparedStatement[] {
  if (!p.vector.length || !p.vector.every(Number.isFinite)) throw new RangeError('Invalid vector');
  const blob = float32ToLittleEndianBytes(normalizeVector(p.vector));
  const statements = p.hasRemoteVectorize ? [enqueueDeletes(db,p,p.embeddingSpaceId)] : [];
  statements.push(db.prepare(`INSERT INTO memory_vectors(user_id,memory_id,memory_version,embedding_space_id,dimensions,vector,updated_at)
    VALUES(?,?,?,?,?,?,?) ON CONFLICT(user_id,memory_id,embedding_space_id) DO UPDATE SET memory_version=excluded.memory_version,
    dimensions=excluded.dimensions,vector=excluded.vector,updated_at=excluded.updated_at WHERE excluded.memory_version >= memory_vectors.memory_version`)
    .bind(p.userId,p.memoryId,p.memoryVersion,p.embeddingSpaceId,p.vector.length,blob.buffer,p.nowMs));
  if (p.hasRemoteVectorize) {
    const payload = JSON.stringify({ memoryId: p.memoryId, memoryVersion: p.memoryVersion, embeddingSpaceId: p.embeddingSpaceId });
    statements.push(db.prepare(`INSERT INTO outbox_jobs(id,user_id,job_type,idempotency_key,payload_json,next_attempt_at,created_at,updated_at)
      VALUES(?,?,'vectorize_upsert',?,?,?,?,?) ON CONFLICT(idempotency_key) DO UPDATE SET status='pending',next_attempt_at=excluded.next_attempt_at,updated_at=excluded.updated_at`)
      .bind(crypto.randomUUID(),p.userId,JSON.stringify(['upsert',p.userId,p.memoryId,p.memoryVersion,p.embeddingSpaceId]),payload,p.nowMs,p.nowMs,p.nowMs));
  }
  return statements;
}
export function deleteMemoryVectorStatements(db: D1Database, p: Mutation): D1PreparedStatement[] {
  const statements = p.hasRemoteVectorize ? [enqueueDeletes(db,p)] : [];
  statements.push(db.prepare('DELETE FROM memory_vectors WHERE user_id=? AND memory_id=? AND memory_version<=?').bind(p.userId,p.memoryId,p.memoryVersion));
  return statements;
}

const visible = `FROM memory_vectors v JOIN memories m ON m.id=v.memory_id AND m.user_id=v.user_id AND m.version=v.memory_version
  WHERE v.user_id=?1 AND v.embedding_space_id=?2 AND m.status='active' AND m.review_status IN ('confirmed','unreviewed')`;
function bytes(value: ArrayBuffer | number[]) { return new Uint8Array(value); }
function none(degradationReason: string): VectorSearchOutput { return { hits: [], backend: 'none', degradationReason }; }
function limitTo(n: number, max: number) { return Number.isFinite(n) ? Math.max(0,Math.min(max,Math.floor(n))) : 0; }
class D1VectorFallbackAdapter {
  constructor(private readonly db: D1Database) {}
  async query(p: Search, query: Float32Array, k: number, reason: string | null): Promise<VectorSearchOutput> {
    const budget = limitTo(p.maxPayloadBytes ?? 1_048_576, Number.MAX_SAFE_INTEGER);
    const pageSize = Math.min(200, Math.floor(budget / (query.length * Float32Array.BYTES_PER_ELEMENT)));
    if (pageSize < 1) return none('vector_byte_budget_exceeded');
    const maxCandidates = Math.min(1000, pageSize * 5);
    const candidateIds = p.candidateIds ? JSON.stringify(p.candidateIds) : null;
    const hits: VectorHit[] = [];
    let exhausted = false;
    for (let offset = 0; offset < maxCandidates; offset += pageSize) {
      const result = await this.db.prepare(`SELECT v.memory_id AS memoryId, v.memory_version AS memoryVersion, v.vector
        ${visible} AND v.dimensions=?3 AND (?4 IS NULL OR v.memory_id IN (SELECT value FROM json_each(?4)))
        ORDER BY v.updated_at DESC,v.memory_id LIMIT ?5 OFFSET ?6`)
        .bind(p.userId, p.embeddingSpaceId, query.length, candidateIds, pageSize, offset)
        .all<{ memoryId: string; memoryVersion: number; vector: ArrayBuffer | number[] }>();
      for (const row of result.results) {
        const vector = littleEndianBytesToFloat32(bytes(row.vector));
        const score = cosineSimilarityNormalized(query, vector);
        hits.push({ memoryId: row.memoryId, memoryVersion: row.memoryVersion, score });
      }
      if (result.results.length < pageSize) {
        exhausted = true;
        break;
      }
    }
    hits.sort((a, b) => b.score - a.score || a.memoryId.localeCompare(b.memoryId));
    const limited = !exhausted && await this.db.prepare(`SELECT 1 ${visible}
      AND v.dimensions=?3 AND (?4 IS NULL OR v.memory_id IN (SELECT value FROM json_each(?4)))
      ORDER BY v.updated_at DESC,v.memory_id LIMIT 1 OFFSET ?5`)
      .bind(p.userId, p.embeddingSpaceId, query.length, candidateIds, maxCandidates).first();
    return { hits: hits.slice(0, k), backend: 'd1', degradationReason: limited ? 'd1_vector_scan_limit' : reason };
  }
}
export async function queryVectors(db: D1Database, env: WorkerEnv, p: Search): Promise<VectorSearchOutput> {
  if (!p.queryVector.length || !p.queryVector.every(Number.isFinite)) return none('invalid_query_vector');
  const query = normalizeVector(p.queryVector);
  const k = limitTo(p.topK ?? 10,200);
  if (!k || p.candidateIds?.length === 0) return { hits: [], backend: env.VECTORIZE ? 'vectorize' : 'd1', degradationReason: null };
  let reason: string | null = null;
  if (env.VECTORIZE) {
    try {
      const { matches } = await env.VECTORIZE.query(Array.from(query),{ topK: Math.min(50,k), returnMetadata: 'all', filter: { userId: p.userId, embeddingSpaceId: p.embeddingSpaceId } });
      const allowed = p.candidateIds && new Set(p.candidateIds);
      const hits: VectorHit[] = [];
      for (const { metadata,score } of matches) {
        if (metadata?.userId !== p.userId || metadata.embeddingSpaceId !== p.embeddingSpaceId) continue;
        const { memoryId,memoryVersion } = metadata;
        if (typeof memoryId === 'string' && typeof memoryVersion === 'number' && Number.isSafeInteger(memoryVersion) && Number.isFinite(score) && (!allowed || allowed.has(memoryId))) hits.push({ memoryId,memoryVersion,score });
      }
      const verified = await db.prepare(`SELECT v.memory_id AS memoryId,v.memory_version AS memoryVersion ${visible}
        AND v.dimensions=?3 AND v.memory_id IN (SELECT value FROM json_each(?4))`)
        .bind(p.userId,p.embeddingSpaceId,query.length,JSON.stringify(hits.map(h => h.memoryId))).all<Omit<VectorHit,'score'>>();
      const versions = new Map(verified.results.map(h => [h.memoryId,h.memoryVersion] as const));
      return { hits: hits.filter(h => versions.get(h.memoryId) === h.memoryVersion), backend: 'vectorize', degradationReason: null };
    } catch { reason = 'vectorize_query_failed'; }
  }
  return new D1VectorFallbackAdapter(db).query(p,query,k,reason);
}

interface Job { id: string; user_id: string; job_type: string; payload_json: string; retry_count: number }
async function deliver(db: D1Database, index: NonNullable<WorkerEnv['VECTORIZE']>, job: Job) {
  const { memoryId,memoryVersion,embeddingSpaceId } = JSON.parse(job.payload_json) as Record<string,unknown>;
  if (typeof memoryId !== 'string' || typeof embeddingSpaceId !== 'string' || typeof memoryVersion !== 'number' || !Number.isSafeInteger(memoryVersion)) throw new Error('Invalid job payload');
  const identity = JSON.stringify([job.user_id,memoryId,memoryVersion,embeddingSpaceId]);
  const digest = await crypto.subtle.digest('SHA-256',new TextEncoder().encode(identity));
  const id = Array.from(new Uint8Array(digest),b => b.toString(16).padStart(2,'0')).join('');
  const lookup = db.prepare('SELECT vector FROM memory_vectors WHERE user_id=? AND memory_id=? AND memory_version=? AND embedding_space_id=?').bind(job.user_id,memoryId,memoryVersion,embeddingSpaceId);
  const row = await lookup.first<{ vector: number[] | ArrayBuffer }>();
  if (!row) { await index.deleteByIds([id]); return; }
  const metadata = { userId: job.user_id,memoryId,memoryVersion,embeddingSpaceId };
  await index.upsert([{ id,metadata,values: Array.from(littleEndianBytesToFloat32(bytes(row.vector))) }]);
  // A delete can be delivered while the remote upsert is in flight.
  if (!await db.prepare('SELECT 1 FROM memory_vectors WHERE user_id=? AND memory_id=? AND memory_version=? AND embedding_space_id=?').bind(job.user_id,memoryId,memoryVersion,embeddingSpaceId).first()) await index.deleteByIds([id]);
}
export async function flushVectorOutbox(db: D1Database, env: WorkerEnv, limit = 20): Promise<{ processed: number; failed: number }> {
  let processed = 0;
  let failed = 0;
  const due = `job_type IN ('vectorize_upsert','vectorize_delete') AND status IN ('pending','running','failed') AND next_attempt_at<=?`;
  const jobs = await db.prepare(`SELECT id FROM outbox_jobs WHERE ${due} ORDER BY next_attempt_at,id LIMIT ?`).bind(Date.now(),limitTo(limit,200)).all<{id:string}>();
  for (const { id } of jobs.results) {
    const now = Date.now();
    const job = await db.prepare(`UPDATE outbox_jobs SET status='running',retry_count=retry_count+1,updated_at=?,next_attempt_at=? WHERE id=? AND ${due} RETURNING id,user_id,job_type,payload_json,retry_count`)
      .bind(now,now+120000,id,now).first<Job>();
    if (!job) continue;
    try {
      if (env.VECTORIZE) await deliver(db,env.VECTORIZE,job);
      const ack = await db.prepare(`UPDATE outbox_jobs SET status='completed',updated_at=?,last_error=NULL WHERE id=? AND status='running' AND retry_count=?`)
        .bind(Date.now(),id,job.retry_count).run();
      processed += ack.meta.changes;
    } catch {
      const end = Date.now();
      const backoff = Math.min(3600000,1000 * 2 ** Math.min(12,job.retry_count));
      await db.prepare(`UPDATE outbox_jobs SET status='failed',last_error='vector_delivery_failed',updated_at=?,next_attempt_at=? WHERE id=? AND status='running' AND retry_count=?`)
        .bind(end,end+backoff,id,job.retry_count).run();
      failed++;
    }
  }
  return { processed,failed };
}
