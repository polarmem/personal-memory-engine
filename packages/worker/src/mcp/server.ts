/**
 * Official MCP Streamable HTTP Server (Protocol Revision 2025-03-26, ADR-005).
 * Authored by GPT Codex; JSON Schema descriptors adapted for pinned zod@3.24.1.
 */

import { Hono } from 'hono';
import type { z } from 'zod';
import { mcpToolSchemas } from '@pme/shared';
import type { McpScope } from '@pme/shared';
import { writeAuditLog } from '../auth/middleware.js';
import type { AppEnv, AuthContext, WorkerEnv } from '../env.js';
import { runConsolidation } from '../memory/consolidation.js';
import { getUserProfile, retrieveMemories } from '../memory/retrieval.js';
import {
  createMemory,
  deleteMemory,
  getMemoryDetail,
  listEpisodes,
  MemoryPoisoningError,
  updateMemory,
  VersionConflictError,
} from '../memory/store.js';

class InvalidArguments extends Error {}

type ToolName = keyof typeof mcpToolSchemas;
type RpcId = string | number;

function tool<S extends z.ZodTypeAny>(
  schema: S,
  scope: McpScope,
  description: string,
  inputSchema: Record<string, unknown>,
  run: (env: WorkerEnv, auth: AuthContext, args: z.output<S>) => Promise<unknown>,
) {
  return {
    scope,
    description,
    inputSchema,
    async call(env: WorkerEnv, auth: AuthContext, input: unknown) {
      const args = schema.safeParse(input);
      if (!args.success) throw new InvalidArguments();
      return run(env, auth, args.data);
    },
  };
}

const schemas = mcpToolSchemas;
const tools = {
  search_memory: tool(
    schemas.search_memory,
    'memory:read',
    'Search active personal memories using hybrid retrieval (vector + CJK FTS5 + recency + importance + graph) within a strict token budget.',
    {
      type: 'object',
      properties: {
        query: { type: 'string' },
        category: { type: 'string' },
        sessionId: { type: 'string' },
        topK: { type: 'integer', minimum: 1, maximum: 100, default: 8 },
        maxMemoryTokens: { type: 'integer', minimum: 200, maximum: 4000, default: 1200 },
        minRelevanceThreshold: { type: 'number', minimum: 0, maximum: 1, default: 0.18 },
      },
      required: ['query'],
      additionalProperties: false,
    },
    (env, auth, args) => retrieveMemories(env.DB, env, auth.userId, args),
  ),
  create_memory: tool(
    schemas.create_memory,
    'memory:write',
    'Record a user statement with optional episode evidence spans.',
    {
      type: 'object',
      properties: {
        content: { type: 'string' },
        category: {
          type: 'string',
          enum: [
            'preference',
            'personality_pattern',
            'skill_knowledge',
            'long_term_goal',
            'relationship',
            'life_experience',
            'project',
            'explicit_fact',
          ],
        },
        sensitivity: { type: 'string', enum: ['normal', 'sensitive'] },
        importance: { type: 'number', minimum: 0, maximum: 1 },
        canonicalKey: { type: ['string', 'null'] },
        singleValued: { type: 'boolean' },
      },
      required: ['content', 'category'],
      additionalProperties: false,
    },
    (env, auth, args) => createMemory(env.DB, env, auth, { ...args, epistemicType: 'user_statement' }),
  ),
  update_memory: tool(
    schemas.update_memory,
    'memory:write',
    'Update an existing memory at the expected version while preserving version history.',
    {
      type: 'object',
      properties: {
        memoryId: { type: 'string' },
        expectedVersion: { type: 'integer', minimum: 1 },
        content: { type: 'string' },
        category: { type: 'string' },
        importance: { type: 'number', minimum: 0, maximum: 1 },
        sensitivity: { type: 'string', enum: ['normal', 'sensitive'] },
        canonicalKey: { type: ['string', 'null'] },
        singleValued: { type: 'boolean' },
      },
      required: ['memoryId', 'expectedVersion'],
      minProperties: 3,
      additionalProperties: false,
    },
    (env, auth, args) => {
      const { memoryId, ...patch } = args;
      return updateMemory(env.DB, env, auth, memoryId, patch);
    },
  ),
  delete_memory: tool(
    schemas.delete_memory,
    'memory:delete',
    'Atomically cascade-delete a memory across D1, FTS5, vectors, graph links, and outbox.',
    {
      type: 'object',
      properties: {
        memoryId: { type: 'string' },
        expectedVersion: { type: 'integer', minimum: 1 },
        suppressReextraction: { type: 'boolean', default: true },
      },
      required: ['memoryId', 'expectedVersion'],
      additionalProperties: false,
    },
    (env, auth, args) =>
      deleteMemory(env.DB, env, auth, args.memoryId, args.expectedVersion, args.suppressReextraction),
  ),
  get_user_profile: tool(
    schemas.get_user_profile,
    'profile:read',
    'Read the structured personal profile grouped across all 8 semantic categories.',
    {
      type: 'object',
      properties: {
        includeInferred: { type: 'boolean', default: false },
        offset: { type: 'integer', minimum: 0, default: 0, description: 'Use nextOffset to read the next 200 visible items.' },
      },
      additionalProperties: false,
    },
    (env, auth, args) => getUserProfile(env.DB, auth.userId, args.includeInferred, args.offset),
  ),
  get_recent_context: tool(
    schemas.get_recent_context,
    'context:read',
    'Read recent raw episodic conversation turns, optionally filtered to one session.',
    {
      type: 'object',
      properties: {
        limit: { type: 'integer', minimum: 1, maximum: 50, default: 10 },
        sessionId: { type: 'string' },
      },
      additionalProperties: false,
    },
    (env, auth, args) => listEpisodes(env.DB, auth.userId, { sessionId: args.sessionId, limit: args.limit }),
  ),
  get_memory_sources: tool(
    schemas.get_memory_sources,
    'memory:read',
    'Retrieve a memory alongside its full version history and linked raw episode evidence.',
    {
      type: 'object',
      properties: { memoryId: { type: 'string' } },
      required: ['memoryId'],
      additionalProperties: false,
    },
    (env, auth, args) =>
      getMemoryDetail(env.DB, auth.userId, args.memoryId, {
        includeEpisodeContent: auth.scopes.has('context:read'),
      }),
  ),
  consolidate_memory: tool(
    schemas.consolidate_memory,
    'memory:consolidate',
    'Run or dry-run periodic sleep-like memory consolidation without modifying raw episodes.',
    {
      type: 'object',
      properties: {
        dryRun: { type: 'boolean', default: false },
        maxSessions: { type: 'integer', minimum: 1, maximum: 100, default: 20 },
      },
      additionalProperties: false,
    },
    (env, auth, args) => runConsolidation(env.DB, env, auth, args),
  ),
} satisfies Record<ToolName, unknown>;

