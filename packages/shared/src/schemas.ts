import { z } from 'zod';

const id = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
const text = z.string().trim().min(1).max(8192);
const label = z.string().trim().min(1).max(256);
const count = z.number().int().safe().nonnegative();
const positive = count.min(1);
const time = count;
const score = z.number().min(0).max(1);
const usd = z.number().finite().nonnegative();
const hash = z.string().regex(/^[0-9a-f]{64}$/);
const props = z.record(label, z.union([z.string().max(4096), z.number().finite(), z.boolean(), z.null()]));
const owner = { id, userId: id };
const dates = { createdAt: time, updatedAt: time };
const named = { ...owner, name: label };
const email = z.string().email().max(254);
export const providerSchema = z.enum(['openai','gemini','anthropic','deepseek','ollama','workers_ai','mock']);
const commercial = z.enum(['openai','gemini','anthropic','deepseek']);
export const scopeSchema = z.enum(['memory:read','memory:write','memory:delete','memory:consolidate','profile:read','context:read']);
const scopes = z.array(scopeSchema).nonempty().max(6).refine(v => new Set(v).size === v.length);
export const registerSchema = z.object({ email, password: z.string().min(12).max(256), bootstrapSecret: z.string().min(1).max(512).optional() }).strict();
export const loginSchema = z.object({ email, password: z.string().min(1).max(256) }).strict();
export const userSchema = z.object({ id, email, dailyUsdLimit: usd, restoreGeneration: count, createdAt: time }).strict();
export const authSessionSchema = z.object({ ...owner, createdAt: time, expiresAt: time, revokedAt: time.nullable() }).strict();
export const apiTokenSchema = authSessionSchema.extend({ name: label, scopes });
export const createMcpTokenSchema = z.object({ name: label, scopes, expiresAt: time }).strict();
export const createConversationSchema = z.object({ title: label }).strict();
export const conversationSchema = createConversationSchema.extend({ ...owner, ...dates, closedAt: time.nullable() });
export const createChatSchema = z.object({ sessionId: id, content: text }).strict();
export const episodeSchema = z.object({ ...owner, sessionId: id, role: z.enum(['user','assistant','system_import']), content: z.string().max(131072), contentSha256: hash, modality: z.enum(['text','image','audio','document']), artifactRef: label.nullable(), source: z.enum(['web','mcp','api','import']), provider: providerSchema.nullable(), modelId: label.nullable(), eventType: z.enum(['message','milestone','import']), importanceHint: score, metadata: props, createdAt: time }).strict();
export const episodeSummarySchema = z.object({ ...owner, sessionId: id, content: text, stale: z.boolean(), ...dates }).strict();
export const categorySchema = z.enum(['preference','personality_pattern','skill_knowledge','long_term_goal','relationship','life_experience','project','explicit_fact']);
export const epistemicSchema = z.enum(['objective_fact','user_statement','model_inference']);
export const reviewSchema = z.enum(['unreviewed','pending_confirmation','confirmed','rejected']);
export const statusSchema = z.enum(['active','superseded','outdated','deleted']);
export const sensitivitySchema = z.enum(['normal','sensitive']);
const editable = z.object({ content: text, category: categorySchema, sensitivity: sensitivitySchema, importance: score, canonicalKey: label.nullable(), singleValued: z.boolean(), validFrom: time.nullable(), validUntil: time.nullable() }).strict();
function ordered(v: { validFrom?: number | null; validUntil?: number | null }) {
  return v.validFrom == null || v.validUntil == null || v.validFrom <= v.validUntil;
}
const span = z.object({ episodeId: id, quote: z.string().min(1).max(8192), charStart: count, charEnd: positive }).strict();
export const evidenceSchema = span.extend({ userId: id, memoryId: id, memoryVersion: positive }).refine(v => v.charEnd > v.charStart);
export const createMemorySchema = editable.partial().required({ content: true, category: true }).extend({ evidence: z.array(span.refine(v => v.charEnd > v.charStart)).max(64).optional() }).refine(ordered);
const updateMemoryBase = editable.partial().extend({ expectedVersion: positive });
export const updateMemorySchema = updateMemoryBase.refine(v => Object.keys(v).length > 1).refine(ordered);
export const confirmMemorySchema = z.object({ expectedVersion: positive }).strict();
export const deleteMemorySchema = confirmMemorySchema.extend({ suppressReextraction: z.boolean().default(true) });
export const memorySchema = editable.extend({ ...owner, ...dates, content: z.string().max(8192), epistemicType: epistemicSchema, reviewStatus: reviewSchema, status: statusSchema, version: positive, generationId: count, conflictWithId: id.nullable(), supersedesId: id.nullable(), confidence: score, accessCount: count, lastAccessedAt: time.nullable() }).refine(ordered).refine(v => v.status === 'deleted' ? v.content === '' : v.content.trim().length > 0).refine(v => v.epistemicType !== 'model_inference' || ((v.version !== 1 || v.confidence <= 0.65) && (v.sensitivity !== 'sensitive' || v.reviewStatus !== 'unreviewed')));
export const versionSchema = z.object({ userId: id, memoryId: id, version: positive, snapshot: memorySchema, createdAt: time }).strict().refine(v => v.snapshot.userId === v.userId && v.snapshot.id === v.memoryId && v.snapshot.version === v.version);
export const entityTypeSchema = z.enum(['person','event','project','time','knowledge','goal','organization','place']);
export const entitySchema = z.object({ ...owner, ...dates, entityType: entityTypeSchema, canonicalName: label, aliases: z.array(label).max(128), summary: z.string().max(8192) }).strict();
export const legacyEdgeSchema = z.object({ ...owner, ...dates, srcEntityId: id, dstEntityId: id, relationType: label, weight: score, confidence: score, evidenceMemoryId: id.nullable(), status: z.enum(['active','outdated']) }).strict();
const recordedEdge = legacyEdgeSchema.extend({ reviewStatus: reviewSchema, validFrom: time.nullable(), validUntil: time.nullable(), version: positive });
export const edgeRecordSchema = recordedEdge.refine(ordered);
export const edgeSchema = recordedEdge.extend({ lifecycleState: z.enum(['active','ended','pending_confirmation','outdated','rejected']) }).refine(ordered);
export const reviewGraphEdgeSchema = z.object({ decision: z.enum(['confirm','reject']), expectedVersion: positive }).strict();
export const linkSchema = z.object({ userId: id, memoryId: id, entityId: id, role: label }).strict();
export const searchSchema = z.object({ query: text, category: categorySchema.optional(), topK: positive.max(100).default(8) }).strict();
export const retrieveSchema = searchSchema.extend({ sessionId: id.optional(), maxMemoryTokens: positive.min(200).max(4000).default(1200), minRelevanceThreshold: score.default(0.25) });
export const consolidationOptionsSchema = z.object({ dryRun: z.boolean().default(false), maxSessions: positive.max(100).default(20) }).strict();
export const runSchema = z.object({ ...owner, startedAt: time, finishedAt: time.nullable(), status: z.enum(['running','completed','failed']), counts: z.record(label,count), durationMs: count.nullable() }).strict();
const route = z.object({ provider: providerSchema, model: label, params: z.object({ temperature: z.number().min(0).max(2).optional(), maxTokens: positive.optional(), dimensions: positive.optional(), systemPrompt: z.string().max(4096).optional() }).strict() }).strict();
export const routingSchema = z.object({ chat: route, extraction: route, embedding: route }).strict();
export const updateModelConfigSchema = routingSchema.partial().refine(v => Object.keys(v).length > 0);
export const saveProviderKeySchema = z.object({ provider: commercial, apiKey: z.string().trim().min(4).max(8192) }).strict();
export const credentialMetaSchema = z.object({ ...owner, provider: commercial, maskedSuffix: z.string().length(4), endpointUrl: z.string().url(), updatedAt: time }).strict();
export const usageSchema = z.object({ ...owner, provider: providerSchema, modelId: label, inputTokens: count, outputTokens: count, costUsd: usd, createdAt: time }).strict();
export const auditSchema = z.object({ id, userId: id.nullable(), actorType: z.enum(['user','mcp_token','cron','system']), actorId: id.nullable(), action: label, severity: z.enum(['info','warning','error']), resourceType: label, resourceId: id.nullable(), detail: props, createdAt: time }).strict();
const rows = <T extends z.ZodTypeAny>(schema: T) => z.array(schema).max(100000);
export const backupArchiveV1Schema = z.object({
  format: z.literal('pme_backup_v1'), exportedAt: time, user: userSchema, modelConfig: routingSchema.nullable(),
  conversations: rows(conversationSchema), episodes: rows(episodeSchema), summaries: rows(episodeSummarySchema),
  summaryEpisodes: rows(z.object({ userId: id, summaryId: id, episodeId: id }).strict()),
  memories: rows(memorySchema), versions: rows(versionSchema), evidence: rows(evidenceSchema),
  entities: rows(entitySchema), edges: rows(legacyEdgeSchema), links: rows(linkSchema),
  tombstones: rows(z.object({ userId: id, memoryId: id, canonicalKey: label.nullable(), contentSha256: hash, suppressReextraction: z.boolean(), deletedAt: time }).strict()),
  consolidationRuns: rows(runSchema), auditLogs: rows(auditSchema), usage: rows(usageSchema)
}).strict();

