/**
 * Typed REST API client for Personal Memory Engine (PME).
 * Supports cookie-based session authentication with automatic X-PME-CSRF header
 * injection, plus Bearer token support when running cross-origin or in tests.
 */

import type {
  ApiToken,
  AuditLogRecord,
  BackupArchive,
  BackupArchiveV2,
  ConsolidationRunRecord,
  ConversationSession,
  Episode,
  GraphEntity,
  GraphEntityType,
  GraphResponse,
  McpScope,
  MemoryCategory,
  MemoryEvidenceRecord,
  MemoryRecord,
  MemoryVersionRecord,
  ModelRoutingConfig,
  ProviderCredentialMeta,
  ProviderId,
  RetrievalTrace,
  ReviewGraphEdgeRequest,
  ReviewGraphEdgeResponse,
  UsageLedgerRecord,
  User,
} from '@pme/shared';

export type GraphOverviewState = 'active' | 'with_history' | 'pending_confirmation' | 'all';

export class ApiError extends Error {
  constructor(
    public readonly status: number,
    message: string,
    public readonly details?: unknown,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

export interface AuthSessionState {
  user: User;
  csrfToken: string;
  sessionToken?: string;
}

export interface ChatTurnResult {
  conversationId: string;
  userEpisode: Episode;
  assistantEpisode: Episode;
  reply: string;
  provider: ProviderId;
  modelId: string;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
  modelLatencyMs: number;
  retrieval: {
    memories: MemoryRecord[];
    trace: RetrievalTrace;
    fencedPromptPreview: string;
  };
  extraction: {
    mode?: 'rules' | 'model' | 'fallback' | 'skipped';
    created: MemoryRecord[];
    updated: MemoryRecord[];
    blockedPoisoning: Array<{ rawContent: string; reasons: string[] }>;
  };
}

export interface ProfileSection {
  category: MemoryCategory;
  items: MemoryRecord[];
}

export interface UserProfileResponse {
  user: Pick<User, 'id' | 'email' | 'dailyUsdLimit'>;
  totalActive: number;
  pendingConfirmationCount: number;
  totalVisible: number;
  nextOffset: number | null;
  sections: (ProfileSection & { total: number })[];
}

export interface UsageSummaryResponse {
  todayUsd: number;
  dailyUsdLimit: number;
  totalInputTokens: number;
  totalOutputTokens: number;
  byProvider: Array<{
    provider: ProviderId;
    calls: number;
    inputTokens: number;
    outputTokens: number;
    costUsd: number;
  }>;
  recent: UsageLedgerRecord[];
}

class PmeApiClient {
  private csrfToken = '';
  private bearerToken = '';

  setSession(csrfToken: string, bearerToken = ''): void {
    this.csrfToken = csrfToken;
    this.bearerToken = bearerToken;
  }

  clearSession(): void {
    this.csrfToken = '';
    this.bearerToken = '';
  }

  private async request<T>(path: string, init: RequestInit = {}): Promise<T> {
    const headers = new Headers(init.headers);
    if (!headers.has('Content-Type') && init.body) {
      headers.set('Content-Type', 'application/json');
    }
    if (this.csrfToken) {
      headers.set('X-PME-CSRF', this.csrfToken);
    }
    if (this.bearerToken) {
      headers.set('Authorization', `Bearer ${this.bearerToken}`);
    }

    const res = await fetch(path, {
      ...init,
      headers,
      credentials: 'include',
    });

    const text = await res.text();
    let json: unknown = null;
    if (text) {
      try {
        json = JSON.parse(text);
      } catch {
        json = { error: text };
      }
    }

    if (!res.ok) {
      const msg =
        typeof json === 'object' && json !== null && 'error' in json
          ? String((json as { error: unknown }).error)
          : `HTTP ${res.status}`;
      throw new ApiError(res.status, msg, json);
    }

    return json as T;
  }

  // Health & Auth
  health() {
    return this.request<{ ok: boolean; version: string; timestamp: number }>('/api/v1/health');
  }

  register(payload: { email: string; password: string; bootstrapSecret?: string }) {
    return this.request<AuthSessionState>('/api/v1/auth/register', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  }

  login(payload: { email: string; password: string }) {
    return this.request<AuthSessionState>('/api/v1/auth/login', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  }

  me() {
    return this.request<AuthSessionState>('/api/v1/auth/me');
  }

  logout() {
    return this.request<{ ok: boolean }>('/api/v1/auth/logout', { method: 'POST' });
  }

  // Conversations & Chat
  listConversations() {
    return this.request<{ conversations: ConversationSession[] }>('/api/v1/conversations');
  }

  createConversation(title: string) {
    return this.request<{ conversation: ConversationSession }>('/api/v1/conversations', {
      method: 'POST',
      body: JSON.stringify({ title }),
    });
  }

  deleteConversation(id: string) {
    return this.request<{ ok: boolean; id: string }>(`/api/v1/conversations/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
  }

  listEpisodes(params?: { sessionId?: string; provider?: string; source?: string; limit?: number }) {
    const qs = new URLSearchParams();
    if (params?.sessionId) qs.set('sessionId', params.sessionId);
    if (params?.provider) qs.set('provider', params.provider);
    if (params?.source) qs.set('source', params.source);
    if (params?.limit) qs.set('limit', String(params.limit));
    const suffix = qs.toString() ? `?${qs.toString()}` : '';
    return this.request<{ episodes: Episode[] }>(`/api/v1/episodes${suffix}`);
  }

  sendChat(payload: {
    sessionId: string;
    content: string;
    providerOverride?: ProviderId;
    modelOverride?: string;
    maxMemoryTokens?: number;
  }) {
    return this.request<ChatTurnResult>('/api/v1/chat', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  }

  // Memories
  listMemories(params?: {
    status?: string;
    category?: string;
    epistemicType?: string;
    reviewStatus?: string;
    q?: string;
  }) {
    const qs = new URLSearchParams();
    if (params?.status) qs.set('status', params.status);
    if (params?.category) qs.set('category', params.category);
    if (params?.epistemicType) qs.set('epistemicType', params.epistemicType);
    if (params?.reviewStatus) qs.set('reviewStatus', params.reviewStatus);
    if (params?.q) qs.set('q', params.q);
    const suffix = qs.toString() ? `?${qs.toString()}` : '';
    return this.request<{ memories: MemoryRecord[] }>(`/api/v1/memories${suffix}`);
  }

  createMemory(payload: {
    content: string;
    category: MemoryCategory;
    canonicalKey?: string | null;
    singleValued?: boolean;
    importance?: number;
    sensitivity?: 'normal' | 'sensitive';
  }) {
    return this.request<{ memory: MemoryRecord }>('/api/v1/memories', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  }

  updateMemory(
    memoryId: string,
    payload: {
      expectedVersion: number;
      content?: string;
      category?: MemoryCategory;
      importance?: number;
      sensitivity?: 'normal' | 'sensitive';
      canonicalKey?: string | null;
      singleValued?: boolean;
    },
  ) {
    return this.request<{ memory: MemoryRecord }>(`/api/v1/memories/${encodeURIComponent(memoryId)}`, {
      method: 'PATCH',
      body: JSON.stringify(payload),
    });
  }

  confirmMemory(memoryId: string, expectedVersion: number, action: 'confirm' | 'reject' = 'confirm') {
    return this.request<{ memory: MemoryRecord }>(
      `/api/v1/memories/${encodeURIComponent(memoryId)}/${action}`,
      {
        method: 'POST',
        body: JSON.stringify({ expectedVersion }),
      },
    );
  }

  deleteMemory(memoryId: string, expectedVersion: number, suppressReextraction = true) {
    return this.request<{ ok: boolean }>(`/api/v1/memories/${encodeURIComponent(memoryId)}`, {
      method: 'DELETE',
      body: JSON.stringify({ expectedVersion, suppressReextraction }),
    });
  }

  getMemoryDetail(memoryId: string) {
    return this.request<{
      memory: MemoryRecord;
      versions: MemoryVersionRecord[];
      evidence: Array<MemoryEvidenceRecord & { episode?: Episode }>;
    }>(`/api/v1/memories/${encodeURIComponent(memoryId)}`);
  }

  retrieveMemories(payload: {
    query: string;
    category?: MemoryCategory;
    sessionId?: string;
    topK?: number;
    maxMemoryTokens?: number;
    minRelevanceThreshold?: number;
  }) {
    return this.request<{
      memories: MemoryRecord[];
      trace: RetrievalTrace;
      fencedPromptPreview: string;
    }>('/api/v1/memories/retrieve', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  }

  // Profile & Graph
  getProfile(includeInferred = false, offset = 0) {
    return this.request<UserProfileResponse>(
      `/api/v1/profile?includeInferred=${includeInferred ? 'true' : 'false'}&offset=${offset}`,
    );
  }

  getGraph(params?: {
    query?: string;
    entityType?: string;
    state?: GraphOverviewState;
    edgeId?: string;
    eventLimit?: number;
    cursor?: string;
  }) {
    const qs = new URLSearchParams();
    if (params?.edgeId) {
      qs.set('edgeId', params.edgeId);
      if (params.eventLimit !== undefined) qs.set('eventLimit', String(params.eventLimit));
      if (params.cursor) qs.set('cursor', params.cursor);
    } else {
      if (params?.query) qs.set('q', params.query);
      if (params?.entityType) qs.set('entityType', params.entityType);
      if (params?.state) qs.set('state', params.state);
    }
    const suffix = qs.toString() ? `?${qs.toString()}` : '';
    return this.request<GraphResponse>(`/api/v1/graph${suffix}`);
  }

  reviewGraphEdge(edgeId: string, payload: ReviewGraphEdgeRequest) {
    return this.request<ReviewGraphEdgeResponse>(
      `/api/v1/graph/edges/${encodeURIComponent(edgeId)}/review`,
      {
        method: 'POST',
        body: JSON.stringify(payload),
      },
    );
  }

  updateGraphEntity(id: string, payload: Pick<GraphEntity, 'canonicalName' | 'aliases' | 'summary' | 'entityType'>) {
    return this.request<{ ok: boolean }>(`/api/v1/graph/entities/${encodeURIComponent(id)}`, {
      method: 'PATCH', body: JSON.stringify(payload),
    });
  }

  deleteGraphEntity(id: string) {
    return this.request<{ ok: boolean }>(`/api/v1/graph/entities/${encodeURIComponent(id)}`, { method: 'DELETE' });
  }

  createGraphEntity(payload: {
    entityType: GraphEntityType;
    canonicalName: string;
    summary?: string;
    aliases?: string[];
  }) {
    return this.request<{ entity: GraphEntity }>('/api/v1/graph/entities', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  }

  createGraphEdge(payload: {
    srcEntityId: string;
    dstEntityId: string;
    relationType: string;
    weight?: number;
    confidence?: number;
  }) {
    return this.request<{ ok: boolean }>('/api/v1/graph/edges', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  }

  // Consolidation
  listConsolidationRuns() {
    return this.request<{ runs: ConsolidationRunRecord[] }>('/api/v1/consolidate');
  }

  triggerConsolidation(dryRun = false) {
    return this.request<{ run: ConsolidationRunRecord; details: Record<string, unknown> }>(
      '/api/v1/consolidate',
      {
        method: 'POST',
        body: JSON.stringify({ dryRun, maxSessions: 20 }),
      },
    );
  }

  // Model Gateway & Spend
  getModelConfig() {
    return this.request<{ config: ModelRoutingConfig; keys: ProviderCredentialMeta[] }>(
      '/api/v1/models/config',
    );
  }

  updateModelConfig(payload: Partial<ModelRoutingConfig> & { dailyUsdLimit?: number }) {
    return this.request<{ config: ModelRoutingConfig; dailyUsdLimit: number }>('/api/v1/models/config', {
      method: 'PUT',
      body: JSON.stringify(payload),
    });
  }

  saveProviderKey(provider: 'openai' | 'gemini' | 'anthropic' | 'deepseek', apiKey: string) {
    return this.request<{ credential: ProviderCredentialMeta }>('/api/v1/models/keys', {
      method: 'POST',
      body: JSON.stringify({ provider, apiKey }),
    });
  }

  deleteProviderKey(provider: 'openai' | 'gemini' | 'anthropic' | 'deepseek') {
    return this.request<{ ok: boolean }>(`/api/v1/models/keys/${provider}`, { method: 'DELETE' });
  }

  getUsage() {
    return this.request<UsageSummaryResponse>('/api/v1/usage');
  }

  // MCP Tokens, Audit & Portability
  listMcpTokens() {
    return this.request<{ tokens: ApiToken[] }>('/api/v1/mcp-tokens');
  }

  createMcpToken(payload: { name: string; scopes: McpScope[]; expiresInDays: number }) {
    const expiresAt = Date.now() + payload.expiresInDays * 24 * 60 * 60 * 1000;
    return this.request<{ token: ApiToken; plaintextToken: string }>('/api/v1/mcp-tokens', {
      method: 'POST',
      body: JSON.stringify({ name: payload.name, scopes: payload.scopes, expiresAt }),
    });
  }

  revokeMcpToken(tokenId: string) {
    return this.request<{ ok: boolean }>(`/api/v1/mcp-tokens/${encodeURIComponent(tokenId)}`, {
      method: 'DELETE',
    });
  }

  listAuditLogs(limit = 80) {
    return this.request<{ logs: AuditLogRecord[] }>(`/api/v1/audit?limit=${limit}`);
  }

  exportBackup() {
    return this.request<BackupArchiveV2>('/api/v1/data/export');
  }

  restoreBackup(archive: BackupArchive) {
    return this.request<{
      ok: boolean;
      restoredGeneration: number;
      counts: Record<string, number>;
      suppressedByTombstones: number;
    }>(
      '/api/v1/data/restore',
      {
        method: 'POST',
        body: JSON.stringify(archive),
      },
    );
  }

  importHistoricalText(payload: { title: string; content: string; extractMemories?: boolean; idempotencyKey?: string }) {
    return this.request<{
      sessionId: string;
      episodeId: string;
      replayed: boolean;
      extractedCount: number;
      blockedPoisoningCount: number;
    }>('/api/v1/data/import-episodes', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  }
}

export const api = new PmeApiClient();
