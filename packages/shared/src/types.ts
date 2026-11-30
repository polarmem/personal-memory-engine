import type { z } from 'zod';
import type * as s from './schemas.js';

export type User = z.infer<typeof s.userSchema>;
export type AuthSession = z.infer<typeof s.authSessionSchema>;
export type ApiToken = z.infer<typeof s.apiTokenSchema>;
export type McpScope = z.infer<typeof s.scopeSchema>;
export type ConversationSession = z.infer<typeof s.conversationSchema>;
export type Episode = z.infer<typeof s.episodeSchema>;
export type EpisodeSummary = z.infer<typeof s.episodeSummarySchema>;
export type MemoryCategory = z.infer<typeof s.categorySchema>;
export type EpistemicType = z.infer<typeof s.epistemicSchema>;
export type ReviewStatus = z.infer<typeof s.reviewSchema>;
export type MemoryStatus = z.infer<typeof s.statusSchema>;
export type SensitivityLevel = z.infer<typeof s.sensitivitySchema>;
export type MemoryRecord = z.infer<typeof s.memorySchema>;
export type MemoryVersionRecord = z.infer<typeof s.versionSchema>;
export type MemoryEvidenceRecord = z.infer<typeof s.evidenceSchema>;
export type GraphEntityType = z.infer<typeof s.entityTypeSchema>;
export type GraphEntity = z.infer<typeof s.entitySchema>;
export type LegacyGraphEdge = z.infer<typeof s.legacyEdgeSchema>;
export type GraphEdgeRecord = z.infer<typeof s.edgeRecordSchema>;
export type EdgeLifecycleState = 'active' | 'ended' | 'pending_confirmation' | 'outdated' | 'rejected';
export type GraphEdge = GraphEdgeRecord & { lifecycleState: EdgeLifecycleState };
export interface GraphEdgeEvent {
  id: string; edgeId: string; eventType: 'assert' | 'end'; evidenceId: string; episodeId: string;
  memoryId: string; memoryVersion: number; quote: string; charStart: number; charEnd: number; createdAt: number;
}
export interface GraphResponse extends GraphSubgraph {
  memoryTitles: Record<string, string>; truncated: boolean;
  timeline: { edgeId: string; events: GraphEdgeEvent[]; nextCursor: string | null } | null;
}
export type ReviewGraphEdgeRequest = z.infer<typeof s.reviewGraphEdgeSchema>;
export type ReviewGraphEdgeResponse = { edge: Pick<GraphEdge,'id'|'version'|'status'|'reviewStatus'|'lifecycleState'> };
export type MemoryEntityLink = z.infer<typeof s.linkSchema>;
export interface GraphSubgraph { entities: GraphEntity[]; edges: GraphEdge[]; links: MemoryEntityLink[] }

export type RetrievalRequest = z.input<typeof s.retrieveSchema>;
export interface RetrievalScoreBreakdown {
  vector: number; bm25: number; recency: number; importance: number;
  confidence: number; context: number; graph: number; total: number;
}
export type QueryIntent = 'entity_current' | 'entity_history' | 'general' | 'preference';
export type NoMatchReason = 'no_entity_match' | 'ambiguous_entity' | 'no_visible_evidence' | 'no_candidates' | 'below_threshold' | 'budget_exhausted';
export type SourceChannel = 'entity_edge' | 'graph' | 'vector' | 'bm25';
export type RetrievalExcludedReason = 'below_threshold' | 'over_budget' | 'quarantined' | 'duplicate' | 'top_k' | 'superseded_by_end_event' | 'ambiguous_entity';
export interface MatchedEntity { entityId: string; canonicalName: string; entityType: GraphEntityType; matchedAlias: string; ambiguous: boolean }
export interface RetrievalEdgeContext {
  edgeId: string; srcEntityId: string; srcName: string; dstEntityId: string; dstName: string; relationType: string;
  status: GraphEdge['status']; reviewStatus: ReviewStatus; lifecycleState: EdgeLifecycleState; validFrom: number | null; validUntil: number | null;
  eventId: string | null; eventType: 'assert' | 'end' | null; evidenceId: string | null; quote: string | null;
}
export interface RetrievalCandidateTrace {
  memoryId: string; version: number; scores: RetrievalScoreBreakdown; estimatedTokens: number;
  excludedReason: RetrievalExcludedReason | null;
  sourceChannels?: SourceChannel[]; edgeContexts?: RetrievalEdgeContext[];
}
export interface RetrievalTrace {
  matchedEntities?: MatchedEntity[]; queryIntent?: QueryIntent; noMatchReason?: NoMatchReason | null;
  candidates: RetrievalCandidateTrace[]; tokensUsed: number; localLatencyMs: number;
  embeddingLatencyMs: number; vectorBackend: 'vectorize' | 'd1' | 'none'; degradationReason: string | null;
}
export interface RetrievalResult { memories: MemoryRecord[]; trace: RetrievalTrace }
export type ConsolidationRunRecord = z.infer<typeof s.runSchema>;
export type ConsolidationOptions = z.input<typeof s.consolidationOptionsSchema>;
export type ProviderId = z.infer<typeof s.providerSchema>;
export type ModelRoutingConfig = z.infer<typeof s.routingSchema>;
export type ProviderCredentialMeta = z.infer<typeof s.credentialMetaSchema>;
export type UsageLedgerRecord = z.infer<typeof s.usageSchema>;
export interface ChatMessage { role: 'system' | 'user' | 'assistant'; content: string }
/** Internal gateway request. Browser chat accepts a single user turn. */
export interface ChatRequest { route: ModelRoutingConfig['chat']; messages: ChatMessage[] }
export interface ChatResponse { message: ChatMessage; provider: ProviderId; modelId: string; inputTokens: number; outputTokens: number }
export type AuditLogRecord = z.infer<typeof s.auditSchema>;
export type BackupArchiveV1 = z.infer<typeof s.backupArchiveV1Schema>;
export type BackupArchiveV2 = z.infer<typeof s.backupArchiveV2Schema>;
export type BackupArchive = BackupArchiveV1 | BackupArchiveV2;
export type McpToolName = keyof typeof s.mcpToolSchemas;
export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };
export type JsonRpcId = string | number;
export interface JsonRpcRequest { jsonrpc: '2.0'; id?: JsonRpcId; method: string; params?: JsonValue[] | Record<string, JsonValue> }
export type JsonRpcResponse =
  | { jsonrpc: '2.0'; id: JsonRpcId; result: JsonValue; error?: never }
  | { jsonrpc: '2.0'; id: JsonRpcId | null; error: { code: number; message: string; data?: JsonValue }; result?: never };
