import type {
  EdgeLifecycleState,
  NoMatchReason,
  QueryIntent,
  RetrievalExcludedReason,
  SourceChannel,
} from '@pme/shared';

export const EXCLUSION_LABELS: Record<RetrievalExcludedReason, string> = {
  below_threshold: '低于相关度门槛',
  over_budget: '超出 token 预算',
  quarantined: '待审核或已拒绝',
  duplicate: '与已选记忆重复',
  top_k: '超出条数上限',
  superseded_by_end_event: '该断言已被退出证据取代',
  ambiguous_entity: '实体指代不唯一',
};

export const NO_MATCH_LABELS: Record<NoMatchReason, string> = {
  no_entity_match: '问题涉及实体，但未在图谱中找到对应记录（未注入长期记忆）。',
  ambiguous_entity: '命中的实体存在同名或指代歧义，为避免误用未注入长期记忆。',
  no_visible_evidence: '命中实体，但暂无可用于回答该问题的可见证据（未注入长期记忆）。',
  no_candidates: '各检索通道均无候选记忆，本轮未注入长期记忆。',
  below_threshold: '候选记忆相关度低于门槛，本轮零注入（不影响同会话近期消息）。',
  budget_exhausted: '候选记忆超出当前 token 预算，本轮未能注入。',
};

export const QUERY_INTENT_LABELS: Record<QueryIntent, string> = {
  entity_current: '实体当前状态',
  entity_history: '实体历史轨迹',
  preference: '个人偏好查询',
  general: '通用对话',
};

export const SOURCE_CHANNEL_LABELS: Record<SourceChannel, string> = {
  entity_edge: '实体关系直查',
  graph: '图谱关联',
  vector: '向量语义',
  bm25: '词法 BM25',
};

export const LIFECYCLE_META: Record<
  EdgeLifecycleState,
  { label: string; chipClass: string }
> = {
  active: { label: '生效中', chipClass: 'chip-fact' },
  ended: { label: '已结束', chipClass: 'chip-neutral' },
  pending_confirmation: { label: '待确认', chipClass: 'chip-warn' },
  outdated: { label: '已失效', chipClass: 'chip-neutral' },
  rejected: { label: '已拒绝', chipClass: 'chip-warn' },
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

export function formatEpoch(ts: number | null | undefined): string {
  if (ts === null || ts === undefined || !Number.isFinite(ts)) return '未知';
  return new Date(ts).toLocaleString('zh-CN', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
}
