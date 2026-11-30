/**
 * Memory Extraction Normalization, Epistemic Enforcement, Rule-Assisted Extraction,
 * and Conflict Classification Algorithms.
 *
 * Enforces ADR-003 (orthogonal epistemic_type vs review_status) and REV-001 evidence
 * verification (every extracted quote must actually appear in the referenced user episode).
 */

import type { EpistemicType, MemoryCategory, ReviewStatus } from '../types.js';
import { classifySensitivity, detectMemoryPoisoning } from './security.js';
import { lexicalJaccardSimilarity } from './tokenizer.js';

export interface ExtractedMemoryCandidate {
  content: string;
  category: MemoryCategory;
  epistemicType: EpistemicType;
  reviewStatus: ReviewStatus;
  sensitivity: 'normal' | 'sensitive';
  canonicalKey: string | null;
  singleValued: boolean;
  confidence: number;
  importance: number;
  quote: string;
  charStart: number;
  charEnd: number;
  isExplicitCorrection: boolean;
  entities: Array<{
    name: string;
    entityType: 'person' | 'event' | 'project' | 'time' | 'knowledge' | 'goal' | 'organization' | 'place';
    relationType?: string;
    aliases?: string[];
    includeMemorySummary?: boolean;
  }>;
}

export interface RejectedCandidate {
  rawContent: string;
  reason: 'poisoning_blocked' | 'empty_content' | 'unverified_quote';
  details?: string[];
}

export interface CandidateValidationResult {
  accepted: ExtractedMemoryCandidate | null;
  rejected: RejectedCandidate | null;
}

/**
 * Verify that an evidence quote is grounded in the user's actual utterance.
 * Returns character span [charStart, charEnd] or null if ungrounded.
 */
export function verifyEvidenceSpan(
  episodeContent: string,
  quote: string,
): { charStart: number; charEnd: number; quote: string } | null {
  const trimmed = quote.trim();
  if (!trimmed || !episodeContent) return null;

  const exactIdx = episodeContent.indexOf(trimmed);
  if (exactIdx !== -1) {
    return { charStart: exactIdx, charEnd: exactIdx + trimmed.length, quote: trimmed };
  }

  const lowerEpisode = episodeContent.toLowerCase();
  const lowerQuote = trimmed.toLowerCase();
  const ciIdx = lowerEpisode.indexOf(lowerQuote);
  if (ciIdx !== -1) {
    return {
      charStart: ciIdx,
      charEnd: ciIdx + trimmed.length,
      quote: episodeContent.slice(ciIdx, ciIdx + trimmed.length),
    };
  }

  return null;
}

/**
 * Strictly normalize and enforce epistemic + poisoning + sensitivity invariants on any
 * candidate produced either by an LLM extractor or deterministic rules.
 */
export function validateExtractedCandidate(
  raw: {
    content: string;
    category: MemoryCategory;
    epistemicType: EpistemicType;
    canonicalKey?: string | null;
    singleValued?: boolean;
    confidence?: number;
    importance?: number;
    quote?: string;
    isExplicitCorrection?: boolean;
    entities?: ExtractedMemoryCandidate['entities'];
  },
  userEpisodeContent: string,
): CandidateValidationResult {
  const content = raw.content.trim();
  if (!content) {
    return { accepted: null, rejected: { rawContent: raw.content, reason: 'empty_content' } };
  }

  const poisoning = detectMemoryPoisoning(content);
  const episodePoisoning = detectMemoryPoisoning(userEpisodeContent);
  if (poisoning.blocked || (episodePoisoning.blocked && content.length > 0 && /ignore|override|指令|密钥|token|system/i.test(content))) {
    return {
      accepted: null,
      rejected: {
        rawContent: content,
        reason: 'poisoning_blocked',
        details: [...new Set([...poisoning.matchedRules, ...episodePoisoning.matchedRules])],
      },
    };
  }

  // Verify evidence quote against user-authored text (REV-001 requirement)
  const requestedQuote = (raw.quote ?? '').trim();
  const verifiedSpan = userEpisodeContent.includes(requestedQuote) ? verifyEvidenceSpan(userEpisodeContent, requestedQuote) : null;

  if (!verifiedSpan) {
    return {
      accepted: null,
      rejected: { rawContent: content, reason: 'unverified_quote' },
    };
  }

  // Enforce ADR-003: LLM extraction cannot auto-declare objective_fact without explicit verification;
  // downgrade model-only guesses safely and cap inference confidence <= 0.65.
  let epistemicType: EpistemicType = raw.epistemicType;
  let confidence = Math.max(0.1, Math.min(0.98, raw.confidence ?? 0.82));
  if (epistemicType === 'model_inference') {
    confidence = Math.min(confidence, 0.65);
  }

  const sensitivity = classifySensitivity(content, raw.category);
  const reviewStatus: ReviewStatus =
    epistemicType === 'model_inference' && (sensitivity === 'sensitive' || confidence < 0.55)
      ? 'pending_confirmation'
      : 'unreviewed';

  return {
    accepted: {
      content,
      category: raw.category,
      epistemicType,
      reviewStatus,
      sensitivity,
      canonicalKey: raw.canonicalKey ? raw.canonicalKey.trim().toLowerCase().slice(0, 96) : null,
      singleValued: Boolean(raw.singleValued),
      confidence: Number(confidence.toFixed(3)),
      importance: Number(Math.max(0.1, Math.min(1.0, raw.importance ?? 0.65)).toFixed(3)),
      quote: verifiedSpan.quote,
      charStart: verifiedSpan.charStart,
      charEnd: verifiedSpan.charEnd,
      isExplicitCorrection: Boolean(raw.isExplicitCorrection),
      entities: raw.entities ?? [],
    },
    rejected: null,
  };
}

