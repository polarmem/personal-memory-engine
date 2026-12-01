import type { RetrievalEdgeContext, GraphEdge, GraphEdgeEvent, GraphEntity, GraphResponse, MatchedEntity, MemoryEntityLink, ReviewGraphEdgeRequest, ReviewGraphEdgeResponse } from '@pme/shared';
import type { AuthContext } from '../env.js';
import { generateId, sha256Hex } from '../auth/crypto.js';

export const eligibleMemory = `m.status='active' AND m.review_status IN ('confirmed','unreviewed') AND NOT EXISTS (SELECT 1 FROM deleted_tombstones tomb WHERE tomb.user_id=m.user_id AND tomb.memory_id=m.id AND tomb.suppress_reextraction=1)`;
const eventJoin = `FROM graph_edge_events ev JOIN memory_evidence me ON me.user_id=ev.user_id AND me.id=ev.evidence_id JOIN memories m ON m.user_id=me.user_id AND m.id=me.memory_id JOIN episodes ep ON ep.user_id=me.user_id AND ep.id=me.episode_id AND ep.role='user'`;
const visibleEnd = `EXISTS (SELECT 1 ${eventJoin} WHERE ev.user_id=g.user_id AND ev.edge_id=g.id AND ev.event_type='end' AND ${eligibleMemory})`;
export const lifecycle = `CASE WHEN g.review_status='rejected' THEN 'rejected' WHEN g.review_status='pending_confirmation' THEN 'pending_confirmation' WHEN g.status='outdated' AND ${visibleEnd} THEN 'ended' WHEN g.status='outdated' THEN 'outdated' WHEN g.evidence_memory_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM memories m WHERE m.user_id=g.user_id AND m.id=g.evidence_memory_id AND ${eligibleMemory}) AND NOT EXISTS(SELECT 1 ${eventJoin} WHERE ev.user_id=g.user_id AND ev.edge_id=g.id AND ev.event_type='assert' AND ${eligibleMemory}) THEN 'outdated' ELSE 'active' END`;
const edgeFields = `g.id,g.user_id AS userId,g.src_entity_id AS srcEntityId,g.dst_entity_id AS dstEntityId,g.relation_type AS relationType,g.weight,g.confidence,g.evidence_memory_id AS evidenceMemoryId,g.status,g.created_at AS createdAt,g.updated_at AS updatedAt,g.version,g.valid_from AS validFrom,g.valid_until AS validUntil,g.review_status AS reviewStatus,${lifecycle} AS lifecycleState`;
const entityFields = `id,user_id AS userId,entity_type AS entityType,canonical_name AS canonicalName,aliases_json AS aliasesJson,summary,created_at AS createdAt,updated_at AS updatedAt`;
const eventFields = `ev.id,ev.edge_id AS edgeId,ev.event_type AS eventType,ev.evidence_id AS evidenceId,me.episode_id AS episodeId,me.memory_id AS memoryId,me.memory_version AS memoryVersion,me.quote,me.char_start AS charStart,me.char_end AS charEnd,ev.created_at AS createdAt`;

export function nameStatements(db: D1Database, userId: string, key: string | Pick<GraphEntity, 'entityType' | 'canonicalName'>) {
  const byName = typeof key !== 'string';
  const target = byName ? 'SELECT id FROM graph_entities WHERE user_id=? AND entity_type=? AND canonical_name=?' : 'SELECT ?';
  const bindings = byName ? [userId, key.entityType, key.canonicalName] : [key];
  return [
    db.prepare(`DELETE FROM graph_entity_names WHERE user_id=? AND entity_id=(${target})`).bind(userId, ...bindings),
    db.prepare(`INSERT INTO graph_entity_names (user_id,entity_id,display_name,normalized_name,name_kind)
      SELECT user_id,id,canonical_name,lower(trim(canonical_name)),'canonical' FROM graph_entities
      WHERE user_id=? AND id=(${target}) AND length(trim(canonical_name))>0`).bind(userId, ...bindings),
    db.prepare(`INSERT OR IGNORE INTO graph_entity_names (user_id,entity_id,display_name,normalized_name,name_kind)
      SELECT e.user_id,e.id,j.value,lower(trim(j.value)),'alias' FROM graph_entities e JOIN json_each(e.aliases_json) j
      WHERE e.user_id=? AND e.id=(${target}) AND j.type='text' AND length(trim(j.value))>0 ORDER BY CAST(j.key AS INTEGER)`).bind(userId, ...bindings),
  ];
}

