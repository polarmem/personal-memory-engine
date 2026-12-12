<script setup lang="ts">
import { onMounted, ref } from 'vue';
import { Play, RefreshCw, ListChecks, History, Moon, Check } from 'lucide-vue-next';
import type { ConsolidationRunRecord, MemoryRecord } from '@pme/shared';
import { api, ApiError } from '../api/client';

import { useI18n } from '../utils/i18n';
import { statusLabel, category } from '../utils/labels';

const { tx, locale } = useI18n();
const countLabels: Record<string, [string, string]> = {
  sessionsSummarized:['会话摘要','Summaries'], outdatedMarked:['标记过时','Outdated'],
  duplicatesMerged:['合并重复','Merged'], conflictsFlagged:['冲突','Conflicts'],
  importanceAdjusted:['重要性调整','Reweighted'], patternsProposed:['规律提议','Proposals'], outboxFlushed:['已同步','Synced'],
};
function countName(key: string) {
  const pair = Object.hasOwn(countLabels,key) ? countLabels[key] : undefined;
  return pair ? tx(...pair) : key;
}
const loading = ref(true);
const reviewing = ref(false);
const emit = defineEmits<{ (e: 'telemetry-changed'): void }>();

const runs = ref<ConsolidationRunRecord[]>([]);
const pendingMemories = ref<MemoryRecord[]>([]);
const dryRun = ref(false);
const running = ref(false);
const latest = ref<ConsolidationRunRecord>();
const wasPreview = ref(false);
const errorMsg = ref('');

async function loadAll() {
  loading.value = true;
  errorMsg.value = '';
  try {
    const [r, p] = await Promise.all([
      api.listConsolidationRuns(),
      api.listMemories({ reviewStatus: 'pending_confirmation' }),
    ]);
    runs.value = r.runs;
    pendingMemories.value = p.memories;
  } catch (err) {
    errorMsg.value = err instanceof ApiError ? err.message : tx('加载巩固记录失败。','Could not load runs.');
  } finally {
    loading.value = false;
  }
}

async function runConsolidation() {
  if (loading.value || running.value || reviewing.value) return;
  running.value = true;
  errorMsg.value = '';
  latest.value = undefined;
  wasPreview.value = dryRun.value;
  try {
    const res = await api.triggerConsolidation(dryRun.value);
    latest.value = res.run;
    await loadAll();
    emit('telemetry-changed');
  } catch (err) {
    errorMsg.value = err instanceof ApiError ? err.message : tx('记忆巩固失败。','Consolidation failed.');
  } finally {
    running.value = false;
  }
}

async function reviewPending(m: MemoryRecord, action: 'confirm' | 'reject') {
  if (reviewing.value || running.value || loading.value) return;
  reviewing.value = true;
  errorMsg.value = '';
  try {
    await api.confirmMemory(m.id, m.version, action);
    await loadAll();
    emit('telemetry-changed');
  } catch (err) {
    errorMsg.value = err instanceof ApiError ? err.message : tx('操作失败，请重试。','Could not save your review.');
  } finally {
    reviewing.value = false;
  }
}

onMounted(loadAll);
</script>

