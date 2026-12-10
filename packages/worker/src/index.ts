/**
 * Personal Memory Engine (PME) — Cloudflare Worker Entry Point (Hono + D1 + Cron).
 * Mounts REST API (/api/v1/*), MCP Streamable HTTP (/mcp), and scheduled Consolidation Cron.
 */

import { Hono } from 'hono';
import { z } from 'zod';
import {
  confirmMemorySchema,
  consolidationOptionsSchema,
  createConversationSchema,
  createMcpTokenSchema,
  createMemorySchema,
  deleteMemorySchema,
  estimateTokens,
  entityTypeSchema,
  loginSchema,
  registerSchema,
  retrieveSchema,
  saveProviderKeySchema,
  updateMemorySchema,
  updateModelConfigSchema,
} from '@pme/shared';
import type {
  ApiToken,
  AuditLogRecord,
  ChatMessage,
  GraphEntityType,
  ProviderCredentialMeta,
  ProviderId,
  UsageLedgerRecord,
} from '@pme/shared';
import type { AppEnv, AuthContext, WorkerEnv } from './env.js';
import {
  encryptSecret,
  generateId,
  generateOpaqueToken,
  hashPassword,
  resolveMasterKeyHex,
  sha256Hex,
  verifyPassword,
} from './auth/crypto.js';
import {
  ALL_OWNER_SCOPES,
  authMiddleware,
  buildSessionCookieHeader,
  checkRateLimit,
  isOriginAllowed,
  requireScope,
  writeAuditLog,
} from './auth/middleware.js';
import {
  APPROVED_PROVIDER_ENDPOINTS,
  callChatModel,
  DEFAULT_MODEL_ROUTING,
  embeddingSpaceForRoute,
  estimateCostUsd,
  getDecryptedProviderKey,
  releaseSpendReservation,
  reserveDailySpend,
  settleDailySpend,
} from './gateway/providers.js';
import {
  appendEpisode,
  backfillCurrentEmbeddings,
  embedTextForUser,
  createConversation,
  createMemory,
  deleteMemory,
  getMemoryDetail,
  getUserModelConfig,
  listConversations,
  listEpisodes,
  listMemories,
  MemoryPoisoningError,
  reviewMemory,
  updateMemory,
  VersionConflictError,
} from './memory/store.js';
import { upsertGraphEdge, upsertGraphEntity } from './memory/graph.js';
import { GraphError, nameStatements, readGraph, reviewEdge } from './memory/temporal.js';
import { reviewGraphEdgeSchema } from '@pme/shared';
import { extractAndStoreFromEpisode, getUserProfile, retrieveMemories } from './memory/retrieval.js';
import { listConsolidationRuns, runConsolidation } from './memory/consolidation.js';
import { createMcpRouter } from './mcp/server.js';
import { exportBackupArchive, importAuthorizedHistoricalText, restoreBackupArchive } from './routes/data.js';