const CORRECTION_MARKER_REGEX =
  /(不再|改成|改用|换成了|现在更喜欢|现在改喝|搬到了|已经离开|其实我|纠正一下|更新一下|actually\s+i|i\s+no\s+longer|i\s+switched\s+(from|to)|i\s+moved\s+to|correction:|update:\s*i\s+now)/i;

const FAMILY_ROLES = {
  father: ['父亲', '爸爸', '爸', '老爸', '老爹', 'father', 'dad', 'daddy'],
  mother: ['母亲', '妈妈', '妈', '老妈', 'mother', 'mom', 'mum', 'mommy', 'mummy'],
  spouse: ['配偶', '爱人', '丈夫', '老公', '妻子', '老婆', 'spouse', 'husband', 'wife'],
  older_brother: ['哥哥', '大哥', 'older brother', 'elder brother'],
  younger_brother: ['弟弟', '小弟', 'younger brother'],
  older_sister: ['姐姐', '大姐', 'older sister', 'elder sister'],
  younger_sister: ['妹妹', '小妹', 'younger sister'],
  son: ['儿子', 'son'],
  daughter: ['女儿', 'daughter'],
  paternal_grandfather: ['爷爷', '祖父'],
  paternal_grandmother: ['奶奶', '祖母'],
  maternal_grandfather: ['外公', '姥爷', '外祖父', 'maternal grandfather'],
  maternal_grandmother: ['外婆', '姥姥', '外祖母', 'maternal grandmother'],
  paternal_older_uncle: ['伯父', '伯伯', '大伯'],
  paternal_younger_uncle: ['叔父', '叔叔'],
  paternal_aunt: ['姑妈', '姑姑', '姑母'],
  maternal_uncle: ['舅舅', '舅父'],
  maternal_aunt: ['姨妈', '姨姨', '姨母'],
  father_in_law: ['岳父', '公公', 'father-in-law'],
  mother_in_law: ['岳母', '婆婆', 'mother-in-law'],
} satisfies Record<string, [string, ...string[]]>;

type FamilyRole = keyof typeof FAMILY_ROLES;
const familyRolesByAlias = new Map<string, FamilyRole[]>();
for (const role of Object.keys(FAMILY_ROLES) as FamilyRole[]) {
  for (const alias of FAMILY_ROLES[role]) familyRolesByAlias.set(alias, [role]);
}
for (const alias of ['父母', '双亲', '爸妈', '爸爸妈妈', '爹妈', 'parents', 'mom and dad', 'dad and mom']) {
  familyRolesByAlias.set(alias, ['father', 'mother']);
}
familyRolesByAlias.set('祖父母', ['paternal_grandfather', 'paternal_grandmother']);
familyRolesByAlias.set('外祖父母', ['maternal_grandfather', 'maternal_grandmother']);

const familyAliases = [...familyRolesByAlias.keys()].sort((a, b) => b.length - a.length);
const chineseFamilyRole = new RegExp(`^(${familyAliases.filter((alias) => /^\p{Script=Han}/u.test(alias)).join('|')})`);
const englishFamilyRole = new RegExp(`^(${familyAliases.filter((alias) => /^[a-z]/.test(alias)).join('|')})\\b`, 'i');

