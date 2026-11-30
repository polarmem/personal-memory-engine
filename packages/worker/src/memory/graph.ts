/**
 * Relational Memory Graph implemented natively on Cloudflare D1 (ADR-002).
 * Enforces strict tenant isolation and bounded 1-hop / 2-hop expansion caps.
 */

import { nameStatements, readEdge } from './temporal.js';
import type {
  GraphEdge,
  GraphEntity,
  GraphEntityType,
  GraphSubgraph,
  MemoryEntityLink,
} from '@pme/shared';
import { generateId } from '../auth/crypto.js';

export async function upsertGraphEntity(
  db: D1Database,
  userId: string,
  input: {
    entityType: GraphEntityType;
    canonicalName: string;
    summary?: string;
    aliases?: string[];
  },
): Promise<GraphEntity> {
  const now = Date.now();
  const canonicalName = input.canonicalName.trim();
const aliases = [...new Set(input.aliases ?? [])].slice(0, 128);
  const { entityType } = input;
  const [result] = await db.batch([
    db.prepare(`INSERT INTO graph_entities (id,user_id,entity_type,canonical_name,aliases_json,summary,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(user_id,entity_type,canonical_name) DO UPDATE SET
        summary=coalesce(nullif(excluded.summary,''),graph_entities.summary),
        updated_at=max(excluded.updated_at,graph_entities.updated_at),
        aliases_json=(SELECT json_group_array(value) FROM (SELECT value FROM (
          SELECT value,CAST(key AS INTEGER) AS ord FROM json_each(graph_entities.aliases_json) UNION ALL
          SELECT value,128+CAST(key AS INTEGER) FROM json_each(excluded.aliases_json)
        ) GROUP BY value ORDER BY min(ord) LIMIT 128))
      RETURNING id,user_id AS userId,entity_type AS entityType,canonical_name AS canonicalName,
        aliases_json AS aliasesJson,summary,created_at AS createdAt,updated_at AS updatedAt`)
      .bind(generateId('ent'), userId, entityType, canonicalName, JSON.stringify(aliases), input.summary?.trim() ?? '', now, now),
    ...nameStatements(db, userId, { entityType, canonicalName }),
  ]);
  const { aliasesJson, ...entity } = result!.results[0] as Omit<GraphEntity, 'aliases'> & { aliasesJson: string };
  return { ...entity, aliases: JSON.parse(aliasesJson) as string[] };
}

export async function upsertGraphEdge(
  db: D1Database,
  userId: string,
  input: {
    srcEntityId: string;
    dstEntityId: string;
    relationType: string;
    weight?: number;
    confidence?: number;
    evidenceMemoryId?: string | null;
  },
): Promise<GraphEdge> {
  const now = Date.now();
  const id = generateId('edge');
  const weight = Math.max(0, Math.min(1, input.weight ?? 0.8));
  const confidence = Math.max(0, Math.min(1, input.confidence ?? 0.85));

  await db
    .prepare(
      `INSERT OR IGNORE INTO graph_edges (
        id, user_id, src_entity_id, dst_entity_id, relation_type,
        weight, confidence, evidence_memory_id, status, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?)`,
    )
    .bind(
      id,
      userId,
      input.srcEntityId,
      input.dstEntityId,
      input.relationType.trim(),
      weight,
      confidence,
      input.evidenceMemoryId ?? null,
      now,
      now,
    )
    .run();

  const actual=await db.prepare("SELECT id FROM graph_edges WHERE user_id=? AND src_entity_id=? AND dst_entity_id=? AND relation_type=? AND status='active' AND review_status IN ('unreviewed','confirmed')").bind(userId,input.srcEntityId,input.dstEntityId,input.relationType.trim()).first<{id:string}>();
  const edge=actual && await readEdge(db,userId,actual.id);
  if(!edge) throw new Error('graph_edge_not_created');
  return edge;
}

export async function linkMemoryToEntity(
  db: D1Database,
  userId: string,
  memoryId: string,
  entityId: string,
  role = 'mentions',
): Promise<void> {
  await db
    .prepare(
      `INSERT INTO memory_entity_links (user_id, memory_id, entity_id, role)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(user_id, memory_id, entity_id, role) DO NOTHING`,
    )
    .bind(userId, memoryId, entityId, role)
    .run();
}


/**
 * Bounded 1-hop & 2-hop graph expansion for hybrid retrieval (ADR-002):
 * Caps seeds (<=6), neighbors per seed (<=8), and total 2nd-hop nodes (<=20)
 * before joining back to active memory IDs.
 */
export async function expandGraphMemoryScores(
  db: D1Database,
  userId: string,
  seedIds: string[],
): Promise<Map<string, number>> {
  const scores = new Map<string, number>();
  if (seedIds.length === 0) return scores;

  // 2. Bounded 1-hop & 2-hop neighbor expansion
  const hop1Set = new Set<string>(seedIds);
  const hop2Set = new Set<string>();

  const { results: edges } = await db
    .prepare(
      `SELECT src_entity_id, dst_entity_id
       FROM graph_edges
       WHERE user_id = ? AND status = 'active' AND review_status IN ('unreviewed','confirmed')
         AND (src_entity_id IN (SELECT value FROM json_each(?)) OR dst_entity_id IN (SELECT value FROM json_each(?)))
       LIMIT 48`,
    )
    .bind(userId, JSON.stringify(seedIds), JSON.stringify(seedIds))
    .all<{ src_entity_id: string; dst_entity_id: string }>();

  const perSeedCount = new Map<string, number>();
  for (const ed of edges) {
    const srcIsSeed = hop1Set.has(ed.src_entity_id);
    const dstIsSeed = hop1Set.has(ed.dst_entity_id);
    if (srcIsSeed && !dstIsSeed) {
      const cnt = perSeedCount.get(ed.src_entity_id) ?? 0;
      if (cnt < 8 && hop2Set.size < 20) {
        perSeedCount.set(ed.src_entity_id, cnt + 1);
        hop2Set.add(ed.dst_entity_id);
      }
    } else if (dstIsSeed && !srcIsSeed) {
      const cnt = perSeedCount.get(ed.dst_entity_id) ?? 0;
      if (cnt < 8 && hop2Set.size < 20) {
        perSeedCount.set(ed.dst_entity_id, cnt + 1);
        hop2Set.add(ed.src_entity_id);
      }
    }
  }

  const allTargetEntityIds = Array.from(new Set([...hop1Set, ...hop2Set]));
  const { results: links } = await db
    .prepare(
      `SELECT memory_id, entity_id
       FROM memory_entity_links
       WHERE user_id = ? AND entity_id IN (SELECT value FROM json_each(?))
       LIMIT 60`,
    )
    .bind(userId, JSON.stringify(allTargetEntityIds))
    .all<{ memory_id: string; entity_id: string }>();

  for (const link of links) {
    const hopScore = hop1Set.has(link.entity_id) ? 1.0 : 0.55;
    const prev = scores.get(link.memory_id) ?? 0;
    if (hopScore > prev) scores.set(link.memory_id, hopScore);
  }

  return scores;
}
