import { computeDeterministicHashEmbedding, tokenizeForSearch } from '@pme/shared';
import type { ChatMessage, ModelRoutingConfig, ProviderId } from '@pme/shared';
import type { WorkerEnv } from '../env.js';
import { decryptSecret, resolveMasterKeyHex } from '../auth/crypto.js';

export const APPROVED_PROVIDER_ENDPOINTS = Object.freeze({
  openai: 'https://api.openai.com/v1',
  gemini: 'https://generativelanguage.googleapis.com/v1beta',
  anthropic: 'https://api.anthropic.com/v1',
  deepseek: 'https://api.deepseek.com/v1',
});
type Commercial = keyof typeof APPROVED_PROVIDER_ENDPOINTS;

export const DEFAULT_MODEL_ROUTING: ModelRoutingConfig = {
  chat: { provider: 'mock', model: 'pme-synthetic-v1', params: { temperature: 0.4 } },
  extraction: { provider: 'mock', model: 'pme-synthetic-v1', params: { temperature: 0.1 } },
  embedding: { provider: 'mock', model: 'hash-v1', params: { dimensions: 128 } },
};

// USD per million standard text tokens. DeepSeek reservations use peak cache-miss rates.
const rates: Record<string, readonly [number, number]> = {
  'openai:gpt-6-luna': [0.10, 0.50], 'openai:gpt-6.1-sol': [2.0, 10.0],
  'openai:gpt-4.1-mini': [0.4, 1.6], 'openai:gpt-4o-mini': [0.15, 0.6],
  'openai:text-embedding-3-small': [0.02, 0], 'openai:text-embedding-3-large': [0.13, 0],
  'gemini:gemini-3.8-flash': [0.75, 3.75], 'gemini:gemini-4-carbon': [2.0, 10.0],
  'gemini:gemini-2.5-flash': [0.30, 2.50], 'gemini:gemini-2.5-flash-lite': [0.10, 0.40],
  'gemini:gemini-embedding-001': [0.15, 0],
  'anthropic:claude-sonnet-5.5': [2.0, 10.0], 'anthropic:claude-haiku-5.5': [0.10, 0.50],
  'anthropic:claude-sonnet-5': [2, 10], 'anthropic:claude-opus-5': [5, 25],
  'anthropic:claude-haiku-4-5': [1, 5], 'anthropic:claude-sonnet-4-6': [3, 15],
  'deepseek:deepseek-flash': [0.30, 1.20], 'deepseek:deepseek-v4-flash': [0.30, 1.20],
  'deepseek:deepseek-v4-pro': [1.32, 3.96],
};
function amount(n: number): number {
  if (!Number.isFinite(n) || n < 0) throw new RangeError('Invalid amount');
  return n;
}
function tokens(n: number): number {
  if (!Number.isSafeInteger(n)) throw new RangeError('Invalid token count');
  return amount(n);
}
export function estimateCostUsd(provider: ProviderId, modelId: string, inputTokens: number, outputTokens: number): number {
  tokens(inputTokens);
  tokens(outputTokens);
  if (provider === 'mock' || provider === 'ollama' || provider === 'workers_ai') return 0;
  const rate = rates[`${provider}:${modelId}`] ?? [1.0, 4.0];
  return (rate[0] * inputTokens + rate[1] * outputTokens) / 1_000_000;
}

