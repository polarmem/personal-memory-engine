/**
 * Versioned multilingual (CJK + ASCII) normalizer and safe SQLite FTS5 query builder.
 * Implements ADR-004: identical versioned normalization for both indexing and querying,
 * bounded input/token caps for Cloudflare Workers 10 ms CPU discipline, and strict
 * FTS5 term quoting to prevent FTS query operator injection.
 */

export const NORMALIZER_VERSION = 1 as const;
export const MAX_NORMALIZER_INPUT_CHARS = 4096;
export const MAX_NORMALIZER_TOKENS = 256;

const CJK_REGEX = /[\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF\u3040-\u30FF\uAC00-\uD7AF]/;
const ASCII_TOKEN_REGEX = /[a-z0-9_+#.-]+/g;

const ENGLISH_STOPWORDS = new Set([
  'a', 'an', 'the', 'is', 'am', 'are', 'was', 'were', 'be', 'been', 'being',
  'to', 'of', 'in', 'on', 'at', 'for', 'with', 'by', 'from', 'as', 'into',
  'and', 'or', 'but', 'if', 'that', 'this', 'these', 'those', 'it', 'its',
  'i', 'me', 'my', 'you', 'your', 'we', 'our', 'they', 'their', 'do', 'does',
  'did', 'have', 'has', 'had', 'will', 'would', 'can', 'could', 'should', 'what',
  'which', 'who', 'when', 'where', 'how', 'about', 'please', 'tell',
]);

const CJK_STOP_CHARS = new Set([
  '的', '了', '在', '是', '我', '有', '和', '就', '不', '人', '都', '一', '个',
  '上', '也', '很', '到', '说', '要', '去', '你', '会', '着', '没', '看', '好',
  '这', '那', '吗', '呢', '吧', '啊', '呀', '哦', '嗯', '请', '问', '过', '时',
  '么', '什', '哪', '于', '关', '用', '本', '里', '中',
]);

const CJK_STOP_BIGRAMS = new Set([
  '什么', '哪个', '哪里', '关于', '平时', '现在', '目前', '可以', '请问', '推荐',
  '一本', '一个', '一下', '一次', '时候', '我的', '我是', '我在', '用户', '当前',
  '介绍', '以及', '或者', '如果', '如何', '怎么', '为什么', '从事',
]);

export interface TokenizeOptions {
  maxInputChars?: number;
  maxTokens?: number;
  includeCjkUnigrams?: boolean;
  dropStopwords?: boolean;
}

export function isCjkCodePoint(char: string): boolean {
  return CJK_REGEX.test(char);
}

/**
 * Extract bounded, deterministic tokens over Unicode code points.
 * Emits normalized ASCII alphanumeric words + CJK bigrams (+ optional CJK unigrams
 * for single-character lookup) while capping input size and total output tokens.
 */
export function tokenizeForSearch(input: string, options: TokenizeOptions = {}): string[] {
  const maxInputChars = options.maxInputChars ?? MAX_NORMALIZER_INPUT_CHARS;
  const maxTokens = options.maxTokens ?? MAX_NORMALIZER_TOKENS;
  const includeCjkUnigrams = options.includeCjkUnigrams ?? true;
  const dropStopwords = options.dropStopwords ?? false;

  if (!input || !input.trim()) return [];

  const bounded = input.normalize('NFKC').slice(0, maxInputChars).toLowerCase();
  const seen = new Set<string>();
  const tokens: string[] = [];

  const pushToken = (tok: string): boolean => {
    if (!tok || seen.has(tok)) return tokens.length < maxTokens;
    seen.add(tok);
    tokens.push(tok);
    return tokens.length < maxTokens;
  };

  // 1. ASCII / Latin / Numeric tokens
  const asciiMatches = bounded.match(ASCII_TOKEN_REGEX) ?? [];
  for (const raw of asciiMatches) {
    const cleaned = raw.replace(/^[._-]+|[._-]+$/g, '');
    if (!cleaned || cleaned.length > 48) continue;
    if (dropStopwords && ENGLISH_STOPWORDS.has(cleaned)) continue;
    if (!pushToken(cleaned)) return tokens;
  }

  // 2. CJK code-point runs -> bigrams (high precision) + unigrams (single-char recall)
  const chars = Array.from(bounded);
  let run: string[] = [];

  const flushRun = (): boolean => {
    if (run.length === 0) return true;
    // Emit bigrams first so they take priority under maxTokens cap
    for (let i = 0; i < run.length - 1; i++) {
      const a = run[i];
      const b = run[i + 1];
      if (!a || !b) continue;
      const bigram = a + b;
      if (dropStopwords && (CJK_STOP_BIGRAMS.has(bigram) || (CJK_STOP_CHARS.has(a) && CJK_STOP_CHARS.has(b)))) {
        continue;
      }
      if (!pushToken(bigram)) {
        run = [];
        return false;
      }
    }
    if (includeCjkUnigrams) {
      for (const ch of run) {
        if (dropStopwords && CJK_STOP_CHARS.has(ch)) continue;
        if (!pushToken(ch)) {
          run = [];
          return false;
        }
      }
    }
    run = [];
    return true;
  };

  for (const ch of chars) {
    if (isCjkCodePoint(ch)) {
      run.push(ch);
    } else if (!flushRun()) {
      return tokens;
    }
  }
  flushRun();

  return tokens;
}

/**
 * Produce the space-separated token document stored in `memories_fts.content_tokens`.
 */
export function normalizeForFtsDocument(text: string): string {
  return tokenizeForSearch(text, {
    includeCjkUnigrams: true,
    dropStopwords: false,
  }).join(' ');
}

/**
 * Build a safe SQLite FTS5 MATCH expression by escaping and double-quoting every
 * normalized query token so FTS operators (AND, OR, NOT, NEAR, wildcard, column prefix) cannot be injected.
 */
export function buildSafeFtsQuery(query: string, maxQueryTokens = 24): string {
  const filtered = tokenizeForSearch(query, {
    maxTokens: maxQueryTokens,
    includeCjkUnigrams: true,
    dropStopwords: true,
  });

  // Fall back to unfiltered tokens if query consisted solely of stopwords
  const effective =
    filtered.length > 0
      ? filtered
      : tokenizeForSearch(query, {
          maxTokens: maxQueryTokens,
          includeCjkUnigrams: true,
          dropStopwords: false,
        });

  if (effective.length === 0) return '';

  // Use multi-char tokens (ASCII words & CJK bigrams) for normal queries;
  // only fall back to single-char CJK unigrams when query has no multi-char tokens.
  const multiChar = effective.filter((t) => Array.from(t).length >= 2);
  const singleChar = effective.filter((t) => Array.from(t).length === 1);
  const selected = (multiChar.length > 0 ? multiChar : singleChar).slice(0, maxQueryTokens);

  return selected
    .map((tok) => `"${tok.replace(/"/g, '""')}"`)
    .join(' OR ');
}

/**
 * Compute Jaccard similarity over normalized search tokens for fast near-duplicate detection.
 */
function jaccard(setA: ReadonlySet<string>, setB: ReadonlySet<string>): number {
  if (setA.size > setB.size) return jaccard(setB, setA);
  let intersection = 0;
  for (const tok of setA) {
    if (setB.has(tok)) intersection++;
  }
  const union = setA.size + setB.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

// Keep both tokenization modes scoped to a single retrieval or packing pass.
export function createLexicalComparator() {
  const primary = new Map<string, Set<string>>();
  const fallback = new Map<string, Set<string>>();
  function tokens(text: string, broad = false) {
    const cache = broad ? fallback : primary;
    let result = cache.get(text);
    if (!result) {
      result = new Set(tokenizeForSearch(text, { dropStopwords: !broad, includeCjkUnigrams: broad }));
      cache.set(text, result);
    }
    return result;
  }
  return (a: string, b: string) => {
    const left = tokens(a), right = tokens(b);
    return left.size && right.size
      ? jaccard(left, right)
      : jaccard(tokens(a, true), tokens(b, true));
  };
}

export function lexicalJaccardSimilarity(a: string, b: string): number {
  return createLexicalComparator()(a, b);
}
