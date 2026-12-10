/**
 * Hybrid Retrieval Scoring Engine & Vector Math Utilities.
 *
 * Implements:
 * - Multi-signal hybrid scoring: Vector + FTS5 BM25 + Recency + Importance + Confidence + Context + Graph
 * - Explicit SQLite FTS5 inverted BM25 sign handling (more negative = better match)
 * - Automatic weight redistribution when embeddings are unavailable
 * - Strict relevance floor preventing irrelevant high-importance memories from flooding context
 * - Compact little-endian Float32 vector serialization matching D1 CHECK(length(vector) = 4 * dimensions)
 */

import { tokenizeForSearch } from './tokenizer.js';

export interface HybridScoringWeights {
  vector: number;
  bm25: number;
  recency: number;
  importance: number;
  confidence: number;
  context: number;
  graph: number;
}

export const DEFAULT_HYBRID_WEIGHTS: HybridScoringWeights = {
  vector: 0.34,
  bm25: 0.24,
  recency: 0.10,
  importance: 0.10,
  confidence: 0.08,
  context: 0.06,
  graph: 0.08,
};

export const CATEGORY_HALF_LIFE_DAYS: Record<string, number> = {
  long_term_goal: 365,
  life_experience: 365,
  skill_knowledge: 240,
  preference: 180,
  personality_pattern: 180,
  relationship: 180,
  explicit_fact: 180,
  project: 45,
};

export interface ScoringCandidateInput {
  memoryId: string;
  content: string;
  category: string;
  epistemicType: 'objective_fact' | 'user_statement' | 'model_inference';
  reviewStatus: 'unreviewed' | 'pending_confirmation' | 'confirmed' | 'rejected';
  status: 'active' | 'superseded' | 'outdated' | 'deleted';
  importance: number;
  confidence: number;
  updatedAtMs: number;
  /** Raw cosine similarity in [-1, 1], or null if vector retrieval was unavailable */
  rawVectorScore: number | null;
  /** Raw SQLite FTS5 bm25() value (lower / more negative = better match), or null if no FTS hit */
  rawBm25Score: number | null;
  /** Independently verified lexical anchor, not a BM25 score. */
  groundedLexicalMatch?: boolean;
  /** Session context topical overlap in [0, 1] */
  contextScore: number;
  /** Graph proximity score in [0, 1] (e.g., 1.0 = 1-hop, 0.55 = 2-hop, 0 = no link) */
  graphScore: number;
}

export interface HybridScoreOutput {
  memoryId: string;
  eligible: boolean;
  excludeReason?: 'inactive_status' | 'pending_or_rejected' | 'below_relevance_floor';
  finalScore: number;
  breakdown: {
    vector: number;
    bm25: number;
    recency: number;
    importance: number;
    confidence: number;
    context: number;
    graph: number;
  };
}

export interface HybridRankOptions {
  nowMs?: number;
  weights?: Partial<HybridScoringWeights>;
  minRelevanceThreshold?: number;
  includePendingConfirmation?: boolean;
  hasVectorChannel?: boolean;
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(1, value));
}

/**
 * Convert raw SQLite FTS5 `bm25()` score (where MORE NEGATIVE means STRONGER match)
 * into a monotonic normalized score in [0, 1].
 *
 * Examples:
 * - null -> 0
 * - 0 -> 0.05 (weak hit)
 * - -1.5 -> ~0.50
 * - -6.0 -> ~0.80
 * - -15.0 -> ~0.91
 */
export function normalizeSqliteBm25(rawBm25: number | null): number {
  if (rawBm25 === null || !Number.isFinite(rawBm25)) return 0;
  // SQLite bm25() returns negative scores for matches (more negative = better).
  // Handle rare positive values gracefully via small floor.
  const magnitude = rawBm25 < 0 ? -rawBm25 : 0.08 / (1 + rawBm25);
  return clamp01(magnitude / (1.5 + magnitude));
}

/**
 * Category-aware exponential recency decay in (0, 1].
 */