export async function reserveDailySpend(db: D1Database, userId: string, estimatedUsd: number, dailyLimitUsd: number, nowMs = Date.now()) {
  amount(estimatedUsd);
  amount(dailyLimitUsd);
  const day = new Date(nowMs).toISOString().slice(0, 10);
  const id = crypto.randomUUID();
  const total = `SELECT total(CASE status WHEN 'reserved' THEN reserved_usd ELSE settled_usd END) AS todayUsd
    FROM spend_reservations WHERE user_id=?1 AND day_bucket=?2 AND status IN ('reserved','settled')`;
  const [insert, balance] = await db.batch<{ todayUsd: number }>([
    db.prepare(`INSERT INTO spend_reservations(id,user_id,day_bucket,reserved_usd,created_at,updated_at)
      SELECT ?3,?1,?2,?4,?5,?5 FROM (${total}) WHERE todayUsd + ?4 <= ?6`)
      .bind(userId, day, id, estimatedUsd, nowMs, dailyLimitUsd),
    db.prepare(total).bind(userId, day),
  ]);
  const todayUsd = balance?.results[0]?.todayUsd;
  if (!insert || todayUsd === undefined) throw new Error('Missing reservation result');
  return insert.meta.changes === 1 ? { ok: true as const, reservationId: id, todayUsd, limitUsd: dailyLimitUsd }
    : { ok: false as const, todayUsd, limitUsd: dailyLimitUsd };
}
interface Settlement {
  reservationId: string; userId: string; provider: ProviderId; modelId: string; operation: string;
  inputTokens: number; outputTokens: number; actualUsd: number; nowMs?: number;
}
export async function settleDailySpend(db: D1Database, p: Settlement): Promise<void> {
  const now = p.nowMs ?? Date.now();
  const [, , check] = await db.batch([
    db.prepare(`INSERT INTO usage_ledger(id,user_id,provider,model_id,operation,input_tokens,output_tokens,cost_usd,created_at)
      SELECT id,user_id,?3,?4,?5,?6,?7,?8,?9 FROM spend_reservations WHERE id=?1 AND user_id=?2 AND status='reserved'`)
      .bind(p.reservationId,p.userId,p.provider,p.modelId,p.operation,tokens(p.inputTokens),tokens(p.outputTokens),amount(p.actualUsd),now),
    db.prepare(`UPDATE spend_reservations SET status='settled',settled_usd=?,updated_at=max(created_at,?) WHERE id=? AND user_id=? AND status='reserved'`)
      .bind(p.actualUsd,now,p.reservationId,p.userId),
    db.prepare(`SELECT id FROM usage_ledger WHERE id=? AND user_id=? AND provider=? AND model_id=? AND operation=? AND input_tokens=? AND output_tokens=? AND cost_usd=?`)
      .bind(p.reservationId,p.userId,p.provider,p.modelId,p.operation,p.inputTokens,p.outputTokens,p.actualUsd),
  ]);
  if (!check?.results.length) throw new Error('Invalid or conflicting settlement');
}
export async function releaseSpendReservation(db: D1Database, reservationId: string): Promise<void> {
  await db.prepare(`UPDATE spend_reservations SET status='released',updated_at=max(created_at,?) WHERE id=? AND status='reserved'`).bind(Date.now(),reservationId).run();
}

function commercialEndpoint(provider: Commercial, override?: string) {
  const base = APPROVED_PROVIDER_ENDPOINTS[provider];
  if (override !== undefined && override.replace(/\/$/, '') !== base) throw new Error('Unapproved provider endpoint');
  return base;
}
export async function getDecryptedProviderKey(db: D1Database, env: WorkerEnv, userId: string, provider: ProviderId) {
  if (provider === 'workers_ai' || provider === 'ollama' || provider === 'mock') return null;
  const row = await db.prepare('SELECT endpoint_url,key_id,iv,ciphertext,aad_context FROM provider_credentials WHERE user_id=? AND provider=?')
    .bind(userId,provider).first<{ endpoint_url: string; key_id: string; iv: string; ciphertext: string; aad_context: string }>();
  if (!row) return null;
  const endpointUrl = commercialEndpoint(provider,row.endpoint_url);
  const master = resolveMasterKeyHex(env);
  const apiKey = await decryptSecret({ ivB64: row.iv, ciphertextB64: row.ciphertext, aadContext: row.aad_context }, master);
  return { apiKey, endpointUrl };
}