export async function matchNames(db: D1Database, userId: string, text: string): Promise<MatchedEntity[]> {
  const query = text.replace(/[A-Z]/g, letter => letter.toLowerCase());
  const units = Array.from(query), shortNames = new Set<string>(), prefixes = new Set<string>();
  for (let start = 0; start < units.length; start++) {
    if (!units[start]!.trim() || (/[a-z0-9_]/.test(units[start]!) && /[a-z0-9_]/.test(units[start-1] ?? ''))) continue;
    let prefix = '';
    for (let offset = 0; offset < 3 && start + offset < units.length; offset++) {
      prefix += units[start + offset];
      if (offset === 2) prefixes.add(prefix);
      else shortNames.add(prefix);
    }
  }
  if (!shortNames.size) return [];
  const { results } = await db.prepare(`WITH names AS (
    SELECT n.* FROM graph_entity_names n WHERE n.user_id=?1 AND n.normalized_name IN (SELECT value FROM json_each(?2))
    UNION ALL
    SELECT n.* FROM json_each(?3) prefix CROSS JOIN graph_entity_names n
    WHERE n.user_id=?1 AND n.normalized_name>=prefix.value AND n.normalized_name<prefix.value||char(1114111)
      AND instr(?4,n.normalized_name)>0
  ) SELECT n.entity_id AS entityId,e.canonical_name AS canonicalName,e.entity_type AS entityType,
      n.display_name AS matchedAlias,n.normalized_name AS name,count(*) OVER(PARTITION BY n.normalized_name) AS count
    FROM names n JOIN graph_entities e ON e.user_id=n.user_id AND e.id=n.entity_id
    ORDER BY length(n.normalized_name) DESC,n.normalized_name,n.entity_id LIMIT 128`)
    .bind(userId, JSON.stringify([...shortNames]), JSON.stringify([...prefixes]), query)
    .all<MatchedEntity & { name: string; count: number }>();
  const matches = results.filter(({ name }) => {
    for (let start = query.indexOf(name); start >= 0; start = query.indexOf(name, start + 1)) {
      if (/^[a-z0-9_]/.test(name) && /[a-z0-9_]/.test(query[start-1] ?? '')) continue;
      if (/[a-z0-9_]$/.test(name) && /[a-z0-9_]/.test(query[start+name.length] ?? '')) continue;
      return true;
    }
    return false;
  });
  const seen = new Set<string>();
  return matches.filter(row => {
    if (seen.has(row.entityId) || matches.some(other => other.name !== row.name && other.name.includes(row.name) && !query.replaceAll(other.name,'').includes(row.name))) return false;
    seen.add(row.entityId);
    return true;
  }).map(({entityId,canonicalName,entityType,matchedAlias,count}) => ({entityId,canonicalName,entityType,matchedAlias,ambiguous:count>1}));
}