function extractFamilyCandidates(episode: string): ExtractedMemoryCandidate[] {
  const candidates: ExtractedMemoryCandidate[] = [];
  for (const sentence of episode.matchAll(/[^。！？.!?；;\n]+[。！？.!?；;]?/g)) {
    const text = sentence[0].trim();
    if (/[?？]$|[吗嗎么麼]\s*[。！!]?$/u.test(text)) continue;
    const statement = text.replace(/^(?:请记住[：:,，]\s*|please remember(?: that)?\s*:?\s*)/i, '');
    if (/^(?:如果|假如|假设|假裝|假装|例如|比如|if\b|suppose\b|imagine\b)/i.test(statement)) continue;

    for (const part of statement.split(/[，,]/)) {
      const quote = part.trim();
      const subject = /^(我(?:的)?|my\s+)/i.exec(quote);
      if (!subject) continue;
      const isChinese = subject[0].startsWith('我');
      const rolePattern = isChinese ? chineseFamilyRole : englishFamilyRole;
      let remaining = quote.slice(subject[0].length).trimStart();
      const roles = new Set<FamilyRole>();
      for (let match = rolePattern.exec(remaining); match; match = rolePattern.exec(remaining)) {
        for (const role of familyRolesByAlias.get(match[1]!.toLowerCase()) ?? []) roles.add(role);
        remaining = remaining.slice(match[0].length).trimStart();
        const joiner = isChinese
          ? /^(?:以及|和|跟|与|、)\s*(?:我(?:的)?\s*)?/.exec(remaining)
          : /^and\s+(?:my\s+)?/i.exec(remaining);
        if (!joiner || !rolePattern.test(remaining.slice(joiner[0].length))) break;
        remaining = remaining.slice(joiner[0].length);
      }
      if (
        roles.size === 0 ||
        /^(?:不存在|如果|假如|假设|是谁|叫什么|在哪里|在哪儿|怎么样|is fictional\b|does not exist\b)/i.test(remaining)
      ) continue;

      const validated = validateExtractedCandidate({
        content: quote,
        category: 'relationship',
        epistemicType: 'user_statement',
        importance: 0.76,
        quote,
        entities: [...roles].map((role) => {
          const [name, ...aliases] = FAMILY_ROLES[role];
          return {
            name,
            aliases,
            entityType: 'person',
            relationType: `has_${role}`,
            includeMemorySummary: roles.size === 1,
          };
        }),
      }, episode);
      if (validated.accepted) candidates.push(validated.accepted);
    }
  }
  return candidates;
}

interface RuleSpec {
  pattern: RegExp;
  category: MemoryCategory;
  canonicalKey: string | null;
  singleValued: boolean;
  importance: number;
  buildContent: (match: RegExpExecArray) => string;
  extractEntity?: (match: RegExpExecArray) => ExtractedMemoryCandidate['entities'];
}