type Access = { apiKey?: string; endpointUrl?: string; env: WorkerEnv };
async function post(provider: Commercial | 'ollama', path: string, body: unknown, access: Access): Promise<unknown> {
  const headers: Record<string,string> = { 'Content-Type': 'application/json' };
  let base: string;
  if (provider === 'ollama') {
    const url = new URL(access.endpointUrl ?? 'http://127.0.0.1:11434');
    if (!['http:','https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw new Error('Invalid Ollama URL');
    base = url.href.replace(/\/$/, '');
  } else {
    base = commercialEndpoint(provider,access.endpointUrl);
    if (!access.apiKey) throw new Error(`Missing ${provider} credential`);
    if (provider === 'gemini') headers['x-goog-api-key'] = access.apiKey;
    else if (provider === 'anthropic') {
      headers['x-api-key'] = access.apiKey;
      headers['anthropic-version'] = '2023-06-01';
    } else headers.Authorization = `Bearer ${access.apiKey}`;
  }
  const response = await fetch(base + path, { method: 'POST', redirect: 'manual', headers, body: JSON.stringify(body), signal: AbortSignal.timeout(60000) });
  if (response.status >= 300 && response.status < 400) throw new Error(`${provider} returned unexpected redirect HTTP ${response.status}`);
  if (!response.ok) throw new Error(`${provider} returned HTTP ${response.status}`);
  return response.json();
}
function obj(v: unknown): Record<string,unknown> {
  return v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string,unknown> : {};
}
function list(v: unknown): unknown[] { return Array.isArray(v) ? v : []; }
function textParts(v: unknown) { return list(v).map(obj).filter(x => x.thought !== true).map(x => typeof x.text === 'string' ? x.text : '').join(''); }
function count(v: unknown, fallback: number) { return typeof v === 'number' ? tokens(v) : fallback; }
function approx(s: string) { return Math.ceil(new TextEncoder().encode(s).length / 4); }
function memoryLines(block: string): string[] {
  try {
    const parsed: unknown = JSON.parse(block);
    return list(Array.isArray(parsed) ? parsed : obj(parsed).memories).map(obj)
      .filter(m => typeof m.content === 'string' && typeof (m.id ?? m.memoryId) === 'string')
      .map(m => `[${m.id ?? m.memoryId}] ${m.content}`);
  } catch { return block.split(/\r?\n/).map(s => s.trim()).filter(Boolean); }
}
function mockAnswer(system: string, messages: ChatMessage[], model: string) {
  const question = [...messages].reverse().find(m => m.role === 'user')?.content ?? '';
  const terms = (s: string) => tokenizeForSearch(s, { dropStopwords: true, maxTokens: 256 });
  const noise = new Set('what which where when who how does did have remember recall tell about memory memories please according said say my me i is are the'.split(' '));
  const keys = new Set(terms(question).filter(t => !noise.has(t)));
  const lines = Array.from(system.matchAll(/<pme_memory_context[^>]*>([\s\S]*?)<\/pme_memory_context>/g)).flatMap(m => memoryLines(m[1] ?? ''));
  const matches = lines.map((line,index) => ({ line, index, score: [...new Set(terms(line.replace(/^\s*\d+\.\s*\[[^\]]*\]/,'')))].filter(t => keys.has(t)).length }))
    .filter(m => m.score > 0).sort((a,b) => b.score-a.score || a.index-b.index).slice(0,3);
  return `[Mock: ${model}] ` + (matches.length ? matches.map(m => m.line).join('\n') : (lines.length ? lines.slice(0, 2).join('\n') : 'No matching memory was found.'));
}
export async function callChatModel(p: Access & { route: ModelRoutingConfig['chat']; messages: ChatMessage[] }) {
  const start = Date.now();
  const provider = p.route.provider;
  const modelId = p.route.model;
  const system = p.messages.filter(m => m.role === 'system').map(m => m.content).join('\n');
  const turns = p.messages.filter(m => m.role !== 'system');
  let content: unknown;
  let input: unknown;
  let output: unknown;
  if (provider === 'mock') content = mockAnswer(system,p.messages,modelId);
  else if (provider === 'gemini') {
    const r = obj(await post(provider,`/models/${encodeURIComponent(modelId)}:generateContent`, {
      systemInstruction: system ? { parts: [{ text: system }] } : undefined,
      contents: turns.map(m => ({ role: m.role === 'assistant' ? 'model' : 'user', parts: [{ text: m.content }] })),
    },p));
    content = textParts(obj(obj(list(r.candidates)[0]).content).parts);
    const usage = obj(r.usageMetadata);
    input = usage.promptTokenCount;
    output = count(usage.candidatesTokenCount,0) + count(usage.thoughtsTokenCount,0);
  } else if (provider === 'anthropic') {
    const r = obj(await post(provider,'/messages',{ model: modelId, system, messages: turns, max_tokens: 1024 },p));
    content = textParts(r.content);
    input = obj(r.usage).input_tokens;
    output = obj(r.usage).output_tokens;
  } else if (provider === 'workers_ai') {
    if (!p.env.AI) throw new Error('Missing Workers AI binding');
    const ai = p.env.AI as unknown as { run(model: string, input: Record<string, unknown>): Promise<unknown> };
    const r = obj(await ai.run(modelId, { messages: p.messages, max_tokens: p.route.params.maxTokens ?? 1024 }));
    const choiceMsg = obj(obj(list(r.choices)[0]).message);
    content = typeof r.response === 'string' && r.response.trim() ? r.response : choiceMsg.content;
    input = obj(r.usage).prompt_tokens;
    output = obj(r.usage).completion_tokens;
  } else {
    const ollama = provider === 'ollama';
    const r = obj(await post(provider,ollama ? '/api/chat' : '/chat/completions',{ model: modelId, messages: p.messages, stream: false },p));
    content = obj(ollama ? r.message : obj(list(r.choices)[0]).message).content;
    input = ollama ? r.prompt_eval_count : obj(r.usage).prompt_tokens;
    output = ollama ? r.eval_count : obj(r.usage).completion_tokens;
  }
  if (typeof content !== 'string' || !content.trim()) throw new Error(`Empty ${provider} chat response`);
  return { content, provider, modelId, inputTokens: count(input,approx(JSON.stringify(p.messages))), outputTokens: count(output,approx(content)), latencyMs: Date.now()-start };
}
export function embeddingSpaceForRoute(route: ModelRoutingConfig['embedding']) {
  const { provider, model } = route;
  const dimensions = route.params.dimensions ?? (provider === 'mock' ? 128 : provider === 'workers_ai' ? 1024 : 1536);
  if (!Number.isSafeInteger(dimensions) || dimensions <= 0 || dimensions > 65536) return null;
  if (provider === 'workers_ai' ? model !== '@cf/baai/bge-m3' || dimensions !== 1024
    : provider === 'mock' ? model !== 'hash-v1'
    : !['openai','gemini','ollama'].includes(provider)) return null;
  return { dimensions, embeddingSpaceId: provider + ':' + model + ':' + dimensions };
}

export async function callEmbeddingModel(p: Access & { route: ModelRoutingConfig['embedding']; text: string }) {
  const start = Date.now();
  const provider = p.route.provider;
  const modelId = p.route.model;
  const space = embeddingSpaceForRoute(p.route);
  if (!space) return null;
  const { dimensions } = space;
  try {
    let raw: unknown;
    let input: unknown;
    if (provider === 'mock') {
      if (modelId !== 'hash-v1') return null;
      raw = computeDeterministicHashEmbedding(p.text,dimensions);
    } else if (provider === 'openai') {
      const r = obj(await post(provider,'/embeddings',{ model: modelId, input: p.text, dimensions },p));
      raw = obj(list(r.data)[0]).embedding;
      input = obj(r.usage).prompt_tokens;
    } else if (provider === 'gemini') {
      const r = obj(await post(provider,`/models/${encodeURIComponent(modelId)}:embedContent`,{
        model: `models/${modelId}`, content: { parts: [{ text: p.text }] }, outputDimensionality: dimensions,
      },p));
      raw = obj(r.embedding).values;
    } else if (provider === 'ollama') {
      const r = obj(await post(provider,'/api/embed',{ model: modelId, input: p.text, dimensions },p));
      raw = list(r.embeddings)[0];
      input = r.prompt_eval_count;
    } else if (provider === 'workers_ai' && p.env.AI && modelId === '@cf/baai/bge-m3') {
      const ai = p.env.AI as unknown as { run(model: string, input: Record<string, unknown>): Promise<unknown> };
      const r = obj(await ai.run('@cf/baai/bge-m3', { text: [p.text] }));
      raw = list(r.data)[0];
    } else return null;
    if (!(raw instanceof Float32Array) && !Array.isArray(raw)) return null;
    if (raw.length !== dimensions || !raw.every(Number.isFinite)) return null;
    const vector = Float32Array.from(raw);
    if (!vector.every(Number.isFinite)) return null;
    return { vector, ...space, inputTokens: count(input,approx(p.text)), latencyMs: Date.now()-start };
  } catch { return null; }
}
