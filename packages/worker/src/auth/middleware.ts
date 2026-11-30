import type { Context, MiddlewareHandler } from 'hono';
import type { McpScope } from '../../../shared/src/types.js';
import type { AppEnv, AuthContext, WorkerEnv } from '../env.js';
import { generateId, sha256Hex } from './crypto.js';

export const ALL_OWNER_SCOPES: McpScope[] = ['memory:read', 'memory:write', 'memory:delete', 'memory:consolidate', 'profile:read', 'context:read'];
Object.freeze(ALL_OWNER_SCOPES);

export function parseAllowedOrigins(env: WorkerEnv): Set<string> {
  const origins = new Set<string>();
  for (const item of (env.PME_ALLOWED_ORIGINS ?? '').split(',')) {
    const origin = item.trim();
    if (!origin) continue;
    const url = new URL(origin);
    if (!['http:', 'https:'].includes(url.protocol) || url.origin !== origin) throw new Error('Expected a canonical HTTP(S) origin in PME_ALLOWED_ORIGINS');
    origins.add(origin);
  }
  return origins;
}

export function isOriginAllowed(c: Context<AppEnv>, options: { allowMissingOrigin: boolean }): boolean {
  const origin = c.req.header('Origin');
  if (origin === undefined) return options.allowMissingOrigin;
  return origin === new URL(c.req.url).origin || parseAllowedOrigins(c.env).has(origin);
}

export async function checkRateLimit(db: D1Database, bucketKey: string, limitPerMinute: number, nowMs = Date.now()): Promise<{ allowed: boolean; remaining: number; resetAt: number }> {
  if (!Number.isSafeInteger(limitPerMinute) || limitPerMinute < 0 || !Number.isSafeInteger(nowMs) || nowMs < 0) throw new RangeError('Invalid rate limit parameters');
  const start = nowMs - nowMs % 60000;
  const resetAt = start + 60000;
  if (!limitPerMinute) return { allowed: false, remaining: 0, resetAt };
  const row = await db.prepare(`INSERT INTO rate_limit_windows (bucket_key, window_start, count, updated_at)
    VALUES (?1, ?2, 1, ?3) ON CONFLICT(bucket_key) DO UPDATE SET
      count = CASE WHEN excluded.window_start > window_start THEN 1 ELSE count + 1 END,
      window_start = excluded.window_start, updated_at = max(updated_at, excluded.updated_at)
    WHERE excluded.window_start > window_start OR (excluded.window_start = window_start AND count < ?4)
    RETURNING count`).bind(bucketKey, start, nowMs, limitPerMinute).first<{ count: number }>();
  return { allowed: row !== null, remaining: row ? limitPerMinute - row.count : 0, resetAt };
}

interface AuditEntry {
  userId: string | null;
  actorType: 'user' | 'mcp_token' | 'cron' | 'system';
  actorId: string | null;
  action: string;
  severity: 'info' | 'warning' | 'error';
  resourceType: string;
  resourceId: string | null;
  detail?: Record<string, string | number | boolean | null>;
}