export const edgeEventRecordSchema = z.object({ ...owner, edgeId: id, eventType: z.enum(['assert','end']), evidenceId: id, createdAt: time }).strict();
export const backupArchiveV2Schema = backupArchiveV1Schema.extend({ format: z.literal('pme_backup_v2'), evidence: rows(span.extend({ ...owner, memoryId: id, memoryVersion: positive, createdAt: time }).refine(v => v.charEnd > v.charStart)), edges: rows(edgeRecordSchema), edgeEvents: rows(edgeEventRecordSchema) });
export const backupArchiveSchema = z.discriminatedUnion('format',[backupArchiveV1Schema,backupArchiveV2Schema]);

export const mcpToolSchemas = {
  search_memory: retrieveSchema,
  create_memory: createMemorySchema,
  update_memory: updateMemoryBase.extend({ memoryId: id }).refine(v => Object.keys(v).length > 2).refine(ordered),
  delete_memory: deleteMemorySchema.extend({ memoryId: id }),
  get_user_profile: z.object({ includeInferred: z.boolean().default(false), offset: count.default(0) }).strict(),
  get_recent_context: z.object({ limit: positive.max(50).default(10), sessionId: id.optional() }).strict(),
  get_memory_sources: z.object({ memoryId: id }).strict(),
  consolidate_memory: consolidationOptionsSchema,
} as const;