export class GraphError extends Error {
  constructor(public readonly code: string,public readonly status: 400|403|404|409) { super(code); }
}
export async function readEdge(db:D1Database,userId:string,id:string) {
  return db.prepare(`SELECT ${edgeFields} FROM graph_edges g WHERE g.user_id=? AND g.id=?`).bind(userId,id).first<GraphEdge>();
}
export async function readGraph(db:D1Database,auth:AuthContext,params:URLSearchParams):Promise<GraphResponse> {
  const userId=auth.userId, owner=auth.actorType==='user', edgeId=params.get('edgeId'), entityType=params.get('entityType'), state=params.get('state')??'active';
  const limit=Number(params.get('eventLimit')??20), cursor=params.get('cursor');
  const query = params.get('q')?.trim() || null;
  const invalid=()=>new GraphError('invalid_request',400);
  if ([...params.keys()].some(key=>!['state','entityType','edgeId','eventLimit','cursor','q'].includes(key)||params.getAll(key).length!==1) || !['active','with_history','pending_confirmation','all'].includes(state) || (entityType!==null&&!['person','event','project','time','knowledge','goal','organization','place'].includes(entityType)) || (query !== null && (query.length > 128 || edgeId !== null)) || (edgeId!==null&&(!/^[\w-]{1,128}$/.test(edgeId)||params.has('state')||entityType!==null)) || (!edgeId&&(cursor!==null||params.has('eventLimit'))) || !Number.isInteger(limit)||limit<1||limit>50) throw invalid();
  if (state==='pending_confirmation'&&!owner) throw new GraphError('forbidden',403);
  let timeline:GraphResponse['timeline']=null, truncated=false, edges:GraphEdge[]=[];
  let endpoints:string[]=[];
  if(edgeId) {
    const edge=await readEdge(db,userId,edgeId);
    if (!edge||(!owner&&['pending_confirmation','rejected'].includes(edge.reviewStatus))) throw new GraphError('not_found',404);
    edges=[edge];endpoints=[edge.srcEntityId,edge.dstEntityId];
    let position=-1,lastId='';
    if(cursor!==null) {
      if(!/^[\w-]{1,128}$/.test(cursor)) throw invalid();
      const last=await db.prepare(`SELECT ev.created_at AS time ${eventJoin} WHERE ev.user_id=? AND ev.edge_id=? AND ev.id=? AND ${eligibleMemory}`).bind(userId,edgeId,cursor).first<{time:number}>();
      if(!last) throw invalid();position=last.time;lastId=cursor;
    }
    const rows=edge.reviewStatus==='rejected'?[]:(await db.prepare(`SELECT ${eventFields} ${eventJoin} WHERE ev.user_id=? AND ev.edge_id=? AND (ev.created_at,ev.id)>(?,?) AND ${eligibleMemory} ORDER BY ev.created_at,ev.id LIMIT ?`).bind(userId,edgeId,position,lastId,limit+1).all<GraphEdgeEvent>()).results;
    timeline={edgeId,events:rows.slice(0,limit),nextCursor:rows.length>limit?rows[limit-1]!.id:null};
  }
  const states=state==='all'?(owner?['active','ended','pending_confirmation','outdated','rejected']:['active','ended','outdated']):state==='with_history'?['active','ended']:[state];
  const focused = query === null ? null : (await db.prepare(`SELECT DISTINCT e.id, e.updated_at
    FROM graph_entity_names n JOIN graph_entities e ON e.user_id=n.user_id AND e.id=n.entity_id
    WHERE e.user_id=? AND instr(n.normalized_name,lower(?))>0 AND (? IS NULL OR e.entity_type=?)
    ORDER BY e.updated_at DESC,e.id LIMIT 121`).bind(userId,query,entityType,entityType).all<{id:string}>()).results.map(row=>row.id);
  const focusIds = JSON.stringify(focused);
  const raw=(await db.prepare(`SELECT ${entityFields} FROM graph_entities WHERE user_id=?
    AND (? IS NULL OR entity_type=?) AND (? IS NULL OR id IN (SELECT value FROM json_each(?))
      OR (? IS NOT NULL AND id IN (
        SELECT CASE WHEN g.src_entity_id IN (SELECT value FROM json_each(?)) THEN g.dst_entity_id ELSE g.src_entity_id END
        FROM graph_edges g WHERE g.user_id=? AND ${lifecycle} IN (SELECT value FROM json_each(?))
        AND (g.src_entity_id IN (SELECT value FROM json_each(?)) OR g.dst_entity_id IN (SELECT value FROM json_each(?)))
      )))
    ORDER BY (id IN (SELECT value FROM json_each(?))) DESC,updated_at DESC,id LIMIT 121`)
    .bind(userId,entityType,entityType,edgeId ?? query,JSON.stringify(focused ?? endpoints),
      query,focusIds,userId,JSON.stringify(states),focusIds,focusIds,focusIds)
    .all<Omit<GraphEntity,'aliases'> & {aliasesJson:string}>()).results;
  truncated=raw.length>120;
  const entities=raw.slice(0,120).map(({aliasesJson,...rest})=>({...rest,aliases:JSON.parse(aliasesJson) as string[]}));
  const ids=JSON.stringify(entities.map(row=>row.id));
  if(!edgeId){
    const rows=(await db.prepare(`SELECT ${edgeFields} FROM graph_edges g WHERE g.user_id=? AND lifecycleState IN (SELECT value FROM json_each(?)) AND g.src_entity_id IN (SELECT value FROM json_each(?)) AND g.dst_entity_id IN (SELECT value FROM json_each(?)) ORDER BY g.updated_at DESC,g.id LIMIT 251`).bind(userId,JSON.stringify(states),ids,ids).all<GraphEdge>()).results;
    truncated ||= rows.length>250;edges=rows.slice(0,250);
  }
  const linked=(await db.prepare(`SELECT l.user_id AS userId,l.entity_id AS entityId,l.memory_id AS memoryId,l.role,m.content FROM memory_entity_links l JOIN memories m ON m.user_id=l.user_id AND m.id=l.memory_id WHERE l.user_id=? AND l.entity_id IN (SELECT value FROM json_each(?)) AND ${eligibleMemory} ORDER BY l.entity_id,l.memory_id,l.role LIMIT 401`).bind(userId,ids).all<MemoryEntityLink & {content:string}>()).results;
  truncated ||= linked.length>400;
  const memoryTitles:Record<string,string>={};
  const links=linked.slice(0,400).map(({content,...link})=>{memoryTitles[link.memoryId]=content;return link;});
  const extraIds=[...edges.flatMap(edge=>edge.reviewStatus!=='rejected'&&edge.evidenceMemoryId?[edge.evidenceMemoryId]:[]),...(timeline?.events??[]).map(event=>event.memoryId)];
  for(const row of (await db.prepare(`SELECT m.id,m.content FROM memories m WHERE m.user_id=? AND m.id IN (SELECT value FROM json_each(?)) AND ${eligibleMemory}`).bind(userId,JSON.stringify(extraIds)).all<{id:string;content:string}>()).results) memoryTitles[row.id]=row.content;
  return {entities,edges,links,memoryTitles,truncated,timeline};
}

