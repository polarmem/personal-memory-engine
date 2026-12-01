import { detectMemoryPoisoning, entityTypeSchema } from '@pme/shared';
import type { Episode, GraphEntityType, MemoryRecord, ModelRoutingConfig } from '@pme/shared';
import type { AuthContext, WorkerEnv } from '../env.js';
import { sha256Hex } from '../auth/crypto.js';
import { upsertGraphEntity } from './graph.js';
import { createMemory, rowToMemoryRecord, type MemoryRow } from './store.js';
import { applyRelation, matchNames } from './temporal.js';

interface Endpoint { name:string; entityType:GraphEntityType; aliases:string[] }
interface Relation { src:Endpoint|null; dst:Endpoint|null; relationType:string; action:'assert'|'end'|'pending'; quote:string; confidence:number }
const object=(value:unknown):Record<string,unknown> => value!==null&&typeof value==='object'&&!Array.isArray(value)?value as Record<string,unknown>:{};
const clean=(value:unknown):string=>typeof value==='string'&&value.trim().length<=256?value.trim():'';
const ownerSelf=/^(?:Owner|user|self|me|I|我|本人|用户|主人)$/i;
const pronoun=/^(?:你|您|我们|你们|他|她|它|他们|她们|它们|其|对方|那个人|这个人|那个项目|这个项目|we|us|you|he|she|they|him|her|it|them)$/i;
const nonAssertion=/(?:[？?]|(?:吗|么)[。！!]?\s*$|如果|假如|假设|并未|并没有|没有加入|没有退出|未曾|并非|是否|会不会|准备加入|计划加入|打算退出|\b(?:if|suppose|might|did not|never joined)\b)/i;

export function parseJoint(text:string,utterance:string) {
  const trimmed=text.trim().replace(/^```(?:json)?\s*/i,'').replace(/\s*```$/,'').trim();
  let json:unknown;
  try {
    json=JSON.parse(trimmed);
  } catch {
    const startObj=trimmed.indexOf('{'), startArr=trimmed.indexOf('[');
    const start=startObj>=0&&(startArr<0||startObj<startArr)?startObj:startArr;
    const end=start===startObj?trimmed.lastIndexOf('}'):trimmed.lastIndexOf(']');
    if(start<0||end<=start) throw new SyntaxError('No JSON block found');
    json=JSON.parse(trimmed.slice(start,end+1));
  }
  const utteranceLower=utterance.toLowerCase();
  const envelope=object(json), entities=new Map<string,Endpoint|null>(), relations:Relation[]=[];
  for(const item of (Array.isArray(envelope.entities)?envelope.entities:[]).slice(0,64)) {
    const entity=object(item), name=clean(entity.canonicalName??entity.name), kind=entityTypeSchema.safeParse(entity.entityType);
    if(!name||!kind.success) continue;
    const aliases=Array.isArray(entity.aliases)?entity.aliases.map(clean).filter(alias=>alias && utteranceLower.includes(alias.toLowerCase())).slice(0,16):[];
    const endpoint={name,entityType:kind.data,aliases};
    for(const ref of new Set([clean(entity.ref??entity.id),name].filter(Boolean))) entities.set(ref,entities.has(ref)?null:endpoint);
  }
  for(const item of (Array.isArray(envelope.relations)?envelope.relations:[]).slice(0,12)) {
    const rel=object(item),quote=typeof rel.quote==='string'?rel.quote.trim():'',relationType=clean(rel.relationType);
    if(!quote||quote.length>8192||!utterance.includes(quote)||nonAssertion.test(utterance.split(/[。！!\n]/).find(part=>part.includes(quote))??quote)||!/^\w[\w-]{0,63}$/.test(relationType)||!['assert','end','pending'].includes(String(rel.action))) continue;
    const src=entities.get(clean(rel.src))??null,dst=entities.get(clean(rel.dst))??null;
    const confidence=typeof rel.confidence==='number'&&Number.isFinite(rel.confidence)?Math.max(0,Math.min(1,rel.confidence)):0.65;
    relations.push({src,dst,quote,relationType,action:rel.action as Relation['action'],confidence});
  }
  const raw=Array.isArray(json)?json:envelope.memories;
  return {memories:Array.isArray(raw)?raw.slice(0,5).map(object):[],relations};
}

const calendarDate = /(?:在|于)?(?:\b(\d{4})-(\d{1,2})-(\d{1,2})\b|(\d{4})年(\d{1,2})月(\d{1,2})日)/u;
const coarseTime = /去年|前年|今年|上个月|上周|\d{4}年|\blast (?:year|month|week)\b/i;

