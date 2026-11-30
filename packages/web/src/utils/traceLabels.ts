import type {
  EdgeLifecycleState,
  NoMatchReason,
  QueryIntent,
  RetrievalExcludedReason,
  SourceChannel,
} from '@pme/shared';
import { locale } from './i18n';

export const EXCLUSION_LABELS: Record<RetrievalExcludedReason, string> = {
  below_threshold: '低于相关度门槛',
  over_budget: '超出 token 预算',
  quarantined: '待审核或已拒绝',
  duplicate: '与已选记忆重复',
  top_k: '超出条数上限',
  superseded_by_end_event: '该断言已被退出证据取代',
  ambiguous_entity: '实体指代不唯一',
};

const EXCLUSION_LABELS_EN: Record<RetrievalExcludedReason, string> = {
  below_threshold: 'Below relevance threshold',
  over_budget: 'Over token budget',
  quarantined: 'Pending review or rejected',
  duplicate: 'Duplicate of selected memory',
  top_k: 'Exceeded top-K limit',
  superseded_by_end_event: 'Superseded by end event',
  ambiguous_entity: 'Ambiguous entity reference',
};

export const NO_MATCH_LABELS: Record<NoMatchReason, string> = {
  no_entity_match: '问题涉及实体，但未在图谱中找到对应记录（未注入长期记忆）。',
  ambiguous_entity: '命中的实体存在同名或指代歧义，为避免误用未注入长期记忆。',
  no_visible_evidence: '命中实体，但暂无可用于回答该问题的可见证据（未注入长期记忆）。',
  no_candidates: '各检索通道均无候选记忆，本轮未注入长期记忆。',
  below_threshold: '候选记忆相关度低于门槛，本轮零注入（不影响同会话近期消息）。',
  budget_exhausted: '候选记忆超出当前 token 预算，本轮未能注入。',
};

const NO_MATCH_LABELS_EN: Record<NoMatchReason, string> = {
  no_entity_match: 'No matching entity found in the knowledge graph (0 memories injected).',
  ambiguous_entity: 'Matched entity is ambiguous; skipped injection to prevent misattribution.',
  no_visible_evidence: 'Matched entity has no visible evidence for this question (0 memories injected).',
  no_candidates: 'No candidate memories found across retrieval channels (0 injected).',
  below_threshold: 'No candidates met the relevance threshold; 0 memories injected (recent turns unaffected).',
  budget_exhausted: 'Eligible memories exceeded the current token budget.',
};

export const QUERY_INTENT_LABELS: Record<QueryIntent, string> = {
  entity_current: '实体当前状态',
  entity_history: '实体历史轨迹',
  preference: '个人偏好查询',
  general: '通用对话',
};

const QUERY_INTENT_LABELS_EN: Record<QueryIntent, string> = {
  entity_current: 'Entity Current State',
  entity_history: 'Entity History',
  preference: 'Preference Lookup',
  general: 'General Chat',
};

export const SOURCE_CHANNEL_LABELS: Record<SourceChannel, string> = {
  entity_edge: '实体关系直查',
  graph: '图谱关联',
  vector: '向量语义',
  bm25: '词法 BM25',
};

const SOURCE_CHANNEL_LABELS_EN: Record<SourceChannel, string> = {
  entity_edge: 'Entity Edge Direct',
  graph: 'Graph Hop',
  vector: 'Vector Semantic',
  bm25: 'Lexical BM25',
};

export const LIFECYCLE_META: Record<
  EdgeLifecycleState,
  { label: string; enLabel: string; chipClass: string }
> = {
  active: { label: '生效中', enLabel: 'Active', chipClass: 'chip-fact' },
  ended: { label: '已结束', enLabel: 'Ended', chipClass: 'chip-neutral' },
  pending_confirmation: { label: '待确认', enLabel: 'Pending', chipClass: 'chip-warn' },
  outdated: { label: '已失效', enLabel: 'Outdated', chipClass: 'chip-neutral' },
  rejected: { label: '已拒绝', enLabel: 'Rejected', chipClass: 'chip-warn' },
};

export const REVIEW_ERROR_LABELS: Record<string, string> = {
  version_conflict: '该关系边已被更新，已为你刷新最新状态，请核对后再操作。',
  not_pending: '该关系边当前不在待确认状态，已为你刷新最新状态。',
  active_edge_conflict: '已存在同方向的生效关系边，无法重复确认，已刷新最新状态。',
  evidence_not_eligible: '关联的证据记忆尚不可用（可能已删除或仍在待审核中），无法确认。',
  insufficient_scope: '当前凭证缺少 memory:write 权限。',
  forbidden: '仅所有者会话可执行关系审核。',
  not_found: '未找到该关系边或无权查看。',
  invalid_request: '请求参数无效，请刷新页面后重试。',
};

const REVIEW_ERROR_LABELS_EN: Record<string, string> = {
  version_conflict: 'This edge was updated concurrently. Refreshed latest state—please review again.',
  not_pending: 'This edge is no longer pending confirmation. Refreshed latest state.',
  active_edge_conflict: 'An active edge with the same direction and type already exists.',
  evidence_not_eligible: 'Backing evidence memory is not eligible (deleted or still pending).',
  insufficient_scope: 'Missing memory:write scope.',
  forbidden: 'Only an owner session can review graph edges.',
  not_found: 'Edge not found or not accessible.',
  invalid_request: 'Invalid request parameters.',
};

export function tExclusion(reason: RetrievalExcludedReason): string {
  return locale.value === 'en' ? EXCLUSION_LABELS_EN[reason] : EXCLUSION_LABELS[reason];
}

export function tNoMatch(reason: NoMatchReason): string {
  return locale.value === 'en' ? NO_MATCH_LABELS_EN[reason] : NO_MATCH_LABELS[reason];
}

export function tIntent(intent: QueryIntent): string {
  return locale.value === 'en' ? QUERY_INTENT_LABELS_EN[intent] : QUERY_INTENT_LABELS[intent];
}

export function tChannel(ch: SourceChannel): string {
  return locale.value === 'en' ? SOURCE_CHANNEL_LABELS_EN[ch] : SOURCE_CHANNEL_LABELS[ch];
}

export function tLifecycle(state: EdgeLifecycleState): string {
  return locale.value === 'en' ? LIFECYCLE_META[state].enLabel : LIFECYCLE_META[state].label;
}

export function tReviewError(code: string): string {
  if (locale.value === 'en') return REVIEW_ERROR_LABELS_EN[code] ?? code;
  return REVIEW_ERROR_LABELS[code] ?? code;
}

export function formatEpoch(ts: number | null | undefined): string {
  if (ts === null || ts === undefined || !Number.isFinite(ts)) {
    return locale.value === 'en' ? 'Unknown' : '未知';
  }
  return new Date(ts).toLocaleString(locale.value === 'en' ? 'en-US' : 'zh-CN', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
}