export async function reviewEdge(db:D1Database,auth:AuthContext,id:string,input:ReviewGraphEdgeRequest):Promise<ReviewGraphEdgeResponse> {
  if(auth.actorType!=='user') throw new GraphError('forbidden',403);
  const previous=await readEdge(db,auth.userId,id);
  if(!previous) throw new GraphError('not_found',404);
  if(previous.version!==input.expectedVersion) throw new GraphError('version_conflict',409);
  if(previous.reviewStatus!=='pending_confirmation') throw new GraphError('not_pending',409);
  const confirm=input.decision==='confirm';
  const eligible=`EXISTS(SELECT 1 ${eventJoin} WHERE ev.user_id=g.user_id AND ev.edge_id=g.id AND ev.event_type='assert' AND ${eligibleMemory})`;
  const conflict=`EXISTS(SELECT 1 FROM graph_edges other WHERE other.user_id=g.user_id AND other.id<>g.id AND other.src_entity_id=g.src_entity_id AND other.dst_entity_id=g.dst_entity_id AND other.relation_type=g.relation_type AND other.status='active' AND other.review_status IN ('unreviewed','confirmed'))`;
  const guard=`g.user_id=? AND g.id=? AND g.version=? AND g.review_status='pending_confirmation' ${confirm?`AND g.status='active' AND ${eligible} AND NOT ${conflict}`:''}`;
  const args=[auth.userId,id,input.expectedVersion],now=Date.now();
  const out=await db.batch([db.prepare(`INSERT INTO audit_logs(id,user_id,actor_type,actor_id,action,severity,resource_type,resource_id,detail_json,created_at) SELECT ?,g.user_id,'user',?,?,'info','graph_edge',g.id,'{}',? FROM graph_edges g WHERE ${guard}`).bind(generateId('audit'),auth.actorId,'graph.edge.'+input.decision,now,...args),
    db.prepare(`UPDATE graph_edges AS g SET status=?,review_status=?,updated_at=max(updated_at,?),version=version+1 WHERE ${guard} RETURNING id,version,status,review_status AS reviewStatus`).bind(confirm?'active':'outdated',confirm?'confirmed':'rejected',now,...args)]);
  const changed=out[1]?.results[0] as Omit<ReviewGraphEdgeResponse['edge'],'lifecycleState'>|undefined;
  if(changed) return {edge:{...changed,lifecycleState:confirm?'active':'rejected'}};
  const why=await db.prepare(`SELECT g.version,${conflict} AS conflict FROM graph_edges g WHERE g.user_id=? AND g.id=?`).bind(auth.userId,id).first<{version:number;conflict:number}>();
  throw new GraphError(!why||why.version!==input.expectedVersion?'version_conflict':why.conflict?'active_edge_conflict':'evidence_not_eligible',409);
}