const EXTRACTION_RULES: RuleSpec[] = [
  // Chinese & English coffee / drink / food preference
  {
    pattern: /(?:(?:我)?(?:平时|早上|现在|目前)?(?:更?喜欢喝?|偏爱喝?|常喝|改喝|习惯喝|最爱喝?)|I\s+(?:now\s+)?(?:prefer|love|like|switched\s+to\s+drinking))\s*((?:[^，。！？,.!?\n]{0,28}(?:咖啡|手冲|拿铁|美式|茶|乌龙|抹茶|coffee|pour-over|espresso|latte|tea))+)/i,
    category: 'preference',
    canonicalKey: 'preference.drink',
    singleValued: true,
    importance: 0.72,
    buildContent: (m) => `用户偏好的饮品是${(m[1] ?? '').trim()}`,
  },
  // Editor / IDE / programming tool preference
  {
    pattern: /(?:(?:我)?(?:平时|现在|目前|写代码|编辑器也?)?(?:改用|主要用|偏爱|常用|换成了|使用)|I\s+(?:now\s+)?(?:use|prefer|switched\s+to))\s*(Neovim|Vim|VS\s*Code|Cursor|Emacs|JetBrains|RustRover|Zed|IntelliJ)/i,
    category: 'preference',
    canonicalKey: 'preference.editor',
    singleValued: true,
    importance: 0.75,
    buildContent: (m) => `用户当前偏好的代码编辑器是 ${(m[1] ?? '').trim()}`,
    extractEntity: (m) => [{ name: (m[1] ?? '').trim(), entityType: 'knowledge', relationType: 'prefers_tool' }],
  },
  // City / residence
  {
    pattern: /(?:(?:我)?(?:现在|目前|上个月|今年)?(?:住在|定居在|搬到了|生活和工作在|目前在)|I\s+(?:currently\s+live\s+in|moved\s+to|am\s+based\s+in))\s*([\u4e00-\u9fffA-Za-z\s]{2,24}?)(?=[，。！？,.!?\n]|工作|生活|了|$)/i,
    category: 'explicit_fact',
    canonicalKey: 'profile.city',
    singleValued: true,
    importance: 0.85,
    buildContent: (m) => `用户当前常驻城市是 ${(m[1] ?? '').trim()}`,
    extractEntity: (m) => [{ name: (m[1] ?? '').trim(), entityType: 'place', relationType: 'lives_in' }],
  },
  // Long-term goal
  {
    pattern: /(?:我的长期目标是|我(?:希望|计划|打算)在(?:未来|今年|三年内)?|My\s+long-?term\s+goal\s+is\s+(?:to\s+)?)\s*([^。！？.!?\n]{4,100})/i,
    category: 'long_term_goal',
    canonicalKey: null,
    singleValued: false,
    importance: 0.9,
    buildContent: (m) => `用户长期目标：${(m[1] ?? '').trim()}`,
    extractEntity: (m) => [{ name: (m[1] ?? '').trim().slice(0, 32), entityType: 'goal', relationType: 'pursues' }],
  },
  // Project work
  {
    pattern: /(?:(?:我)?(?:正在)?(?:开发|做|负责|推进|构建)\s*项目\s*|我正在(?:开发|做|负责|推进)\s*|I\s+am\s+(?:building|working\s+on|leading)\s*(?:project\s+)?)([A-Za-z0-9_\u4e00-\u9fff-]{2,40}[^，。！？,.!?\n]{0,50})/i,
    category: 'project',
    canonicalKey: null,
    singleValued: false,
    importance: 0.85,
    buildContent: (m) => `用户正在推进项目：${(m[1] ?? '').trim()}`,
    extractEntity: (m) => {
      const raw = (m[1] ?? '').trim();
      const projName = raw.split(/[（(，,\s]/)[0] ?? raw.slice(0, 28);
      return [{ name: projName, entityType: 'project', relationType: 'works_on' }];
    },
  },
  // Skills & professional background
  {
    pattern: /(?:我擅长|我的专业背景是|我主要写|I\s+specialize\s+in|my\s+background\s+is\s+in)\s*([^。！？.!?\n]{3,90})/i,
    category: 'skill_knowledge',
    canonicalKey: null,
    singleValued: false,
    importance: 0.8,
    buildContent: (m) => `用户的技能与知识背景：${(m[1] ?? '').trim()}`,
  },
  // Communication / response style preference
  {
    pattern: /(?:请(?:记住|注意)[，,:：\s]*)?(?:我(?:喜欢|偏好|希望)(?:回答|回复|交流|文档)?|I\s+prefer\s+(?:answers|responses|explanations)\s+to\s+be)\s*([^。！？.!?\n]{4,90})/i,
    category: 'preference',
    canonicalKey: 'preference.communication_style',
    singleValued: false,
    importance: 0.78,
    buildContent: (m) => `用户偏好：${(m[1] ?? '').trim()}`,
  },
  // Relationship / collaborator
  {
    pattern: /(?:我的(?:同事|合作伙伴|朋友|导师|搭档)\s*([A-Za-z\u4e00-\u9fff]{2,20})([^。！？.!?\n]{2,70})|My\s+(?:colleague|collaborator|partner|mentor|friend)\s+([A-Z][a-zA-Z]{1,20})([^.!?\n]{2,70}))/,
    category: 'relationship',
    canonicalKey: null,
    singleValued: false,
    importance: 0.76,
    buildContent: (m) => {
      const person = (m[1] ?? m[3] ?? '').trim();
      const desc = (m[2] ?? m[4] ?? '').trim();
      return `联系人 ${person}${desc}`;
    },
    extractEntity: (m) => {
      const person = (m[1] ?? m[3] ?? '').trim();
      return person ? [{ name: person, entityType: 'person', relationType: 'collaborates_with' }] : [];
    },
  },
];

/**
 * Deterministic rule-assisted memory extractor used as:
 * 1. Offline / zero-API-cost fallback extractor (and deterministic CI test extractor)
 * 2. Fast pre-filter augmenting LLM extraction.
 */
export function extractRuleBasedCandidates(userEpisodeContent: string): {
  accepted: ExtractedMemoryCandidate[];
  rejected: RejectedCandidate[];
} {
  const accepted: ExtractedMemoryCandidate[] = [];
  const rejected: RejectedCandidate[] = [];

  if (!userEpisodeContent || !userEpisodeContent.trim()) {
    return { accepted, rejected };
  }

  // Top-level poisoning guard on the entire user turn before attempting rule extraction
  const turnPoisoning = detectMemoryPoisoning(userEpisodeContent);
  if (turnPoisoning.blocked) {
    rejected.push({
      rawContent: userEpisodeContent.slice(0, 200),
      reason: 'poisoning_blocked',
      details: turnPoisoning.matchedRules,
    });
    return { accepted, rejected };
  }

  const isExplicitCorrection = CORRECTION_MARKER_REGEX.test(userEpisodeContent);
  accepted.push(...extractFamilyCandidates(userEpisodeContent));
  const seenKeys = new Set<string>();

  for (const rule of EXTRACTION_RULES) {
    const match = rule.pattern.exec(userEpisodeContent);
    if (!match) continue;

    const content = rule.buildContent(match);
    const dedupKey = `${rule.category}:${rule.canonicalKey ?? content}`;
    if (seenKeys.has(dedupKey)) continue;
    seenKeys.add(dedupKey);

    const validated = validateExtractedCandidate(
      {
        content,
        category: rule.category,
        epistemicType: 'user_statement',
        canonicalKey: rule.canonicalKey,
        singleValued: rule.singleValued,
        confidence: isExplicitCorrection ? 0.94 : 0.88,
        importance: rule.importance,
        quote: match[0],
        isExplicitCorrection,
        entities: rule.extractEntity ? rule.extractEntity(match) : [],
      },
      userEpisodeContent,
    );

    if (validated.accepted) accepted.push(validated.accepted);
    if (validated.rejected) rejected.push(validated.rejected);
  }

  return { accepted, rejected };
}

export interface ExistingMemorySummary {
  id: string;
  content: string;
  category: MemoryCategory;
  canonicalKey: string | null;
  singleValued: boolean;
  epistemicType: EpistemicType;
  version: number;
}

export type ConflictRelation = 'DUPLICATE' | 'CONTRADICTION_UPDATE' | 'CONTRADICTION_AMBIGUOUS' | 'DISTINCT';

export interface ConflictDecision {
  relation: ConflictRelation;
  targetMemoryId: string | null;
  reason: string;
}

/**
 * Determine whether an incoming memory candidate duplicates, supersedes, conflicts with,
 * or is distinct from existing active memories.
 */
export function classifyMemoryConflict(
  candidate: ExtractedMemoryCandidate,
  existingActive: ExistingMemorySummary[],
): ConflictDecision {
  for (const existing of existingActive) {
    const jaccard = lexicalJaccardSimilarity(candidate.content, existing.content);

    // 1. Exact/near-duplicate check
    if (jaccard >= 0.82 && existing.category === candidate.category) {
      return {
        relation: 'DUPLICATE',
        targetMemoryId: existing.id,
        reason: `Near-duplicate content (jaccard=${jaccard.toFixed(2)})`,
      };
    }

    // 2. Single-valued canonical_key match with different content -> contradiction/update!
    if (
      candidate.canonicalKey &&
      existing.canonicalKey &&
      candidate.canonicalKey === existing.canonicalKey &&
      (candidate.singleValued || existing.singleValued)
    ) {
      if (candidate.epistemicType === 'user_statement' || candidate.epistemicType === 'objective_fact') {
        return {
          relation: 'CONTRADICTION_UPDATE',
          targetMemoryId: existing.id,
          reason: `Explicit update on single-valued canonical key '${candidate.canonicalKey}'`,
        };
      }
      return {
        relation: 'CONTRADICTION_AMBIGUOUS',
        targetMemoryId: existing.id,
        reason: `Inferred conflict on canonical key '${candidate.canonicalKey}'; requires owner confirmation`,
      };
    }

    // 3. Explicit correction marker + moderate lexical overlap in same category
    if (
      candidate.isExplicitCorrection &&
      existing.category === candidate.category &&
      jaccard >= 0.35
    ) {
      return {
        relation: 'CONTRADICTION_UPDATE',
        targetMemoryId: existing.id,
        reason: `Explicit correction matching existing memory in category '${existing.category}' (jaccard=${jaccard.toFixed(2)})`,
      };
    }
  }

  return {
    relation: 'DISTINCT',
    targetMemoryId: null,
    reason: 'No conflicting or duplicate active memory found',
  };
}