<template>
  <div class="page-pad consolidation">
    <section class="panel panel-body stack">
      <h2 class="panel-title"><Moon :size="17" />{{ tx('整理长期记忆','Consolidate memories') }}</h2>
      <p>{{ tx('汇总会话，合并重复内容，标记冲突或过时的记忆，并调整重要性。新推断会留给你确认，原始证据不会被改写。','Summarize sessions, merge duplicates, flag conflicts or stale memories and update importance. Review new inferences before accepting them. Original evidence stays intact.') }}</p>
      <div class="row between">
        <label class="check"><input v-model="dryRun" type="checkbox" :disabled="running" />{{ tx('仅预览，不更改记忆','Preview without changing memories') }}</label>
        <button class="btn btn-primary" :disabled="running || reviewing || loading" @click="runConsolidation">
          <Play :size="14" />{{ running ? tx('整理中…','Working…') : dryRun ? tx('预览结果','Preview') : tx('开始整理','Consolidate') }}
        </button>
      </div>
      <div v-if="latest" class="alert-banner" :class="latest.status === 'failed' ? 'alert-warn' : 'alert-ok'" role="status">
        {{ wasPreview ? tx('预览','Preview') : tx('本次整理','Last run') }} · {{ latest.durationMs ?? 0 }} ms
        <div class="row counts"><span v-for="(n,key) in latest.counts" :key="key">{{ countName(String(key)) }} {{ n }}</span></div>
      </div>
    </section>
    <div v-if="errorMsg" role="alert" class="alert-banner alert-warn">{{ errorMsg }}</div>
    <section class="panel">
      <div class="panel-header">
        <h2 class="panel-title"><ListChecks :size="18"/>{{ tx('待你确认','Needs review') }}<span class="chip chip-neutral">{{ pendingMemories.length }}</span></h2>
        <button class="btn btn-sm btn-ghost" :disabled="loading || reviewing || running" @click="loadAll"><RefreshCw :size="14"/>{{ tx('刷新','Refresh') }}</button>
      </div>
      <div v-if="loading" role="status" class="empty-state">{{ tx('正在加载…','Loading…') }}</div>
      <div v-else-if="!pendingMemories.length && !errorMsg" class="empty-state"><Check :size="20"/>{{ tx('暂无待确认的推断或冲突。','No inferences or conflicts to review.') }}</div>
      <div v-for="m in pendingMemories" :key="m.id" class="pending-row row between">
        <div class="pending-text">
          <div class="row">
            <span class="chip chip-infer">{{ statusLabel(m.epistemicType) }}</span>
            <span class="chip chip-neutral">{{ category(m.category) }}</span>
            <span class="chip chip-warn">{{ tx('敏感度','Sensitivity') }} {{ m.sensitivity }}</span>
          </div>
          <p>{{ m.content }}</p>
        </div>
        <div class="row">
          <button class="btn btn-primary btn-sm" :disabled="reviewing || running || loading" @click="reviewPending(m,'confirm')">{{ tx('确认','Confirm') }}</button>
          <button class="btn btn-danger btn-sm" :disabled="reviewing || running || loading" @click="reviewPending(m,'reject')">{{ tx('拒绝','Reject') }}</button>
        </div>
      </div>
    </section>
    <section class="panel">
      <div class="panel-header"><h2 class="panel-title"><History :size="17"/>{{ tx('运行历史','Run history') }}</h2></div>
      <div v-if="!runs.length" class="empty-state">{{ loading ? tx('正在加载…','Loading…') : errorMsg ? '—' : tx('暂无运行记录。','No runs yet.') }}</div>
      <details v-for="r in runs" :key="r.id">
        <summary>
          <time>{{ new Date(r.startedAt).toLocaleString(locale === 'zh' ? 'zh-CN' : 'en-US') }}</time>
          <span class="chip" :class="r.status === 'completed' ? 'chip-fact' : r.status === 'failed' ? 'chip-warn' : 'chip-stmt'">{{ r.status === 'completed' ? tx('已完成','Completed') : r.status === 'failed' ? tx('失败','Failed') : tx('运行中','Running') }}</span>
          <span v-if="r.durationMs != null" class="muted">{{ r.durationMs }} ms</span>
        </summary>
        <div class="run-info">
          <div class="row"><span v-for="(n,key) in r.counts" :key="key" class="chip chip-neutral">{{ countName(String(key)) }} <b>{{ n }}</b></span></div>
          <div class="muted mono">ID · {{ r.id }}</div>
        </div>
      </details>
    </section>
  </div>
</template>
<style scoped>
.consolidation { max-width:1120px }
.panel-body p { color:var(--ink-secondary); max-width:75ch }
.counts,.pending-text p { margin-top:8px }
.pending-row,details { padding:16px 20px }
.pending-row+.pending-row,details+details { border-top:1px solid var(--border-subtle) }
.pending-text { flex:1 1 390px; min-width:0 }
summary { font-size:13px; color:var(--ink-secondary); font-variant-numeric:tabular-nums }
summary time { color:var(--ink-primary); margin:0 16px 0 6px }
summary .muted { float:right }
.run-info { padding:12px 0 0 18px }
.run-info .mono { margin-top:12px; font-size:12px }
@media(max-width:600px) {
  .pending-row,details { padding:14px }
  summary .muted { float:none; display:block; margin-left:18px }
}
</style>