const EXCLUSIVE_RELATION_GROUPS: Array<Set<string>> = [
  new Set(['located_at', 'located_in', 'currently_at', 'current_location']),
  new Set(['lives_in', 'resides_in']),
];

function exclusivePeerRelations(relationType: string): string[] | null {
  for (const group of EXCLUSIVE_RELATION_GROUPS) {
    if (group.has(relationType)) return [...group];
  }
  return null;
}

export interface RelationWrite {srcId:string;dstId:string;relationType:string;action:'assert'|'end'|'pending';confidence:number;memoryId:string;episodeId:string;quote:string;start:number;time:number;observedAt?:number;expectedEdgeId?:string}
export async function applyRelation(db:D1Database,userId:string,input:RelationWrite) {
  const evidence=await db.prepare(`SELECT me.id FROM memory_evidence me JOIN memories m ON m.id=me.memory_id AND m.user_id=me.user_id JOIN episodes ep ON ep.id=me.episode_id AND ep.user_id=me.user_id WHERE me.user_id=? AND me.memory_id=? AND me.episode_id=? AND me.quote=? AND me.char_start=? AND ep.role='user' AND ${eligibleMemory} ORDER BY me.memory_version DESC,me.id LIMIT 1`).bind(userId,input.memoryId,input.episodeId,input.quote,input.start).first<{id:string}>();
  if (!evidence) return;
  const observedAt = input.observedAt ?? input.time;
  const kind=input.action==='end'?'end':'assert',pending=input.action==='pending';
  const eventId='ge_'+await sha256Hex(JSON.stringify([userId,input.srcId,input.dstId,input.relationType,input.episodeId,input.start,input.quote.length,kind]));
  const id=generateId('edge'),key=[userId,input.srcId,input.dstId,input.relationType];
  const unseen=`NOT EXISTS (SELECT 1 FROM graph_edge_events WHERE id=?)`;
  const current=`SELECT id FROM graph_edges WHERE user_id=? AND src_entity_id=? AND dst_entity_id=? AND relation_type=? AND status='active' AND review_status IN ('unreviewed','confirmed')`;
  const support=`EXISTS(SELECT 1 FROM memory_evidence me JOIN memories m ON m.user_id=me.user_id AND m.id=me.memory_id WHERE me.id=? AND me.user_id=? AND ${eligibleMemory})`;
  const statements:D1PreparedStatement[]=[];
  if(kind==='assert') statements.push(db.prepare(`INSERT OR IGNORE INTO graph_edges(id,user_id,src_entity_id,dst_entity_id,relation_type,weight,confidence,evidence_memory_id,status,review_status,created_at,updated_at,valid_from,version) SELECT ?,?,?,?,?,0.85,?,?,'active',?,?,?,?,1 WHERE ${unseen} AND ${support}`).bind(id,...key,input.confidence,input.memoryId,pending?'pending_confirmation':'unreviewed',observedAt,observedAt,input.time,eventId,evidence.id,userId));
  const target = pending ? 'SELECT id FROM graph_edges WHERE id=?' : kind === 'end' ? `${current} AND id=?` : current;
  const targetArgs = pending ? [id] : kind === 'end' ? [...key, input.expectedEdgeId ?? null] : key;
  const timeGuard=kind==='end'?' AND (valid_from IS NULL OR valid_from<=?)':'';
if (kind === 'assert' && !pending) {
    statements.push(db.prepare(`UPDATE graph_edges SET version=version+1,updated_at=max(updated_at,?)
      WHERE id IN (${current}) AND id<>? AND ${unseen} AND ${support}`)
      .bind(observedAt, ...key, id, eventId, evidence.id, userId));
  }
  statements.push(db.prepare(`INSERT INTO graph_edge_events(id,user_id,edge_id,event_type,evidence_id,created_at)
    SELECT ?,user_id,id,?,?,? FROM graph_edges WHERE id IN (${target}) AND ${unseen} AND ${support}${timeGuard}`)
    .bind(eventId, kind, evidence.id, observedAt, ...targetArgs, eventId, evidence.id, userId, ...(kind === 'end' ? [input.time] : [])));
  if (kind === 'end') {
    statements.push(db.prepare(`UPDATE graph_edges SET status='outdated',valid_until=?,version=version+1,updated_at=max(updated_at,?)
      WHERE status='active' AND user_id=? AND id=(SELECT edge_id FROM graph_edge_events WHERE user_id=? AND id=?)`)
      .bind(input.time, observedAt, userId, userId, eventId));
  }
  const exclusivePeers = kind === 'assert' && !pending ? exclusivePeerRelations(input.relationType) : null;
  if (exclusivePeers) {
    const priorRows = (await db.prepare(
      `SELECT id, dst_entity_id AS dstId, relation_type AS relType FROM graph_edges
       WHERE user_id=? AND src_entity_id=? AND relation_type IN (SELECT value FROM json_each(?)) AND dst_entity_id<>?
         AND status='active' AND review_status IN ('unreviewed','confirmed')
         AND (valid_from IS NULL OR valid_from<=?)`,
    ).bind(userId, input.srcId, JSON.stringify(exclusivePeers), input.dstId, input.time).all<{ id: string; dstId: string; relType: string }>()).results;
    for (const prior of priorRows) {
      const endEvtId = 'ge_' + await sha256Hex(JSON.stringify([userId, input.srcId, prior.dstId, prior.relType, input.episodeId, input.start, input.quote.length, 'end']));
      statements.push(
        db.prepare(`INSERT OR IGNORE INTO graph_edge_events(id,user_id,edge_id,event_type,evidence_id,created_at)
          SELECT ?,user_id,id,'end',?,? FROM graph_edges WHERE user_id=? AND id=? AND status='active' AND ${support}`)
          .bind(endEvtId, evidence.id, observedAt, userId, prior.id, evidence.id, userId),
        db.prepare(`UPDATE graph_edges SET status='outdated',valid_until=?,version=version+1,updated_at=max(updated_at,?)
          WHERE status='active' AND user_id=? AND id=(SELECT edge_id FROM graph_edge_events WHERE user_id=? AND id=?)`)
          .bind(input.time, observedAt, userId, userId, endEvtId),
      );
    }
  }
  await db.batch(statements);
}