function effectiveRelationTime(quote: string, observedAt: number): number | null {
  const absolute = calendarDate.exec(quote);
  if (absolute) {
    const [, y, m, d, zhY, zhM, zhD] = absolute;
    const [year, month, day] = [y ?? zhY, m ?? zhM, d ?? zhD].map(Number);
    const time = Date.UTC(year!, month! - 1, day!);
    const date = new Date(time);
    return year! >= 1900 && date.getUTCMonth() === month! - 1 && date.getUTCDate() === day && time <= observedAt ? time : null;
  }
  if (coarseTime.test(quote)) return null;
  return observedAt;
}

export function ruleRelations(utterance:string):Relation[] {
  const relations:Relation[]=[];
  for(const sentence of utterance.match(/[^。！？.!?；;\n]+[？?]?/gu)??[]) {
    const quote=sentence.trim();
    if(!quote||nonAssertion.test(quote)||/不|没|可能|据说|听说|计划|打算|想要|也许|大概|似乎/.test(quote)) continue;
    const normalizedQuote=quote.replace(calendarDate,'').replace(coarseTime,'').replace(/\s+/g,'');
    const matched=/^([\p{Script=Han}A-Za-z][\p{Script=Han}A-Za-z0-9_-]{0,18}?)(重新加入|再次加入|加入|退出|离开)了?([\p{Script=Han}A-Za-z0-9_-]{1,32})$/u.exec(normalizedQuote);
    if(matched) relations.push({src:{name:matched[1]!,entityType:'person',aliases:[]},dst:{name:matched[3]!,entityType:'project',aliases:[]},action:/退出|离开/.test(matched[2]!)?'end':'assert',relationType:'member_of',quote,confidence:0.9});
    else if(/^(他|她|他们|她们)(退出|离开)了?$/.test(quote)) relations.push({src:null,dst:null,action:'end',relationType:'member_of',quote,confidence:0.4});
  }
  return relations.slice(0,12);
}

export async function relevantReferences(db:D1Database,userId:string,text:string) {
  const ids=(await matchNames(db,userId,text)).slice(0,25).map(hit=>hit.entityId);
  const rows=await db.prepare(`SELECT id,canonical_name AS canonicalName,entity_type AS entityType,aliases_json AS aliases FROM graph_entities WHERE user_id=? AND id IN (SELECT value FROM json_each(?)) ORDER BY id LIMIT 25`).bind(userId,JSON.stringify(ids)).all<{id:string;canonicalName:string;entityType:string;aliases:string}>();
  return rows.results.map(({aliases,...entity})=>({...entity,aliases:(JSON.parse(aliases) as string[]).filter(alias=>text.includes(alias)).slice(0,8)}));
}

async function resolveEndpoint(db:D1Database,userId:string,endpoint:Endpoint|null,quote:string) {
  if(!endpoint||pronoun.test(endpoint.name)) return null;
  if(endpoint.entityType==='person'&&ownerSelf.test(endpoint.name)) {
    const existing=await db.prepare(`SELECT id FROM graph_entities WHERE user_id=? AND entity_type='person' AND canonical_name='Owner' LIMIT 1`).bind(userId).first<{id:string}>();
    return {id:existing?.id,name:'Owner',entityType:'person' as GraphEntityType,aliases:[] as string[]};
  }
  const quoteLower=quote.toLowerCase();
  const mentions=[endpoint.name,...endpoint.aliases].filter(name=>name&&quoteLower.includes(name.toLowerCase())&&!pronoun.test(name));
  if(!mentions.length) return null;
  const rows=(await db.prepare(`SELECT DISTINCT e.id,e.canonical_name AS name,e.entity_type AS kind FROM graph_entity_names n JOIN graph_entities e ON e.user_id=n.user_id AND e.id=n.entity_id WHERE n.user_id=? AND n.normalized_name IN (SELECT lower(trim(value)) FROM json_each(?)) LIMIT 2`).bind(userId,JSON.stringify(mentions)).all<{id:string;name:string;kind:string}>()).results;
  if(rows.length>1 || (rows[0]&&rows[0].kind!==endpoint.entityType)) return null;
  if(!rows.length&&!mentions.includes(endpoint.name)) return null;
  return {id:rows[0]?.id,name:rows[0]?.name??endpoint.name,entityType:endpoint.entityType,aliases:mentions.filter(name=>name!==endpoint.name)};
}

function inferRelationCategory(relationType:string,dstType?:GraphEntityType):'explicit_fact'|'preference'|'project'|'relationship' {
  const rel=relationType.toLowerCase();
  if(/^(?:located_at|located_in|currently_at|current_location|lives_in|resides_in|from|born_in|works_as|occupation|role_is)$/.test(rel) || dstType==='place') return 'explicit_fact';
  if(/^(?:likes|dislikes|plays|prefers|favorite|hates|enjoys|loves_game|eats)$/.test(rel)) return 'preference';
  if(/^(?:member_of|works_on|contributes_to|leads|builds|develops)$/.test(rel) || dstType==='project') return 'project';
  return 'relationship';
}