export function computeRecencyScore(
  updatedAtMs: number,
  nowMs: number,
  category: string,
): number {
  const halfLifeDays = CATEGORY_HALF_LIFE_DAYS[category] ?? 180;
  const elapsedDays = Math.max(0, (nowMs - updatedAtMs) / (1000 * 60 * 60 * 24));
  const lambda = Math.LN2 / halfLifeDays;
  return clamp01(Math.exp(-lambda * elapsedDays));
}

/**
 * Epistemic-adjusted confidence score implementing ADR-003:
 * verified facts and direct user statements weigh higher than unconfirmed inferences.
 */
export function computeEpistemicConfidence(
  confidence: number,
  epistemicType: ScoringCandidateInput['epistemicType'],
  reviewStatus: ScoringCandidateInput['reviewStatus'],
): number {
  const base = clamp01(confidence);
  if (epistemicType === 'objective_fact') return base;
  if (epistemicType === 'user_statement') return clamp01(base * 0.96);
  // model_inference
  return clamp01(base * (reviewStatus === 'confirmed' ? 0.88 : 0.72));
}

/**
 * Normalize cosine similarity [-1, 1] into [0, 1] (negative cosine clamped to 0).
 */
export function normalizeCosineScore(cosine: number | null): number {
  if (cosine === null || !Number.isFinite(cosine)) return 0;
  return clamp01(cosine);
}

/**
 * Compute hybrid relevance score and eligibility decision for one candidate.
 */
export function computeHybridScore(
  candidate: ScoringCandidateInput,
  options: HybridRankOptions = {},
): HybridScoreOutput {
  const nowMs = options.nowMs ?? Date.now();
  const minRelevance = options.minRelevanceThreshold ?? 0.25;
  const includePending = options.includePendingConfirmation ?? false;
  const hasVectorChannel = options.hasVectorChannel ?? candidate.rawVectorScore !== null;

  if (candidate.status !== 'active') {
    return {
      memoryId: candidate.memoryId,
      eligible: false,
      excludeReason: 'inactive_status',
      finalScore: 0,
      breakdown: { vector: 0, bm25: 0, recency: 0, importance: 0, confidence: 0, context: 0, graph: 0 },
    };
  }

  if (
    candidate.reviewStatus === 'rejected' ||
    (!includePending && candidate.reviewStatus === 'pending_confirmation')
  ) {
    return {
      memoryId: candidate.memoryId,
      eligible: false,
      excludeReason: 'pending_or_rejected',
      finalScore: 0,
      breakdown: { vector: 0, bm25: 0, recency: 0, importance: 0, confidence: 0, context: 0, graph: 0 },
    };
  }

  const vector = normalizeCosineScore(candidate.rawVectorScore);
  const bm25 = normalizeSqliteBm25(candidate.rawBm25Score);
  const recency = computeRecencyScore(candidate.updatedAtMs, nowMs, candidate.category);
  const importance = clamp01(candidate.importance);
  const confidence = computeEpistemicConfidence(
    candidate.confidence,
    candidate.epistemicType,
    candidate.reviewStatus,
  );
  const context = clamp01(candidate.contextScore);
  const graph = clamp01(candidate.graphScore);

  // Strict topical relevance gate: prevent unmentioned high-importance memories from flooding prompt
  const topicalSignal = Math.max(vector, bm25, graph, candidate.groundedLexicalMatch ? 0.25 : 0);
  if (topicalSignal < minRelevance) {
    return {
      memoryId: candidate.memoryId,
      eligible: false,
      excludeReason: 'below_relevance_floor',
      finalScore: 0,
      breakdown: { vector, bm25, recency, importance, confidence, context, graph },
    };
  }

  const baseWeights: HybridScoringWeights = {
    ...DEFAULT_HYBRID_WEIGHTS,
    ...options.weights,
  };

  let effectiveWeights = { ...baseWeights };
  if (!hasVectorChannel) {
    const redistributed = baseWeights.vector;
    effectiveWeights = {
      ...baseWeights,
      vector: 0,
      bm25: baseWeights.bm25 + redistributed * 0.65,
      graph: baseWeights.graph + redistributed * 0.20,
      context: baseWeights.context + redistributed * 0.15,
    };
  }

  const weightSum =
    effectiveWeights.vector +
    effectiveWeights.bm25 +
    effectiveWeights.recency +
    effectiveWeights.importance +
    effectiveWeights.confidence +
    effectiveWeights.context +
    effectiveWeights.graph;

  const rawFinal =
    effectiveWeights.vector * vector +
    effectiveWeights.bm25 * bm25 +
    effectiveWeights.recency * recency +
    effectiveWeights.importance * importance +
    effectiveWeights.confidence * confidence +
    effectiveWeights.context * context +
    effectiveWeights.graph * graph;

  const finalScore = weightSum > 0 ? clamp01(rawFinal / weightSum) : 0;

  return {
    memoryId: candidate.memoryId,
    eligible: true,
    finalScore: Number(finalScore.toFixed(6)),
    breakdown: {
      vector: Number(vector.toFixed(4)),
      bm25: Number(bm25.toFixed(4)),
      recency: Number(recency.toFixed(4)),
      importance: Number(importance.toFixed(4)),
      confidence: Number(confidence.toFixed(4)),
      context: Number(context.toFixed(4)),
      graph: Number(graph.toFixed(4)),
    },
  };
}