export async function writeAuditLog(db: D1Database, entry: AuditEntry): Promise<void> {
  await db.prepare(`INSERT INTO audit_logs (id, user_id, actor_type, actor_id, action, severity, resource_type, resource_id, detail_json, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).bind(generateId('audit'), entry.userId, entry.actorType, entry.actorId, entry.action, entry.severity, entry.resourceType, entry.resourceId, JSON.stringify(entry.detail ?? {}), Date.now()).run();
}

function sessionCookieName(url: URL): string | null {
  if (url.protocol === 'https:') return '__Host-pme_session';
  if (url.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(url.hostname)) return 'pme_session';
  return null;
}

export function extractSessionCookie(c: Context<AppEnv>): string | null {
  const name = sessionCookieName(new URL(c.req.url));
  if (!name) return null;
  const prefix = `${name}=`;
  const matches = (c.req.header('Cookie') ?? '').split(';').map(part => part.trim()).filter(part => part.startsWith(prefix));
  return matches.length === 1 ? matches[0]?.slice(prefix.length) || null : null;
}

export function buildSessionCookieHeader(token: string, reqUrl: string, maxAgeSec: number): string {
  const name = sessionCookieName(new URL(reqUrl));
  if (!name || /[^A-Za-z0-9_-]/.test(token) || (!token && maxAgeSec !== 0) || !Number.isSafeInteger(maxAgeSec) || maxAgeSec < 0) throw new TypeError('Invalid session cookie parameters');
  return `${name}=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${maxAgeSec}${name.startsWith('__Host-') ? '; Secure' : ''}`;
}

interface CredentialRow { kind: 'session' | 'pat'; id: string; user_id: string; email: string; csrf_token: string | null; scopes_json: string | null }

const lookup = `SELECT 'session' AS kind, s.id, s.user_id, u.email, s.csrf_token, NULL AS scopes_json
  FROM auth_sessions s JOIN users u ON u.id = s.user_id
  WHERE s.token_hash = ?1 AND s.revoked_at IS NULL AND s.expires_at > ?2
  UNION ALL SELECT 'pat', t.id, t.user_id, u.email, NULL, t.scopes_json
  FROM api_tokens t JOIN users u ON u.id = t.user_id
  WHERE t.token_hash = ?1 AND t.revoked_at IS NULL AND t.expires_at > ?2`;

function tokenScopes(json: string | null): Set<McpScope> | null {
  if (!json) return null;
  let values: unknown;
  try { values = JSON.parse(json); } catch { return null; }
  if (!Array.isArray(values) || !values.length || !values.every(value => ALL_OWNER_SCOPES.includes(value))) return null;
  return new Set<McpScope>(values);
}

export const authMiddleware: MiddlewareHandler<AppEnv> = async (c, next) => {
  const authorization = c.req.header('Authorization');
  const cookie = authorization === undefined;
  const token = cookie ? extractSessionCookie(c) : /^Bearer +([^\s,]+)$/i.exec(authorization)?.[1];
  const unauthorized = () => c.json({ error: 'unauthorized' }, 401);
  if (!token) return unauthorized();
  const { results } = await c.env.DB.prepare(lookup).bind(await sha256Hex(token), Date.now()).all<CredentialRow>();
  const row = results[0];
  if (results.length !== 1 || !row) return unauthorized();
  let auth: AuthContext;
  if (row.kind === 'session' && row.csrf_token) {
    if (cookie && !['GET', 'HEAD', 'OPTIONS'].includes(c.req.method) && (!isOriginAllowed(c, { allowMissingOrigin: false }) || c.req.header('X-PME-CSRF') !== row.csrf_token)) return c.json({ error: 'forbidden' }, 403);
    auth = { userId: row.user_id, email: row.email, actorType: 'user', actorId: row.user_id, sessionId: row.id, csrfToken: row.csrf_token, scopes: new Set(ALL_OWNER_SCOPES), authMethod: cookie ? 'cookie' : 'bearer_session' };
  } else if (row.kind === 'pat' && !cookie) {
    const scopes = tokenScopes(row.scopes_json);
    if (!scopes) return unauthorized();
    auth = { userId: row.user_id, email: row.email, actorType: 'mcp_token', actorId: row.id, scopes, authMethod: 'bearer_pat' };
  } else return unauthorized();
  c.set('auth', auth);
  await next();
};

export function requireScope(scope: McpScope): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    const auth = c.get('auth');
    if (!auth) return c.json({ error: 'unauthorized' }, 401);
    if (!auth.scopes.has(scope)) {
      await writeAuditLog(c.env.DB, { userId: auth.userId, actorType: auth.actorType, actorId: auth.actorId, action: 'mcp.scope_denied', severity: 'warning', resourceType: 'scope', resourceId: scope });
      return c.json({ error: 'insufficient_scope' }, 403);
    }
    await next();
  };
}