const catalog = Object.entries(tools).map(([name, { description, inputSchema }]) => ({
  name,
  description,
  inputSchema,
}));

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isToolName(value: unknown): value is ToolName {
  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(tools, value);
}

function rpcError(id: RpcId | null, code: number, message: string, status = 200) {
  return Response.json({ jsonrpc: '2.0', id, error: { code, message } }, { status });
}

export function createMcpRouter(): Hono<AppEnv> {
  const router = new Hono<AppEnv>();
  router.get('/', (c) => c.body(null, 405, { Allow: 'POST' }));
  router.post('/', async (c) => {
    const mediaType = c.req.header('Content-Type')?.split(';', 1)[0]?.trim().toLowerCase();
    if (mediaType !== 'application/json') return rpcError(null, -32600, 'Expected application/json', 415);

    let request: unknown;
    try {
      request = await c.req.json();
    } catch {
      return rpcError(null, -32700, 'Parse error', 400);
    }

    if (!isObject(request) || request.jsonrpc !== '2.0' || typeof request.method !== 'string') {
      return rpcError(null, -32600, 'Invalid Request', 400);
    }

    const { id, method, params } = request;
    if (id !== undefined && typeof id !== 'string' && !(typeof id === 'number' && Number.isInteger(id))) {
      return rpcError(null, -32600, 'Invalid request id', 400);
    }
    if (params !== undefined && !isObject(params)) {
      return rpcError(id ?? null, -32600, 'Invalid request params', 400);
    }
    if (id === undefined || method === 'notifications/initialized') {
      return c.body(null, 202);
    }

    const reply = (result: unknown) => Response.json({ jsonrpc: '2.0', id, result });

    switch (method) {
      case 'initialize':
        return reply({
          protocolVersion: '2025-03-26',
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: 'personal-memory-engine', version: '0.1.1' },
        });
      case 'ping':
        return reply({});
      case 'tools/list':
        return reply({ tools: catalog });
      case 'tools/call':
        break;
      default:
        return rpcError(id, -32601, 'Method not found');
    }

    const name = params?.name;
    if (!isToolName(name)) return rpcError(id, -32602, 'Unknown or missing tool name');

    const auth = c.get('auth');
    if (!auth) return rpcError(id, -32001, 'unauthorized', 401);

    const selected = tools[name];
    const audit = (action: 'mcp.tool_called' | 'mcp.scope_denied', status: string) =>
      writeAuditLog(c.env.DB, {
        userId: auth.userId,
        actorId: auth.actorId,
        actorType: auth.actorType,
        action,
        severity: status === 'ok' ? 'info' : 'warning',
        resourceType: 'mcp_tool',
        resourceId: null,
        detail: { tool: name, status },
      });

    try {
      if (!auth.scopes.has(selected.scope)) {
        await audit('mcp.scope_denied', 'insufficient_scope');
        return rpcError(id, -32003, 'insufficient_scope', 403);
      }

      let text: string;
      let status = 'ok';
      try {
        const input = params?.arguments;
        text = JSON.stringify(await selected.call(c.env, auth, input === undefined ? {} : input));
      } catch (error) {
        if (error instanceof InvalidArguments) {
          await audit('mcp.tool_called', 'invalid_arguments');
          return rpcError(id, -32602, 'Invalid tool arguments');
        }
        if (error instanceof VersionConflictError) status = 'version_conflict';
        else if (error instanceof MemoryPoisoningError) status = 'memory_poisoning_blocked';
        else status = 'tool_failed';
        text = JSON.stringify({ error: status });
      }

      await audit('mcp.tool_called', status);
      return reply({ content: [{ type: 'text', text }], isError: status !== 'ok' });
    } catch {
      return rpcError(id, -32603, 'Internal error', 500);
    }
  });
  return router;
}
