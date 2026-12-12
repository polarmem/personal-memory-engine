/**
 * Multilingual token estimator and greedy Token Budget packer for memory retrieval.
 * Guarantees strict adherence to `max_memory_tokens` while deduplicating near-identical items.
 */

import { createLexicalComparator } from './tokenizer.js';

const CJK_GLOBAL_REGEX = /[\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF\u3040-\u30FF\uAC00-\uD7AF]/g;

/**
 * Conservative, deterministic token count estimator across CJK and Latin text.
 * Runs in O(N) with zero WASM/BPE startup overhead (Workers 10 ms CPU safe).
 */
export function estimateTokens(text: string): number {
  if (!text) return 0;
  const cjkMatches = text.match(CJK_GLOBAL_REGEX);
  const cjkCount = cjkMatches ? cjkMatches.length : 0;
  const nonCjk = text.replace(CJK_GLOBAL_REGEX, ' ').trim();
  const asciiWords = nonCjk ? nonCjk.split(/\s+/).filter(Boolean).length : 0;
  const punctuation = (nonCjk.match(/[.,;:!?()[\]{}"'`/\\-]/g) ?? []).length;

  return Math.max(1, Math.ceil(cjkCount * 1.4 + asciiWords * 1.3 + punctuation * 0.25));
}

export interface PackableMemory {
  memoryId: string;
  content: string;
  category: string;
  epistemicType: string;
  finalScore: number;
}

export interface PackedBudgetResult<T extends PackableMemory> {
  selected: Array<T & { estimatedTokens: number }>;
  excluded: Array<{
    memoryId: string;
    reason: 'over_budget' | 'duplicate_suppressed' | 'max_items_reached';
    estimatedTokens: number;
  }>;
  tokensUsed: number;
  tokenBudget: number;
}

export interface PackBudgetOptions {
  maxMemoryTokens: number;
  maxItems: number;
  perItemFormattingOverhead?: number;
  duplicateJaccardThreshold?: number;
}

export function packMemoriesWithinBudget<T extends PackableMemory>(
  rankedCandidates: T[],
  options: PackBudgetOptions,
): PackedBudgetResult<T> {
  const maxMemoryTokens = Math.max(64, options.maxMemoryTokens);
  const maxItems = Math.max(1, options.maxItems);
  const overhead = options.perItemFormattingOverhead ?? 14;
  const dupThreshold = options.duplicateJaccardThreshold ?? 0.78;
  const similarity = createLexicalComparator();

  const selected: Array<T & { estimatedTokens: number }> = [];
  const excluded: PackedBudgetResult<T>['excluded'] = [];
  let tokensUsed = 0;

  for (const item of rankedCandidates) {
    const itemTokens = estimateTokens(item.content) + overhead;

    if (selected.length >= maxItems) {
      excluded.push({
        memoryId: item.memoryId,
        reason: 'max_items_reached',
        estimatedTokens: itemTokens,
      });
      continue;
    }

    const isDuplicate = selected.some(
      (kept) =>
        kept.category === item.category &&
        similarity(kept.content, item.content) >= dupThreshold,
    );
    if (isDuplicate) {
      excluded.push({
        memoryId: item.memoryId,
        reason: 'duplicate_suppressed',
        estimatedTokens: itemTokens,
      });
      continue;
    }

    if (tokensUsed + itemTokens > maxMemoryTokens) {
      excluded.push({
        memoryId: item.memoryId,
        reason: 'over_budget',
        estimatedTokens: itemTokens,
      });
      continue;
    }

    tokensUsed += itemTokens;
    selected.push({ ...item, estimatedTokens: itemTokens });
  }

  return {
    selected,
    excluded,
    tokensUsed,
    tokenBudget: maxMemoryTokens,
  };
}