export type EvidenceHit = RetrievalEdgeContext & {memoryId:string; newerInterval:number};
export async function relationEvidence(
  db: D1Database, userId: string, entityIds: string[], memoryIds: string[], matchBoth = false,
): Promise<EvidenceHit[]> {
  if (!entityIds.length && !memoryIds.length) return [];
  const fields = `g.id AS edgeId,src.id AS srcEntityId,src.canonical_name AS srcName,dst.id AS dstEntityId,
    dst.canonical_name AS dstName,g.relation_type AS relationType,g.status,g.review_status AS reviewStatus,
    ${lifecycle} AS lifecycleState,g.valid_from AS validFrom,g.valid_until AS validUntil,
    EXISTS(SELECT 1 FROM graph_edges newer WHERE newer.user_id=g.user_id AND newer.src_entity_id=g.src_entity_id
      AND newer.dst_entity_id=g.dst_entity_id AND newer.relation_type=g.relation_type AND newer.id<>g.id
      AND newer.valid_from>=g.valid_until AND newer.review_status IN ('unreviewed','confirmed')) AS newerInterval`;
  const endpoints = `JOIN graph_entities src ON src.user_id=g.user_id AND src.id=g.src_entity_id
    JOIN graph_entities dst ON dst.user_id=g.user_id AND dst.id=g.dst_entity_id`;
  const events = `SELECT ${fields},ev.id AS eventId,ev.event_type AS eventType,me.id AS evidenceId,me.memory_id AS memoryId,
    CASE WHEN g.review_status IN ('confirmed','unreviewed') THEN me.quote ELSE NULL END AS quote
    ${eventJoin} JOIN graph_edges g ON g.user_id=ev.user_id AND g.id=ev.edge_id ${endpoints}`;
  const legacy = `SELECT ${fields},NULL AS eventId,NULL AS eventType,NULL AS evidenceId,m.id AS memoryId,NULL AS quote
    FROM graph_edges g JOIN memories m ON m.user_id=g.user_id AND m.id=g.evidence_memory_id ${endpoints}`;
  const matchEntity = `(g.src_entity_id IN (SELECT value FROM json_each(?2)) ${matchBoth ? 'AND' : 'OR'} g.dst_entity_id IN (SELECT value FROM json_each(?2)))`;
  const matchMemory = 'm.id IN (SELECT value FROM json_each(?2))';
  const noAssertEvent = `NOT EXISTS (SELECT 1 FROM graph_edge_events a WHERE a.user_id=g.user_id AND a.edge_id=g.id AND a.event_type='assert')`;
  const reads: D1PreparedStatement[] = [];
  for (const [list, condition, direct] of [[entityIds, matchEntity, true], [memoryIds, matchMemory, false]] as const) {
    if (!list.length) continue;
    const guard = `WHERE g.user_id=?1 AND ${condition} AND ${eligibleMemory}`;
    const binds = [userId, JSON.stringify(list)];
    reads.push(db.prepare(`${events} ${guard} ORDER BY ev.created_at DESC,ev.id ${direct ? 'LIMIT 120' : ''}`).bind(...binds));
    reads.push(db.prepare(`${legacy} ${guard} AND ${noAssertEvent} ORDER BY g.updated_at DESC,g.id ${direct ? 'LIMIT 120' : ''}`).bind(...binds));
  }
  const hits = (await db.batch<EvidenceHit>(reads)).flatMap(result => result.results);
  return [...new Map(hits.map(hit => [JSON.stringify([hit.edgeId,hit.eventId,hit.memoryId]), hit])).values()];
}