export function createApp() {
  const app = new Hono<AppEnv>();

  // Global security headers & request ID
  app.use('*', async (c, next) => {
    c.set('requestId', generateId('req'));
    await next();
    c.header('X-Content-Type-Options', 'nosniff');
    c.header('Referrer-Policy', 'no-referrer');
    c.header('X-Frame-Options', 'DENY');
  });

  // Public health endpoint (non-sensitive status only)
  app.get('/api/v1/health', (c) =>
    c.json({
      ok: true,
      service: 'personal-memory-engine',
      version: '0.1.1',
      workersAi: Boolean(c.env.AI),
      vectorize: Boolean(c.env.VECTORIZE),
      timestamp: Date.now(),
    }),
  );

  // --- Authentication Endpoints (Public, Rate-Limited) ---

  app.post('/api/v1/auth/register', async (c) => {
    const rl = await checkRateLimit(c.env.DB, 'auth:register', 10);
    if (!rl.allowed) return c.json({ error: 'rate_limit_exceeded' }, 429);

    if (c.env.PME_ALLOW_REGISTRATION !== 'true') {
      return c.json({ error: 'registration_disabled' }, 403);
    }

    const parsed = registerSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: 'invalid_request', details: parsed.error.flatten() }, 400);

    if (c.env.PME_BOOTSTRAP_SECRET && parsed.data.bootstrapSecret !== c.env.PME_BOOTSTRAP_SECRET) {
      return c.json({ error: 'invalid_bootstrap_secret' }, 403);
    }

    const existing = await c.env.DB.prepare('SELECT id FROM users WHERE email = ?')
      .bind(parsed.data.email)
      .first<{ id: string }>();
    if (existing) return c.json({ error: 'email_already_registered' }, 409);

    const iterations = Number(c.env.PME_PBKDF2_ITERATIONS ?? '100000');
    const hashed = await hashPassword(parsed.data.password, Number.isFinite(iterations) ? iterations : 100000);
    const userId = generateId('usr');
    const now = Date.now();
    const defaultLimit = Number(c.env.PME_DEFAULT_DAILY_USD_LIMIT ?? '2.0');
    const sessionId = generateId('sess');
    const rawToken = generateOpaqueToken();
    const tokenHash = await sha256Hex(rawToken);
    const csrfToken = generateOpaqueToken();
    const expiresAt = now + 1000 * 60 * 60 * 24 * 7;

    await c.env.DB.batch([
      c.env.DB.prepare(
        `INSERT INTO users (id, email, password_algo, password_iterations, password_salt, password_hash, daily_usd_limit, restore_generation, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`,
      ).bind(userId, parsed.data.email, hashed.algo, hashed.iterations, hashed.saltHex, hashed.hashHex, defaultLimit, now, now),
      c.env.DB.prepare(
        `INSERT INTO model_configs (user_id, chat_json, extraction_json, embedding_json, updated_at)
         VALUES (?, ?, ?, ?, ?)`,
      ).bind(
        userId,
        JSON.stringify(DEFAULT_MODEL_ROUTING.chat),
        JSON.stringify(DEFAULT_MODEL_ROUTING.extraction),
        JSON.stringify(DEFAULT_MODEL_ROUTING.embedding),
        now,
      ),
      c.env.DB.prepare(
        `INSERT INTO auth_sessions (id, user_id, token_hash, csrf_token, created_at, expires_at, revoked_at)
         VALUES (?, ?, ?, ?, ?, ?, NULL)`,
      ).bind(sessionId, userId, tokenHash, csrfToken, now, expiresAt),
    ]);

    await writeAuditLog(c.env.DB, {
      userId,
      actorType: 'user',
      actorId: userId,
      action: 'auth.registered',
      severity: 'info',
      resourceType: 'user',
      resourceId: userId,
    });

    try {
      c.header('Set-Cookie', buildSessionCookieHeader(rawToken, c.req.url, 60 * 60 * 24 * 7));
    } catch {
      // Non-localhost HTTP test origins rely on sessionToken bearer return
    }

    return c.json(
      {
        user: { id: userId, email: parsed.data.email, dailyUsdLimit: defaultLimit, restoreGeneration: 0, createdAt: now },
        csrfToken,
        sessionToken: rawToken,
      },
      201,
    );
  });

  app.post('/api/v1/auth/login', async (c) => {
    const parsed = loginSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: 'invalid_request' }, 400);

    const rl = await checkRateLimit(c.env.DB, `auth:login:${parsed.data.email.toLowerCase()}`, 15);
    if (!rl.allowed) return c.json({ error: 'rate_limit_exceeded' }, 429);

    const userRow = await c.env.DB.prepare(
      `SELECT id, email, password_iterations, password_salt, password_hash, daily_usd_limit, restore_generation, created_at
       FROM users WHERE email = ?`,
    )
      .bind(parsed.data.email)
      .first<{
        id: string;
        email: string;
        password_iterations: number;
        password_salt: string;
        password_hash: string;
        daily_usd_limit: number;
        restore_generation: number;
        created_at: number;
      }>();

    if (
      !userRow ||
      !(await verifyPassword(parsed.data.password, {
        iterations: userRow.password_iterations,
        saltHex: userRow.password_salt,
        hashHex: userRow.password_hash,
      }))
    ) {
      await writeAuditLog(c.env.DB, {
        userId: userRow?.id ?? null,
        actorType: 'system',
        actorId: null,
        action: 'auth.login_failed',
        severity: 'warning',
        resourceType: 'auth',
        resourceId: null,
      });
      return c.json({ error: 'invalid_credentials' }, 401);
    }

    const now = Date.now();
    const sessionId = generateId('sess');
    const rawToken = generateOpaqueToken();
    const tokenHash = await sha256Hex(rawToken);
    const csrfToken = generateOpaqueToken();
    const expiresAt = now + 1000 * 60 * 60 * 24 * 7;

    await c.env.DB.prepare(
      `INSERT INTO auth_sessions (id, user_id, token_hash, csrf_token, created_at, expires_at, revoked_at)
       VALUES (?, ?, ?, ?, ?, ?, NULL)`,
    )
      .bind(sessionId, userRow.id, tokenHash, csrfToken, now, expiresAt)
      .run();

    await writeAuditLog(c.env.DB, {
      userId: userRow.id,
      actorType: 'user',
      actorId: userRow.id,
      action: 'auth.login_success',
      severity: 'info',
      resourceType: 'auth_session',
      resourceId: sessionId,
    });

    try {
      c.header('Set-Cookie', buildSessionCookieHeader(rawToken, c.req.url, 60 * 60 * 24 * 7));
    } catch {
      // Non-localhost HTTP test origins rely on sessionToken bearer return
    }

    return c.json({
      user: {
        id: userRow.id,
        email: userRow.email,
        dailyUsdLimit: userRow.daily_usd_limit,
        restoreGeneration: userRow.restore_generation,
        createdAt: userRow.created_at,
      },
      csrfToken,
      sessionToken: rawToken,
    });
  });

  // --- Authenticated API Subrouter (Default-Deny) ---
  const api = new Hono<AppEnv>();
  api.use('*', authMiddleware);
  api.use('*', async (c, next) => {
    const auth = c.get('auth')!;
    const rl = await checkRateLimit(c.env.DB, `api:${auth.userId}`, 120);
    if (!rl.allowed) return c.json({ error: 'rate_limit_exceeded' }, 429);
    await next();
  });

  api.get('/auth/me', async (c) => {
    const auth = c.get('auth')!;
    const userRow = await c.env.DB.prepare(
      'SELECT id, email, daily_usd_limit, restore_generation, created_at FROM users WHERE id = ?',
    )
      .bind(auth.userId)
      .first<{
        id: string;
        email: string;
        daily_usd_limit: number;
        restore_generation: number;
        created_at: number;
      }>();
    if (!userRow) return c.json({ error: 'unauthorized' }, 401);
    return c.json({
      user: {
        id: userRow.id,
        email: userRow.email,
        dailyUsdLimit: userRow.daily_usd_limit,
        restoreGeneration: userRow.restore_generation,
        createdAt: userRow.created_at,
      },
      csrfToken: auth.csrfToken ?? '',
    });
  });

  api.post('/auth/logout', async (c) => {
    const auth = c.get('auth')!;
    if (auth.sessionId) {
      await c.env.DB.prepare('UPDATE auth_sessions SET revoked_at = ? WHERE user_id = ? AND id = ?')
        .bind(Date.now(), auth.userId, auth.sessionId)
        .run();
    }
    try {
      c.header('Set-Cookie', buildSessionCookieHeader('', c.req.url, 0));
    } catch {
      // ignore on non-localhost HTTP
    }
    return c.json({ ok: true });
  });

  // Conversations & Episodes
  api.get('/conversations', requireScope('context:read'), async (c) => {
    const auth = c.get('auth')!;
    return c.json({ conversations: await listConversations(c.env.DB, auth.userId) });
  });

  api.post('/conversations', requireScope('memory:write'), async (c) => {
    const auth = c.get('auth')!;
    const parsed = createConversationSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: 'invalid_request' }, 400);
    const conversation = await createConversation(c.env.DB, auth.userId, parsed.data.title);
    return c.json({ conversation }, 201);
  });

  api.delete('/conversations/:id', async (c) => {
    const auth = c.get('auth')!;
    if (auth.actorType !== 'user') return c.json({ error: 'owner_session_required' }, 403);
    const id = c.req.param('id');
    const existing = await c.env.DB.prepare('SELECT id, title FROM conversation_sessions WHERE user_id = ? AND id = ?')
      .bind(auth.userId, id)
      .first<{ id: string; title: string }>();
    if (!existing) return c.json({ error: 'not_found' }, 404);

    await c.env.DB.prepare('DELETE FROM conversation_sessions WHERE user_id = ? AND id = ?')
      .bind(auth.userId, id)
      .run();

    await writeAuditLog(c.env.DB, {
      userId: auth.userId,
      actorType: 'user',
      actorId: auth.userId,
      action: 'conversation.deleted',
      severity: 'info',
      resourceType: 'conversation',
      resourceId: id,
      detail: { title: existing.title.slice(0, 120) },
    });

    return c.json({ ok: true, id });
  });

  api.get('/episodes', requireScope('context:read'), async (c) => {
    const auth = c.get('auth')!;
    const episodes = await listEpisodes(c.env.DB, auth.userId, {
      sessionId: c.req.query('sessionId') || undefined,
      provider: c.req.query('provider') || undefined,
      source: c.req.query('source') || undefined,
      limit: Number(c.req.query('limit') ?? '80') || 80,
    });
    return c.json({ episodes });
  });

  // Chat Workbench Turn (Owner-only per REV-002: reads memories + history + invokes commercial models)
  api.post('/chat', async (c) => {
    const auth = c.get('auth')!;
    if (auth.actorType !== 'user') return c.json({ error: 'owner_session_required' }, 403);
    const body = (await c.req.json().catch(() => null)) as {
      sessionId?: string;
      content?: string;
      providerOverride?: ProviderId;
      modelOverride?: string;
      maxMemoryTokens?: number;
    } | null;

    if (!body || typeof body.sessionId !== 'string' || typeof body.content !== 'string' || !body.content.trim()) {
      return c.json({ error: 'invalid_request' }, 400);
    }

    const cfg = await getUserModelConfig(c.env.DB, auth.userId);
    const chatRoute = {
      ...cfg.chat,
      provider: body.providerOverride ?? cfg.chat.provider,
      model: body.modelOverride ?? cfg.chat.model,
    };

    // Verify conversation ownership
    const conv = await c.env.DB.prepare('SELECT id FROM conversation_sessions WHERE user_id = ? AND id = ?')
      .bind(auth.userId, body.sessionId)
      .first<{ id: string }>();
    if (!conv) return c.json({ error: 'conversation_not_found' }, 404);

    // 1. Persist immutable user episode
    const userEpisode = await appendEpisode(c.env.DB, {
      userId: auth.userId,
      sessionId: body.sessionId,
      role: 'user',
      content: body.content.trim(),
      source: 'web',
      provider: chatRoute.provider,
      modelId: chatRoute.model,
    });

    // 2. Hybrid Retrieval BEFORE calling chat model
    const retrieval = await retrieveMemories(c.env.DB, c.env, auth.userId, {
      query: body.content.trim(),
      sessionId: body.sessionId,
      maxMemoryTokens: body.maxMemoryTokens ?? 1200,
    });

    // 3. Recent turns in same conversation (capped to last 8 turns)
    const groundedLookup = retrieval.trace.queryIntent === 'entity_current' || retrieval.trace.queryIntent === 'entity_history';
    const recentEps = groundedLookup ? [] : await listEpisodes(c.env.DB, auth.userId, { sessionId: body.sessionId, limit: 10 });
    const historyMsgs: ChatMessage[] = recentEps
      .filter((e) => e.id !== userEpisode.id && (e.role === 'user' || e.role === 'assistant'))
      .slice(-6)
      .map((e) => ({ role: e.role as 'user' | 'assistant', content: e.content }));

    const customSystemPrompt = chatRoute.params.systemPrompt?.trim();
    const systemPrompt = [
      'You are a personal AI assistant backed by the user’s Personal Memory Engine (PME).',
      'Use retrieved memories accurately when relevant, respect epistemic provenance, and answer concisely.',
      customSystemPrompt ? `Owner-configured assistant style & persona instructions:\n${customSystemPrompt}` : '',
      groundedLookup ? 'For relationship questions, use only the retrieved evidence. An end event is historical, not current membership. If evidence is missing or the name is ambiguous, say so.' : '',
      retrieval.fencedPromptPreview,
    ]
      .filter(Boolean)
      .join('\n\n');

    const messages: ChatMessage[] = [
      { role: 'system', content: systemPrompt },
      ...historyMsgs,
      { role: 'user', content: body.content.trim() },
    ];

    // 4. Atomic daily spend reservation based on actual assembled prompt size (REV-002)
    const userLimitRow = await c.env.DB.prepare('SELECT daily_usd_limit FROM users WHERE id = ?')
      .bind(auth.userId)
      .first<{ daily_usd_limit: number }>();
    const dailyLimitUsd = userLimitRow?.daily_usd_limit ?? 2.0;
    const assembledInputTokens = messages.reduce((sum, m) => sum + estimateTokens(m.content) + 6, 0);
    const maxOutTokens = chatRoute.params.maxTokens ?? 1024;
    const estCost = estimateCostUsd(chatRoute.provider, chatRoute.model, assembledInputTokens, maxOutTokens);
    const reservation = await reserveDailySpend(c.env.DB, auth.userId, estCost, dailyLimitUsd);
    if (!reservation.ok) {
      return c.json(
        { error: 'daily_spend_limit_exceeded', todayUsd: reservation.todayUsd, limitUsd: reservation.limitUsd },
        429,
      );
    }

    let chatOut;
    try {
      const cred = await getDecryptedProviderKey(c.env.DB, c.env, auth.userId, chatRoute.provider);
      chatOut = await callChatModel({
        route: chatRoute,
        messages,
        apiKey: cred?.apiKey,
        endpointUrl: cred?.endpointUrl,
        env: c.env,
      });
    } catch (err) {
      await releaseSpendReservation(c.env.DB, reservation.reservationId);
      return c.json({ error: err instanceof Error ? err.message : 'model_call_failed' }, 502);
    }

    const actualUsd = estimateCostUsd(
      chatOut.provider,
      chatOut.modelId,
      chatOut.inputTokens,
      chatOut.outputTokens,
    );
    await settleDailySpend(c.env.DB, {
      reservationId: reservation.reservationId,
      userId: auth.userId,
      provider: chatOut.provider,
      modelId: chatOut.modelId,
      operation: 'chat',
      inputTokens: chatOut.inputTokens,
      outputTokens: chatOut.outputTokens,
      actualUsd,
    });

    // 5. Persist assistant episode
    const assistantEpisode = await appendEpisode(c.env.DB, {
      userId: auth.userId,
      sessionId: body.sessionId,
      role: 'assistant',
      content: chatOut.content,
      source: 'web',
      provider: chatOut.provider,
      modelId: chatOut.modelId,
    });

    // 6. Automated memory extraction + conflict resolution from the user turn
    const extraction = await extractAndStoreFromEpisode(c.env.DB, c.env, auth, userEpisode);

    return c.json({
      conversationId: body.sessionId,
      userEpisode,
      assistantEpisode,
      reply: chatOut.content,
      provider: chatOut.provider,
      modelId: chatOut.modelId,
      inputTokens: chatOut.inputTokens,
      outputTokens: chatOut.outputTokens,
      costUsd: actualUsd,
      modelLatencyMs: chatOut.latencyMs,
      retrieval,
      extraction,
    });
  });

  // Semantic Memory CRUD & Retrieval
  api.get('/memories', requireScope('memory:read'), async (c) => {
    const auth = c.get('auth')!;
    const memories = await listMemories(c.env.DB, auth.userId, {
      status: c.req.query('status') || undefined,
      category: c.req.query('category') || undefined,
      epistemicType: c.req.query('epistemicType') || undefined,
      reviewStatus: c.req.query('reviewStatus') || undefined,
      q: c.req.query('q') || undefined,
    });
    return c.json({ memories });
  });

  api.post('/memories', requireScope('memory:write'), async (c) => {
    const auth = c.get('auth')!;
    const parsed = createMemorySchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: 'invalid_request', details: parsed.error.flatten() }, 400);
    try {
      const memory = await createMemory(c.env.DB, c.env, auth, {
        ...parsed.data,
        epistemicType: 'user_statement',
      });
      return c.json({ memory }, 201);
    } catch (err) {
      if (err instanceof MemoryPoisoningError) return c.json({ error: err.message, rules: err.matchedRules }, 400);
      throw err;
    }
  });

  api.post('/memories/retrieve', requireScope('memory:read'), async (c) => {
    const auth = c.get('auth')!;
    const parsed = retrieveSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: 'invalid_request', details: parsed.error.flatten() }, 400);
    const result = await retrieveMemories(c.env.DB, c.env, auth.userId, parsed.data);
    return c.json(result);
  });

  api.get('/memories/:id', requireScope('memory:read'), async (c) => {
    const auth = c.get('auth')!;
    const detail = await getMemoryDetail(c.env.DB, auth.userId, c.req.param('id'), {
      includeEpisodeContent: auth.scopes.has('context:read'),
    });
    if (!detail) return c.json({ error: 'not_found' }, 404);
    return c.json(detail);
  });

  api.patch('/memories/:id', requireScope('memory:write'), async (c) => {
    const auth = c.get('auth')!;
    const parsed = updateMemorySchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: 'invalid_request', details: parsed.error.flatten() }, 400);
    try {
      const memory = await updateMemory(c.env.DB, c.env, auth, c.req.param('id'), parsed.data);
      return c.json({ memory });
    } catch (err) {
      if (err instanceof VersionConflictError) return c.json({ error: err.message }, 409);
      if (err instanceof MemoryPoisoningError) return c.json({ error: err.message, rules: err.matchedRules }, 400);
      if (err instanceof Error && err.message === 'Memory not found') return c.json({ error: 'not_found' }, 404);
      throw err;
    }
  });

  api.post('/memories/:id/confirm', requireScope('memory:write'), async (c) => {
    const auth = c.get('auth')!;
    const parsed = confirmMemorySchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: 'invalid_request' }, 400);
    try {
      const memory = await reviewMemory(c.env.DB, c.env, auth, c.req.param('id'), parsed.data.expectedVersion, 'confirm');
      return c.json({ memory });
    } catch (err) {
      if (err instanceof VersionConflictError) return c.json({ error: err.message }, 409);
      if (err instanceof Error && err.message === 'Memory not found') return c.json({ error: 'not_found' }, 404);
      throw err;
    }
  });

  api.post('/memories/:id/reject', requireScope('memory:write'), async (c) => {
    const auth = c.get('auth')!;
    const parsed = confirmMemorySchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: 'invalid_request' }, 400);
    try {
      const memory = await reviewMemory(c.env.DB, c.env, auth, c.req.param('id'), parsed.data.expectedVersion, 'reject');
      return c.json({ memory });
    } catch (err) {
      if (err instanceof VersionConflictError) return c.json({ error: err.message }, 409);
      if (err instanceof Error && err.message === 'Memory not found') return c.json({ error: 'not_found' }, 404);
      throw err;
    }
  });

  api.delete('/memories/:id', requireScope('memory:delete'), async (c) => {
    const auth = c.get('auth')!;
    const parsed = deleteMemorySchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: 'invalid_request' }, 400);
    try {
      const res = await deleteMemory(
        c.env.DB,
        c.env,
        auth,
        c.req.param('id'),
        parsed.data.expectedVersion,
        parsed.data.suppressReextraction,
      );
      return c.json(res);
    } catch (err) {
      if (err instanceof VersionConflictError) return c.json({ error: err.message }, 409);
      if (err instanceof Error && err.message === 'Memory not found') return c.json({ error: 'not_found' }, 404);
      throw err;
    }
  });

  // Profile & Graph
  api.get('/profile', requireScope('profile:read'), async (c) => {
    const auth = c.get('auth')!;
    const includeInferred = c.req.query('includeInferred') === 'true';
    return c.json(await getUserProfile(c.env.DB, auth.userId, includeInferred));
  });

  api.get('/graph', requireScope('memory:read'), async (c) => {
    const auth = c.get('auth')!;
    try { return c.json(await readGraph(c.env.DB,auth,new URL(c.req.url).searchParams)); }
    catch(error) { if(error instanceof GraphError) return c.json({error:error.code},error.status); throw error; }
  });

  api.post('/graph/edges/:id/review', requireScope('memory:write'), async (c) => {
    const auth=c.get('auth')!;
    if(auth.actorType!=='user') return c.json({error:'forbidden'},403);
    const parsed=reviewGraphEdgeSchema.safeParse(await c.req.json().catch(()=>null));
    if(!parsed.success) return c.json({error:'invalid_request'},400);
    try { return c.json(await reviewEdge(c.env.DB,auth,c.req.param('id'),parsed.data)); }
    catch(error) { if(error instanceof GraphError) return c.json({error:error.code},error.status); throw error; }
  });

  api.post('/graph/entities', requireScope('memory:write'), async (c) => {
    const auth = c.get('auth')!;
    const body = (await c.req.json().catch(() => null)) as {
      entityType?: GraphEntityType;
      canonicalName?: string;
      summary?: string;
      aliases?: string[];
    } | null;
    if (!body?.entityType || !body.canonicalName?.trim()) return c.json({ error: 'invalid_request' }, 400);
    const entity = await upsertGraphEntity(c.env.DB, auth.userId, {
      entityType: body.entityType,
      canonicalName: body.canonicalName,
      summary: body.summary,
      aliases: body.aliases,
    });
    return c.json({ entity }, 201);
  });

  api.patch('/graph/entities/:id', requireScope('memory:write'), async (c) => {
    const auth = c.get('auth')!;
    if (auth.actorType !== 'user') return c.json({ error: 'forbidden' }, 403);
    const parsed = z.object({
      canonicalName: z.string().trim().min(1).max(256),
      entityType: entityTypeSchema,
      aliases: z.array(z.string().trim().min(1).max(256)).max(128),
      summary: z.string().trim().max(4000),
    }).strict().safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: 'invalid_request' }, 400);
    const db = c.env.DB;
    const id = c.req.param('id');
    const { canonicalName, entityType, summary } = parsed.data;
    if (entityType === 'person' && canonicalName.toLowerCase() === 'owner') return c.json({ error: 'reserved_name' }, 409);
    const aliases = [...new Set(parsed.data.aliases)];
    const [result] = await db.batch([
      db.prepare(`UPDATE graph_entities AS e SET canonical_name=?,entity_type=?,aliases_json=?,summary=?,updated_at=?
        WHERE e.user_id=? AND e.id=? AND NOT (e.entity_type='person' AND e.canonical_name='Owner')
        AND NOT EXISTS (SELECT 1 FROM graph_entities conflict
          WHERE conflict.user_id=e.user_id AND conflict.entity_type=? AND conflict.canonical_name=? AND conflict.id<>e.id)`)
        .bind(canonicalName, entityType, JSON.stringify(aliases), summary, Date.now(), auth.userId, id, entityType, canonicalName),
      ...nameStatements(db, auth.userId, id),
    ]);
    if (!result?.meta.changes) {
      const existing = await db.prepare('SELECT 1 FROM graph_entities WHERE user_id=? AND id=?').bind(auth.userId, id).first();
      return existing ? c.json({ error: 'reserved_or_duplicate_entity' }, 409) : c.json({ error: 'not_found' }, 404);
    }
    return c.json({ ok: true });
  });

  api.delete('/graph/entities/:id', requireScope('memory:delete'), async (c) => {
    const auth = c.get('auth')!;
    if (auth.actorType !== 'user') return c.json({ error: 'forbidden' }, 403);
    const db = c.env.DB;
    const id = c.req.param('id');
    const deleted = await db.prepare(`DELETE FROM graph_entities WHERE user_id=? AND id=?
      AND NOT (entity_type='person' AND canonical_name='Owner')`).bind(auth.userId, id).run();
    if (!deleted.meta.changes) {
      const existing = await db.prepare('SELECT 1 FROM graph_entities WHERE user_id=? AND id=?').bind(auth.userId, id).first();
      return existing ? c.json({ error: 'reserved_entity' }, 409) : c.json({ error: 'not_found' }, 404);
    }
    return c.json({ ok: true });
  });

  api.post('/graph/edges', requireScope('memory:write'), async (c) => {
    const auth = c.get('auth')!;
    const body = (await c.req.json().catch(() => null)) as {
      srcEntityId?: string;
      dstEntityId?: string;
      relationType?: string;
      weight?: number;
      confidence?: number;
    } | null;
    if (!body?.srcEntityId || !body.dstEntityId || !body.relationType?.trim()) {
      return c.json({ error: 'invalid_request' }, 400);
    }
    const edge = await upsertGraphEdge(c.env.DB, auth.userId, {
      srcEntityId: body.srcEntityId,
      dstEntityId: body.dstEntityId,
      relationType: body.relationType,
      weight: body.weight,
      confidence: body.confidence,
    });
    return c.json({ ok: true, edge }, 201);
  });

  // Consolidation
  api.get('/consolidate', requireScope('memory:read'), async (c) => {
    const auth = c.get('auth')!;
    return c.json({ runs: await listConsolidationRuns(c.env.DB, auth.userId) });
  });

  api.post('/consolidate', requireScope('memory:consolidate'), async (c) => {
    const auth = c.get('auth')!;
    const parsed = consolidationOptionsSchema.safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) return c.json({ error: 'invalid_request' }, 400);
    return c.json(await runConsolidation(c.env.DB, c.env, auth, parsed.data));
  });

  // Model Gateway Config, Key Vault & Usage (Owner-only administrative reads & writes per REV-002)
  api.get('/models/config', async (c) => {
    const auth = c.get('auth')!;
    if (auth.actorType !== 'user') return c.json({ error: 'owner_session_required' }, 403);
    const [config, keyRows] = await Promise.all([
      getUserModelConfig(c.env.DB, auth.userId),
      c.env.DB.prepare(
        'SELECT id, user_id, provider, endpoint_url, masked_suffix, updated_at FROM provider_credentials WHERE user_id = ?',
      )
        .bind(auth.userId)
        .all<{
          id: string;
          user_id: string;
          provider: ProviderCredentialMeta['provider'];
          endpoint_url: string;
          masked_suffix: string;
          updated_at: number;
        }>(),
    ]);
    const keys: ProviderCredentialMeta[] = keyRows.results.map((k) => ({
      id: k.id,
      userId: k.user_id,
      provider: k.provider,
      maskedSuffix: k.masked_suffix,
      endpointUrl: k.endpoint_url,
      updatedAt: k.updated_at,
    }));
    return c.json({ config, keys });
  });

  api.put('/models/config', async (c) => {
    const auth = c.get('auth')!;
    if (auth.actorType !== 'user') return c.json({ error: 'owner_session_required' }, 403);
    const raw = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
    if (!raw) return c.json({ error: 'invalid_request' }, 400);
    const { dailyUsdLimit, ...routingPatch } = raw;
    const current = await getUserModelConfig(c.env.DB, auth.userId);
    const parsed =
      Object.keys(routingPatch).length > 0 ? updateModelConfigSchema.safeParse(routingPatch) : { success: true as const, data: {} };
    if (!parsed.success) return c.json({ error: 'invalid_request', details: parsed.error.flatten() }, 400);

    const next = {
      chat: parsed.data.chat ?? current.chat,
      extraction: parsed.data.extraction ?? current.extraction,
      embedding: parsed.data.embedding ?? current.embedding,
    };
    if (parsed.data.embedding) {
      if (!embeddingSpaceForRoute(next.embedding)) return c.json({ error: 'unsupported_embedding_route' }, 422);
      if (JSON.stringify(next.embedding) !== JSON.stringify(current.embedding)
          && !await embedTextForUser(c.env.DB, c.env, auth.userId, 'PME embedding probe', next)) {
        return c.json({ error: 'embedding_probe_failed' }, 422);
      }
    }
    const now = Date.now();
    await c.env.DB.prepare(
      `INSERT INTO model_configs (user_id, chat_json, extraction_json, embedding_json, updated_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(user_id) DO UPDATE SET
         chat_json = excluded.chat_json,
         extraction_json = excluded.extraction_json,
         embedding_json = excluded.embedding_json,
         updated_at = excluded.updated_at`,
    )
      .bind(auth.userId, JSON.stringify(next.chat), JSON.stringify(next.extraction), JSON.stringify(next.embedding), now)
      .run();

    let nextLimit = 2.0;
    if (typeof dailyUsdLimit === 'number' && Number.isFinite(dailyUsdLimit) && dailyUsdLimit >= 0) {
      await c.env.DB.prepare('UPDATE users SET daily_usd_limit = ?, updated_at = max(created_at, ?) WHERE id = ?')
        .bind(dailyUsdLimit, now, auth.userId)
        .run();
      nextLimit = dailyUsdLimit;
    } else {
      const row = await c.env.DB.prepare('SELECT daily_usd_limit FROM users WHERE id = ?')
        .bind(auth.userId)
        .first<{ daily_usd_limit: number }>();
      nextLimit = row?.daily_usd_limit ?? 2.0;
    }

    return c.json({ config: next, dailyUsdLimit: nextLimit });
  });

  api.post('/models/embeddings/backfill', async (c) => {
    const auth = c.get('auth')!;
    if (auth.actorType !== 'user') return c.json({ error: 'owner_session_required' }, 403);
    const parsed = z.object({ cursor: z.string().max(128).default(''), limit: z.number().int().min(1).max(6).default(4) })
      .strict().safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: 'invalid_request' }, 400);
    const page = await backfillCurrentEmbeddings(c.env.DB, c.env, auth.userId, parsed.data.cursor, parsed.data.limit);
    return page ? c.json(page) : c.json({ error: 'unsupported_embedding_route' }, 422);
  });

  api.post('/models/keys', async (c) => {
    const auth = c.get('auth')!;
    if (auth.actorType !== 'user') return c.json({ error: 'owner_session_required' }, 403);
    const parsed = saveProviderKeySchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: 'invalid_request' }, 400);

    const id = generateId('cred');
    const now = Date.now();
    const endpointUrl = APPROVED_PROVIDER_ENDPOINTS[parsed.data.provider];
    const aadContext = `${auth.userId}|${parsed.data.provider}|${id}`;
    const masterKey = resolveMasterKeyHex(c.env);
    const enc = await encryptSecret(parsed.data.apiKey, masterKey, 'k1', aadContext);
    const maskedSuffix = parsed.data.apiKey.slice(-4);

    await c.env.DB.prepare(
      `INSERT INTO provider_credentials (id, user_id, provider, endpoint_url, key_id, iv, ciphertext, aad_context, masked_suffix, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(user_id, provider) DO UPDATE SET
         id = excluded.id,
         endpoint_url = excluded.endpoint_url,
         key_id = excluded.key_id,
         iv = excluded.iv,
         ciphertext = excluded.ciphertext,
         aad_context = excluded.aad_context,
         masked_suffix = excluded.masked_suffix,
         updated_at = max(provider_credentials.created_at, excluded.updated_at)`,
    )
      .bind(id, auth.userId, parsed.data.provider, endpointUrl, enc.keyId, enc.ivB64, enc.ciphertextB64, enc.aadContext, maskedSuffix, now, now)
      .run();

    await writeAuditLog(c.env.DB, {
      userId: auth.userId,
      actorType: 'user',
      actorId: auth.userId,
      action: 'provider.key_saved',
      severity: 'info',
      resourceType: 'provider_credential',
      resourceId: parsed.data.provider,
    });

    return c.json({
      credential: { id, userId: auth.userId, provider: parsed.data.provider, maskedSuffix, endpointUrl, updatedAt: now },
    });
  });

  api.delete('/models/keys/:provider', async (c) => {
    const auth = c.get('auth')!;
    if (auth.actorType !== 'user') return c.json({ error: 'owner_session_required' }, 403);
    const provider = c.req.param('provider');
    await c.env.DB.prepare('DELETE FROM provider_credentials WHERE user_id = ? AND provider = ?')
      .bind(auth.userId, provider)
      .run();
    await writeAuditLog(c.env.DB, {
      userId: auth.userId,
      actorType: 'user',
      actorId: auth.userId,
      action: 'provider.key_deleted',
      severity: 'info',
      resourceType: 'provider_credential',
      resourceId: provider,
    });
    return c.json({ ok: true });
  });

  api.get('/usage', async (c) => {
    const auth = c.get('auth')!;
    if (auth.actorType !== 'user') return c.json({ error: 'owner_session_required' }, 403);
    const dayBucket = new Date().toISOString().slice(0, 10);
    const [userRow, todayRow, recentRows] = await Promise.all([
      c.env.DB.prepare('SELECT daily_usd_limit FROM users WHERE id = ?')
        .bind(auth.userId)
        .first<{ daily_usd_limit: number }>(),
      c.env.DB.prepare(
        `SELECT total(CASE status WHEN 'reserved' THEN reserved_usd ELSE settled_usd END) AS todayUsd
         FROM spend_reservations WHERE user_id = ? AND day_bucket = ? AND status IN ('reserved','settled')`,
      )
        .bind(auth.userId, dayBucket)
        .first<{ todayUsd: number }>(),
      c.env.DB.prepare('SELECT * FROM usage_ledger WHERE user_id = ? ORDER BY created_at DESC LIMIT 100')
        .bind(auth.userId)
        .all<{
          id: string;
          user_id: string;
          provider: ProviderId;
          model_id: string;
          input_tokens: number;
          output_tokens: number;
          cost_usd: number;
          created_at: number;
        }>(),
    ]);

    const recent: UsageLedgerRecord[] = recentRows.results.map((r) => ({
      id: r.id,
      userId: r.user_id,
      provider: r.provider,
      modelId: r.model_id,
      inputTokens: r.input_tokens,
      outputTokens: r.output_tokens,
      costUsd: r.cost_usd,
      createdAt: r.created_at,
    }));

    const byMap = new Map<ProviderId, { provider: ProviderId; calls: number; inputTokens: number; outputTokens: number; costUsd: number }>();
    let totalInputTokens = 0;
    let totalOutputTokens = 0;
    for (const r of recent) {
      totalInputTokens += r.inputTokens;
      totalOutputTokens += r.outputTokens;
      const acc = byMap.get(r.provider) ?? { provider: r.provider, calls: 0, inputTokens: 0, outputTokens: 0, costUsd: 0 };
      acc.calls += 1;
      acc.inputTokens += r.inputTokens;
      acc.outputTokens += r.outputTokens;
      acc.costUsd += r.costUsd;
      byMap.set(r.provider, acc);
    }

    return c.json({
      todayUsd: todayRow?.todayUsd ?? 0,
      dailyUsdLimit: userRow?.daily_usd_limit ?? 2.0,
      totalInputTokens,
      totalOutputTokens,
      byProvider: Array.from(byMap.values()),
      recent,
    });
  });

  // MCP Personal Access Tokens
  api.get('/mcp-tokens', async (c) => {
    const auth = c.get('auth')!;
    if (auth.actorType !== 'user') return c.json({ error: 'owner_session_required' }, 403);
    const { results } = await c.env.DB.prepare(
      'SELECT id, user_id, name, scopes_json, created_at, expires_at, revoked_at FROM api_tokens WHERE user_id = ? ORDER BY created_at DESC',
    )
      .bind(auth.userId)
      .all<{
        id: string;
        user_id: string;
        name: string;
        scopes_json: string;
        created_at: number;
        expires_at: number;
        revoked_at: number | null;
      }>();

    const tokens: ApiToken[] = results.map((t) => ({
      id: t.id,
      userId: t.user_id,
      name: t.name,
      scopes: JSON.parse(t.scopes_json) as ApiToken['scopes'],
      createdAt: t.created_at,
      expiresAt: t.expires_at,
      revokedAt: t.revoked_at,
    }));
    return c.json({ tokens });
  });

  api.post('/mcp-tokens', async (c) => {
    const auth = c.get('auth')!;
    if (auth.actorType !== 'user') return c.json({ error: 'owner_session_required' }, 403);
    const parsed = createMcpTokenSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: 'invalid_request', details: parsed.error.flatten() }, 400);

    const id = generateId('pat');
    const now = Date.now();
    const rawToken = `pme_${generateOpaqueToken()}`;
    const tokenHash = await sha256Hex(rawToken);
    const expiresAt = Math.max(now + 60_000, parsed.data.expiresAt);

    await c.env.DB.prepare(
      `INSERT INTO api_tokens (id, user_id, name, token_hash, scopes_json, created_at, expires_at, revoked_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, NULL)`,
    )
      .bind(id, auth.userId, parsed.data.name, tokenHash, JSON.stringify(parsed.data.scopes), now, expiresAt)
      .run();

    await writeAuditLog(c.env.DB, {
      userId: auth.userId,
      actorType: 'user',
      actorId: auth.userId,
      action: 'auth.token_created',
      severity: 'info',
      resourceType: 'api_token',
      resourceId: id,
      detail: { scopes: parsed.data.scopes.join(',') },
    });

    return c.json(
      {
        token: { id, userId: auth.userId, name: parsed.data.name, scopes: parsed.data.scopes, createdAt: now, expiresAt, revokedAt: null },
        plaintextToken: rawToken,
      },
      201,
    );
  });

  api.delete('/mcp-tokens/:id', async (c) => {
    const auth = c.get('auth')!;
    if (auth.actorType !== 'user') return c.json({ error: 'owner_session_required' }, 403);
    const id = c.req.param('id');
    await c.env.DB.prepare('UPDATE api_tokens SET revoked_at = ? WHERE user_id = ? AND id = ?')
      .bind(Date.now(), auth.userId, id)
      .run();
    await writeAuditLog(c.env.DB, {
      userId: auth.userId,
      actorType: 'user',
      actorId: auth.userId,
      action: 'auth.token_revoked',
      severity: 'info',
      resourceType: 'api_token',
      resourceId: id,
    });
    return c.json({ ok: true });
  });

  // Audit & Data Portability (Owner-only per REV-002)
  api.get('/audit', async (c) => {
    const auth = c.get('auth')!;
    if (auth.actorType !== 'user') return c.json({ error: 'owner_session_required' }, 403);
    const limit = Math.max(1, Math.min(200, Number(c.req.query('limit') ?? '60') || 60));
    const { results } = await c.env.DB.prepare(
      'SELECT * FROM audit_logs WHERE user_id = ? ORDER BY created_at DESC LIMIT ?',
    )
      .bind(auth.userId, limit)
      .all<{
        id: string;
        user_id: string | null;
        actor_type: AuditLogRecord['actorType'];
        actor_id: string | null;
        action: string;
        severity: AuditLogRecord['severity'];
        resource_type: string;
        resource_id: string | null;
        detail_json: string;
        created_at: number;
      }>();
    return c.json({
      logs: results.map((l) => ({
        id: l.id,
        userId: l.user_id,
        actorType: l.actor_type,
        actorId: l.actor_id,
        action: l.action,
        severity: l.severity,
        resourceType: l.resource_type,
        resourceId: l.resource_id,
        detail: JSON.parse(l.detail_json) as AuditLogRecord['detail'],
        createdAt: l.created_at,
      })),
    });
  });

  api.get('/data/export', async (c) => {
    const auth = c.get('auth')!;
    if (auth.actorType !== 'user') return c.json({ error: 'owner_session_required' }, 403);
    return c.json(await exportBackupArchive(c.env.DB, auth));
  });

  api.post('/data/restore', async (c) => {
    const auth = c.get('auth')!;
    if (auth.actorType !== 'user') return c.json({ error: 'owner_session_required' }, 403);
    try {
      const payload = await c.req.json();
      return c.json(await restoreBackupArchive(c.env.DB, c.env, auth, payload));
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : 'restore_failed' }, 400);
    }
  });

  api.post('/data/import-episodes', requireScope('memory:write'), async (c) => {
    const auth = c.get('auth')!;
    const body = (await c.req.json().catch(() => null)) as {
      title?: string;
      content?: string;
      sessionId?: string;
      source?: 'web' | 'mcp' | 'api' | 'import';
      provider?: ProviderId | null;
      modelId?: string | null;
      turns?: Array<{ role: 'user' | 'assistant' | 'system_import'; content: string }>;
      extractMemories?: boolean;
    } | null;
    const validTurns = Array.isArray(body?.turns)
      ? body.turns.filter(
          (t) =>
            t &&
            (t.role === 'user' || t.role === 'assistant' || t.role === 'system_import') &&
            typeof t.content === 'string' &&
            t.content.trim().length > 0,
        )
      : [];
    if (!body || (!body.content?.trim() && validTurns.length === 0)) return c.json({ error: 'invalid_request' }, 400);
    const validProviders = new Set<ProviderId>(['openai', 'gemini', 'anthropic', 'deepseek', 'ollama', 'workers_ai', 'mock']);
    const provider = body.provider && validProviders.has(body.provider) ? body.provider : null;
    const validSources = new Set(['web', 'mcp', 'api', 'import'] as const);
    const source = body.source && validSources.has(body.source) ? body.source : 'import';
    return c.json(
      await importAuthorizedHistoricalText(c.env.DB, c.env, auth, {
        title: body.title ?? 'Authorized Historical Import',
        content: body.content,
        sessionId: typeof body.sessionId === 'string' ? body.sessionId : undefined,
        source,
        provider,
        modelId: typeof body.modelId === 'string' ? body.modelId.slice(0, 128) : null,
        turns: validTurns,
        extractMemories: body.extractMemories,
      }),
      201,
    );
  });

  app.route('/api/v1', api);

  // --- Mount Official MCP Streamable HTTP Server (/mcp) ---
  app.use('/mcp', async (c, next) => {
    if (!isOriginAllowed(c, { allowMissingOrigin: true })) {
      return c.json({ error: 'forbidden_origin' }, 403);
    }
    await next();
  });
  app.use('/mcp', authMiddleware);
  app.route('/mcp', createMcpRouter());

  // Serve built Vue 3 SPA via Cloudflare Workers Static Assets when bound (never intercepts /api/* or /mcp)
  app.all('*', async (c) => {
    if (c.env.ASSETS && (c.req.method === 'GET' || c.req.method === 'HEAD')) {
      const url = new URL(c.req.url);
      if (!url.pathname.startsWith('/api/') && url.pathname !== '/mcp' && !url.pathname.startsWith('/mcp/')) {
        const assetResp = await c.env.ASSETS.fetch(c.req.raw);
        if (assetResp.status !== 404) return assetResp;
        return c.env.ASSETS.fetch(new Request(new URL('/index.html', url), c.req.raw));
      }
    }
    return c.json({ error: 'not_found' }, 404);
  });

  return app;
}

const app = createApp();

export default {
  fetch: app.fetch,
  async scheduled(_controller: ScheduledController, env: WorkerEnv, _ctx: ExecutionContext) {
    const { results: users } = await env.DB.prepare('SELECT id, email FROM users ORDER BY updated_at ASC LIMIT 25').all<{
      id: string;
      email: string;
    }>();
    for (const u of users) {
      const cronAuth: AuthContext = {
        userId: u.id,
        email: u.email,
        actorType: 'user',
        actorId: 'cron',
        scopes: new Set(ALL_OWNER_SCOPES),
        authMethod: 'bearer_session',
      };
      try {
        await runConsolidation(env.DB, env, cronAuth, { dryRun: false, maxSessions: 10 });
      } catch (err) {
        await writeAuditLog(env.DB, {
          userId: u.id,
          actorType: 'cron',
          actorId: 'scheduled',
          action: 'consolidation.cron_failed',
          severity: 'error',
          resourceType: 'consolidation_run',
          resourceId: null,
          detail: { error: err instanceof Error ? err.message.slice(0, 200) : 'unknown' },
        });
      }
    }
  },
};