// --- Compact Float32 Little-Endian Vector Helpers (ADR-001) ---

export function normalizeVector(values: ArrayLike<number>): Float32Array {
  const out = new Float32Array(values.length);
  let normSq = 0;
  for (let i = 0; i < values.length; i++) {
    const v = values[i] ?? 0;
    normSq += v * v;
  }
  const norm = Math.sqrt(normSq);
  if (norm === 0 || !Number.isFinite(norm)) return out;
  for (let i = 0; i < values.length; i++) {
    out[i] = (values[i] ?? 0) / norm;
  }
  return out;
}

export function float32ToLittleEndianBytes(vec: Float32Array): Uint8Array {
  const buffer = new ArrayBuffer(vec.length * 4);
  const view = new DataView(buffer);
  for (let i = 0; i < vec.length; i++) {
    view.setFloat32(i * 4, vec[i] ?? 0, true);
  }
  return new Uint8Array(buffer);
}

export function littleEndianBytesToFloat32(bytes: Uint8Array): Float32Array {
  if (bytes.byteLength % 4 !== 0) {
    throw new Error(`Invalid float32 vector byte length: ${bytes.byteLength}`);
  }
  const dims = bytes.byteLength / 4;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const out = new Float32Array(dims);
  for (let i = 0; i < dims; i++) {
    out[i] = view.getFloat32(i * 4, true);
  }
  return out;
}

export function cosineSimilarityNormalized(a: Float32Array, b: Float32Array): number {
  if (a.length !== b.length || a.length === 0) return 0;
  let dot = 0;
  for (let i = 0; i < a.length; i++) {
    dot += (a[i] ?? 0) * (b[i] ?? 0);
  }
  return Math.max(-1, Math.min(1, dot));
}

/**
 * Deterministic hashed feature-projection embedding for offline unit tests,
 * synthetic benchmarks, and zero-external-API mock provider mode.
 * Uses signed FNV-1a feature hashing over CJK+ASCII normalized tokens.
 */
export function computeDeterministicHashEmbedding(text: string, dimensions = 128): Float32Array {
  const vec = new Float32Array(dimensions);
  const multiTokens = tokenizeForSearch(text, {
    includeCjkUnigrams: false,
    dropStopwords: true,
    maxTokens: 256,
  });
  const tokens =
    multiTokens.length > 0
      ? multiTokens
      : tokenizeForSearch(text, {
          includeCjkUnigrams: true,
          dropStopwords: true,
          maxTokens: 256,
        });
  if (tokens.length === 0) return vec;

  for (const token of tokens) {
    let h1 = 2166136261;
    for (let i = 0; i < token.length; i++) {
      h1 ^= token.charCodeAt(i);
      h1 = Math.imul(h1, 16777619);
    }
    const idx1 = (h1 >>> 0) % dimensions;
    const sign1 = ((h1 >>> 16) & 1) === 0 ? 1 : -1;
    vec[idx1] = (vec[idx1] ?? 0) + sign1;
  }

  return normalizeVector(vec);
}