function normalizeUserStatementContent(quote:string):string {
  // Keep quoted spans intact; convert leading/standalone first-person "我的"/"我" into unambiguous third-person "用户的"/"用户"
  return quote
    .replace(/(^|[，,；;。\s])我的/g, '$1用户的')
    .replace(/(^|[，,；;。\s])我(?![们們])/g, '$1用户');
}

export async function writeRelations(db:D1Database,env:WorkerEnv,auth:AuthContext,episode:Episode,relations:Relation[],modelConfig:ModelRoutingConfig) {
  const created:MemoryRecord[]=[];
  if(episode.role!=='user'||detectMemoryPoisoning(episode.content).blocked) return created;
  for(const rel of relations) {
    const start=episode.content.indexOf(rel.quote);
    if(start<0||nonAssertion.test(rel.quote)||detectMemoryPoisoning(rel.quote).blocked) continue;
    const [src,dst]=await Promise.all([resolveEndpoint(db,auth.userId,rel.src,rel.quote),resolveEndpoint(db,auth.userId,rel.dst,rel.quote)]);
    const effectiveAt = effectiveRelationTime(rel.quote, episode.createdAt);
    const current=rel.action==='end'&&src?.id&&dst?.id ? await db.prepare(`SELECT id FROM graph_edges WHERE user_id=? AND src_entity_id=? AND dst_entity_id=? AND relation_type=? AND status='active' AND review_status IN ('unreviewed','confirmed') AND (valid_from IS NULL OR valid_from<=?)`).bind(auth.userId,src.id,dst.id,rel.relationType,effectiveAt).first<{id:string}>():null;
    const unresolved=effectiveAt===null||!src||!dst||src.name===dst.name||(rel.action==='end'&&(!current||rel.confidence<0.65));
    // Drop tiny unresolved chatter fragments (e.g. isolated 2-4 char words like "GTA" / "圣歌") unless it's an explicit end mention
    if(unresolved && rel.action!=='end' && rel.quote.length<6) continue;
    const normalizedContent=normalizeUserStatementContent(rel.quote);
    const category=inferRelationCategory(rel.relationType,dst?.entityType);
    const key='rel_evt:'+await sha256Hex(JSON.stringify([episode.id,start,rel.quote.length,rel.src?.name,rel.dst?.name,rel.relationType,rel.action]));
    const tomb=await db.prepare(`SELECT 1 FROM deleted_tombstones WHERE user_id=? AND suppress_reextraction=1 AND (content_sha256=? OR content_sha256=? OR canonical_key=?) LIMIT 1`).bind(auth.userId,await sha256Hex(rel.quote),await sha256Hex(normalizedContent),key).first();
    if(tomb) continue;
    const existing = unresolved
      ? await db.prepare(`SELECT * FROM memories WHERE user_id=? AND (canonical_key=? OR (status='active' AND (content=? OR content=?))) ORDER BY created_at LIMIT 1`).bind(auth.userId,key,normalizedContent,rel.quote).first<MemoryRow>()
      : await db.prepare('SELECT * FROM memories WHERE user_id=? AND canonical_key=? ORDER BY created_at LIMIT 1').bind(auth.userId,key).first<MemoryRow>();
    const memory = existing?rowToMemoryRecord(existing):await createMemory(db,env,auth,{content:normalizedContent,category,canonicalKey:key,singleValued:true,confidence:rel.confidence,reviewStatus:unresolved?'pending_confirmation':'unreviewed',evidence:[{episodeId:episode.id,quote:rel.quote,charStart:start,charEnd:start+rel.quote.length}],preloaded:{modelConfig}});
    if(!existing) created.push(memory);
    if(unresolved||!src||!dst||effectiveAt===null||memory.status!=='active'||memory.reviewStatus==='pending_confirmation'||memory.reviewStatus==='rejected') continue;
    const materialize=async(endpoint:NonNullable<typeof src>)=>endpoint.id&&!endpoint.aliases.length?endpoint.id:(await upsertGraphEntity(db,auth.userId,{entityType:endpoint.entityType,canonicalName:endpoint.name,aliases:endpoint.aliases})).id;
    await applyRelation(db,auth.userId,{srcId:await materialize(src),dstId:await materialize(dst),action:rel.action==='assert'&&rel.confidence<0.65?'pending':rel.action,confidence:rel.confidence,relationType:rel.relationType,memoryId:memory.id,episodeId:episode.id,quote:rel.quote,start,time:effectiveAt,observedAt:episode.createdAt,expectedEdgeId:current?.id});
  }
  return created;
}
