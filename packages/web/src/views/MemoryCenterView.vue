<script setup lang="ts">
import { nextTick, onMounted, ref } from 'vue';
import { Check, History, Plus, Quote, Trash2, X, Search, BookOpen, Fingerprint } from 'lucide-vue-next';
import type {
  Episode,
  MemoryCategory,
  MemoryEvidenceRecord,
  MemoryRecord,
  MemoryVersionRecord,
} from '@pme/shared';
import { api, ApiError } from '../api/client';
import { useI18n } from '../utils/i18n';

const { locale, tx } = useI18n();

const emit = defineEmits<{ (e: 'telemetry-changed'): void }>();

import { category, categories, statusLabel } from '../utils/labels';
const detail = ref<HTMLElement>();
const detailLoading = ref(false);
const actions = ref(false);
let lookup = 0;
let detailLookup = 0;
const labelGroups = {
  status: ['active', 'superseded', 'outdated'],
  provenance: ['objective_fact', 'user_statement', 'model_inference'],
  review: ['pending_confirmation', 'confirmed', 'unreviewed', 'rejected'],
};

const memories = ref<MemoryRecord[]>([]);
const filterStatus = ref('active');
const filterCategory = ref('');
const filterEpistemic = ref('');
const filterReview = ref('');
const searchText = ref('');
const loading = ref(false);
const notice = ref('');
const errorMsg = ref('');

const selected = ref<MemoryRecord | null>(null);
const versions = ref<MemoryVersionRecord[]>([]);
const evidence = ref<Array<MemoryEvidenceRecord & { episode?: Episode }>>([]);
const editContent = ref('');
const editImportance = ref(0.7);
const suppressReextraction = ref(true);

// Create form
const showCreate = ref(false);
const newContent = ref('');
const newCategory = ref<MemoryCategory>('preference');
const newCanonicalKey = ref('');
const newSingleValued = ref(false);
const newImportance = ref(0.75);

async function loadMemories() {
  const seq = ++lookup;
  loading.value = true;
  errorMsg.value = '';
  try {
    const res = await api.listMemories({
      status: filterStatus.value || undefined,
      category: filterCategory.value || undefined,
      epistemicType: filterEpistemic.value || undefined,
      reviewStatus: filterReview.value || undefined,
      q: searchText.value.trim() || undefined,
    });
    if (seq === lookup) memories.value = res.memories;
  } catch (err) {
    if (seq === lookup) errorMsg.value = err instanceof ApiError ? err.message : tx('加载记忆失败','Could not load memories');
  } finally {
    if (seq === lookup) loading.value = false;
  }
}

function closeDetail() {
  detailLookup++;
  selected.value = null;
  versions.value = [];
  evidence.value = [];
  detailLoading.value = false;
}

async function inspectMemory(m: MemoryRecord) {
  const seq = ++detailLookup;
  errorMsg.value = '';
  detailLoading.value = true;
  selected.value = m;
  versions.value = [];
  evidence.value = [];
  try {
    await nextTick();
    if (window.matchMedia('(max-width: 1050px)').matches) detail.value?.scrollIntoView({ block: 'start' });
    const data = await api.getMemoryDetail(m.id);
    if (seq !== detailLookup) return;
    selected.value = data.memory;
    editContent.value = data.memory.content;
    editImportance.value = data.memory.importance;
    versions.value = data.versions;
    evidence.value = data.evidence;
  } catch (err) {
    if (seq !== detailLookup) return;
    closeDetail();
    errorMsg.value = err instanceof ApiError ? err.message : tx('读取记忆详情失败','Could not load details.');
  } finally {
    if (seq === detailLookup) detailLoading.value = false;
  }
}

async function protect(fn: () => Promise<void>) {
  if (actions.value || reviewingId.value) return;
  actions.value = true;
  notice.value = '';
  try { await fn(); } finally { actions.value = false; }
}

async function handleCreate() {
  errorMsg.value = '';
  try {
    const res = await api.createMemory({
      content: newContent.value.trim(),
      category: newCategory.value,
      canonicalKey: newCanonicalKey.value.trim() || null,
      singleValued: newSingleValued.value,
      importance: newImportance.value,
    });
    showCreate.value = false;
    newContent.value = '';
    newCanonicalKey.value = '';
    notice.value = tx('已创建记忆','Memory created');
    await loadMemories();
    await inspectMemory(res.memory);
    emit('telemetry-changed');
  } catch (err) {
    errorMsg.value = err instanceof ApiError ? err.message : tx('创建失败','Could not create memory');
  }
}

async function handleSaveEdit() {
  if (!selected.value) return;
  errorMsg.value = '';
  try {
    const res = await api.updateMemory(selected.value.id, {
      expectedVersion: selected.value.version,
      content: editContent.value.trim(),
      importance: editImportance.value,
    });
    notice.value = tx('已保存新版本 v', 'Saved version ') + res.memory.version;
    await loadMemories();
    await inspectMemory(res.memory);
    emit('telemetry-changed');
  } catch (err) {
    errorMsg.value = err instanceof ApiError ? err.message : tx('更新失败','Update failed');
  }
}

const reviewingId = ref<string | null>(null);

async function quickReview(m: MemoryRecord, action: 'confirm' | 'reject') {
  if (reviewingId.value) return;
  reviewingId.value = m.id;
  errorMsg.value = '';
  try {
    const res = await api.confirmMemory(m.id, m.version, action);
    notice.value = action === 'confirm' ? tx('已确认','Confirmed') : tx('已拒绝，不再用于对话。','Rejected. Excluded from future chats.');
    await loadMemories();
    if (selected.value?.id === m.id) {
      await inspectMemory(res.memory);
    }
    emit('telemetry-changed');
  } catch (err) {
    errorMsg.value = err instanceof ApiError ? err.message : tx('操作失败','Review failed');
  } finally {
    reviewingId.value = null;
  }
}

async function handleReview(action: 'confirm' | 'reject') {
  if (!selected.value) return;
  await quickReview(selected.value, action);
}

async function handleDelete() {
  if (!selected.value || !window.confirm(tx('删除这条记忆及所有版本的正文？原始对话和已下载的备份仍会保留。','Erase this memory and all versions of its text? Original conversations and downloaded backups are retained.'))) return;
  try {
    const id = selected.value.id;
    await api.deleteMemory(id, selected.value.version, suppressReextraction.value);
    selected.value = null;
    versions.value = [];
    evidence.value = [];
    notice.value = tx('已删除记忆。','Memory deleted.');
    await loadMemories();
    emit('telemetry-changed');
  } catch (err) {
    errorMsg.value = err instanceof ApiError ? err.message : tx('删除失败','Delete failed');
  }
}

function provenanceClass(t: string) {
  if (t === 'objective_fact') return 'chip-fact';
  if (t === 'user_statement') return 'chip-stmt';
  return 'chip-infer';
}

onMounted(loadMemories);
</script>

<template>
  <div class="page-pad">
    <div class="row between">
      <form class="toolbar search" @submit.prevent="loadMemories">
        <input v-model="searchText" type="search" class="input" :aria-label="tx('关键词','Keyword')" :placeholder="tx('搜索记忆…','Search memories…')"/>
        <button class="btn"><Search :size="16" />{{ tx('搜索','Search') }}</button>
      </form>
      <button class="btn btn-primary" :aria-expanded="showCreate" @click="showCreate = !showCreate"><Plus :size="16"/>{{ tx('新增记忆','New memory') }}</button>
    </div>
    <div class="filters">
      <select v-model="filterStatus" class="select" :aria-label="tx('状态','Status')" @change="loadMemories">
        <option value="">{{ tx('全部状态','All statuses') }}</option>
        <option v-for="v in labelGroups.status" :key="v" :value="v">{{ statusLabel(v) }}</option>
      </select>
      <select v-model="filterCategory" class="select" :aria-label="tx('分类','Category')" @change="loadMemories">
        <option value="">{{ tx('全部分类','All categories') }}</option>
        <option v-for="c in categories" :key="c" :value="c">{{ category(c) }}</option>
      </select>
      <select v-model="filterEpistemic" class="select" :aria-label="tx('来源','Provenance')" @change="loadMemories">
        <option value="">{{ tx('全部来源','All provenance') }}</option>
        <option v-for="v in labelGroups.provenance" :key="v" :value="v">{{ statusLabel(v) }}</option>
      </select>
      <select v-model="filterReview" class="select" :aria-label="tx('审核','Review')" @change="loadMemories">
        <option value="">{{ tx('所有审核状态','All review states') }}</option>
        <option v-for="v in labelGroups.review" :key="v" :value="v">{{ statusLabel(v) }}</option>
      </select>
    </div>
    <div v-if="errorMsg" class="alert-banner alert-warn" role="alert">{{ errorMsg }}</div>
    <div v-if="notice" class="alert-banner alert-ok" role="status">{{ notice }}</div>
    <section v-if="showCreate" class="panel">
      <div class="panel-header">
        <h2 class="panel-title">{{ tx('手动添加','Add a memory') }}</h2>
        <button class="btn btn-ghost btn-sm" :aria-label="tx('关闭','Close')" @click="showCreate = false"><X :size="17"/></button>
      </div>
      <form class="panel-body create-grid" @submit.prevent="protect(handleCreate)">
        <textarea v-model="newContent" required class="textarea" :aria-label="tx('新记忆','New memory')" :placeholder="tx('写下一件希望记住的事…','Write something to remember…')"/>
        <div class="stack">
          <select v-model="newCategory" class="select" :aria-label="tx('新记忆分类','New category')">
            <option v-for="c in categories" :key="c" :value="c">{{ category(c) }}</option>
          </select>
          <input v-model="newCanonicalKey" class="input" :aria-label="tx('规范键','Canonical key')" :placeholder="tx('规范键（可选），如 preference.drink','Canonical key (optional)')" />
          <label class="check"><input v-model="newSingleValued" type="checkbox">{{ tx('单值：新记录覆盖旧值','Replace the previous value') }}</label>
          <label class="field">{{ tx('重要性','Importance') }} · {{ newImportance }}<input v-model.number="newImportance" type="range" min="0.1" max="1" step="0.05"/></label>
          <button class="btn btn-primary" :disabled="actions || !newContent.trim()">{{ tx('保存记忆','Save memory') }}</button>
        </div>
      </form>
    </section>
    <div class="master-detail">
      <div class="panel">
        <div class="panel-header">
          <h2 class="panel-title"><BookOpen :size="17"/>{{ tx('记忆条目','Entries') }}</h2>
          <span class="muted">{{ loading ? tx('正在查找…','Searching…') : tx('当前显示 ','Showing ') + memories.length }}</span>
        </div>
        <div v-if="!loading && !memories.length && !errorMsg" class="empty-state">{{ tx('没有符合条件的记忆。','No matching memories.') }}</div>
        <article v-for="m in memories" :key="m.id" class="memory-item" :class="{ active:selected?.id===m.id }">
          <button class="memory-entry" :disabled="actions" :aria-pressed="selected?.id===m.id" @click="inspectMemory(m)">
            <span class="row">
              <span class="domain">{{ category(m.category) }}</span>
              <span class="chip" :class="provenanceClass(m.epistemicType)">{{ statusLabel(m.epistemicType) }}</span>
              <span v-if="m.status !== 'active'" class="chip chip-neutral">{{ statusLabel(m.status) }}</span>
              <span class="version mono">v{{ m.version }}</span>
            </span>
            <span class="memory-copy">{{ m.content || tx('（已删除）','(deleted)') }}</span>
            <span class="row meta">
              <span>{{ tx('置信度','Confidence') }} {{ m.confidence.toFixed(2) }}</span>
              <span>{{ tx('重要性','Importance') }} {{ m.importance.toFixed(2) }}</span>
              <span v-if="m.canonicalKey" class="mono">{{ m.canonicalKey }}</span>
            </span>
          </button>
          <div v-if="m.reviewStatus === 'pending_confirmation'" class="row review-row">
            <span class="chip chip-infer">{{ tx('待确认','Pending') }}</span>
            <button class="btn btn-sm btn-primary" :disabled="!!reviewingId || actions" @click="quickReview(m,'confirm')">{{ tx('确认','Confirm') }}</button>
            <button class="btn btn-sm" :disabled="!!reviewingId || actions" @click="quickReview(m,'reject')">{{ tx('拒绝','Reject') }}</button>
          </div>
        </article>
      </div>
      <section class="panel detail-sticky" ref="detail" :class="{ selected:!!selected }">
        <div class="panel-header">
          <h2 class="panel-title"><Fingerprint :size="18"/>{{ tx('记忆溯源','Provenance') }}</h2>
          <button v-if="selected" class="btn btn-ghost btn-sm" :aria-label="tx('关闭详情','Close details')" @click="closeDetail"><X :size="16" /></button>
        </div>
        <div v-if="!selected" class="empty-state">
          <Quote :size="24" />{{ tx('选择一条记忆，查看原话与版本变化。','Choose an entry to see its evidence and history.') }}
        </div>
        <div v-else-if="detailLoading" role="status" class="empty-state">{{ tx('正在读取…','Loading…') }}</div>
        <div v-else class="panel-body stack">
          <div class="row">
            <span class="chip" :class="provenanceClass(selected.epistemicType)">{{ statusLabel(selected.epistemicType) }}</span>
            <span class="chip chip-neutral">{{ statusLabel(selected.reviewStatus) }}</span>
            <span class="chip chip-neutral">{{ statusLabel(selected.status) }}</span>
            <span class="version mono">v{{ selected.version }}</span>
          </div>
          <p class="muted mono">{{ selected.id }}</p>
          <div v-if="selected.reviewStatus === 'pending_confirmation'" class="row">
            <button class="btn btn-primary btn-sm" :disabled="actions || !!reviewingId" @click="handleReview('confirm')"><Check :size="14"/>{{ tx('确认','Confirm') }}</button>
            <button class="btn btn-danger btn-sm" :disabled="actions || !!reviewingId" @click="handleReview('reject')"><X :size="14"/>{{ tx('拒绝并隔离','Reject & isolate') }}</button>
          </div>
          <div v-if="selected.status !== 'deleted'" class="stack">
            <textarea class="textarea" v-model="editContent" rows="3" :aria-label="tx('修改内容','Edit memory')"/>
            <div class="row between">
              <label class="field">{{ tx('重要性','Importance') }} · {{ editImportance.toFixed(2) }}
                <input v-model.number="editImportance" type="range" min="0" max="1" step="0.05"/>
              </label>
              <button class="btn btn-primary btn-sm" :disabled="actions || !editContent.trim()" @click="protect(handleSaveEdit)">{{ tx('保存新版本','Save version') }}</button>
            </div>
          </div>
          <h3 class="row"><Quote :size="15"/>{{ tx('原话证据','Source excerpts') }} · {{ evidence.length }}</h3>
          <p v-if="!evidence.length" class="muted">{{ tx('暂无关联原文。','No source excerpts.') }}</p>
          <blockquote v-for="ev in evidence" :key="ev.episodeId + ev.memoryVersion + ev.charStart" class="evidence-box">
            {{ ev.quote }}
            <footer class="muted mono">v{{ ev.memoryVersion }} · {{ ev.episodeId }} · [{{ ev.charStart }}, {{ ev.charEnd }}]</footer>
          </blockquote>
          <h3 class="row"><History :size="15"/>{{ tx('版本记录','Version history') }} · {{ versions.length }}</h3>
          <div class="ver-row" v-for="v in versions" :key="v.version">
            <span class="chip chip-neutral">v{{ v.version }}</span>
            <div>{{ v.snapshot.content || tx('已删除','Deleted') }}<p class="muted">{{ new Date(v.createdAt).toLocaleString(locale==='en'?'en-US':'zh-CN') }}</p></div>
          </div>
          <div v-if="selected.status!=='deleted'" class="stack danger-zone">
            <label class="check"><input type="checkbox" v-model="suppressReextraction" />{{ tx('阻止从历史对话再次提取','Prevent re-extraction from history') }}</label>
            <button class="btn btn-danger btn-sm" :disabled="actions" @click="protect(handleDelete)"><Trash2 :size="14"/>{{ tx('级联删除记忆','Cascade delete memory') }}</button>
          </div>
        </div>
      </section>
    </div>
  </div>
</template>
<style scoped>
.search { flex:1; max-width:490px }
.search .btn { flex:none }
.filters { display:grid; gap:10px; grid-template-columns:repeat(4,minmax(0,1fr)); max-width:820px }
.master-detail,.create-grid { display:grid; grid-template-columns:minmax(0,1.4fr) minmax(330px,1fr); gap:18px }
.master-detail { align-items:start }
.memory-item:first-of-type { border-radius:0 }
.memory-item:last-of-type { border-radius:0 0 var(--radius-md) var(--radius-md) }
.memory-item+.memory-item { border-top:1px solid var(--border-subtle) }
.memory-item:hover { background:var(--bg-recessed) }
.memory-item.active { background:var(--accent-soft); box-shadow:inset 3px 0 var(--accent) }
.memory-entry { display:grid; grid-template-columns:minmax(0,1fr); gap:8px; text-align:left; background:none; border:0; width:100%; padding:18px 20px }
.memory-entry:focus-visible { outline-offset:-3px }
.domain { font-size:13px; font-weight:600; color:var(--accent) }
.version,.meta { color:var(--ink-secondary); font-size:12px; font-variant-numeric:tabular-nums }
.version { margin-left:auto }
.meta { gap:3px 14px }
.memory-copy { font-size:15px; line-height:1.75; white-space:pre-wrap; overflow-wrap:anywhere }
.review-row { padding:0 20px 16px }
.detail-sticky { position:sticky; top:16px; max-height:calc(100dvh - 100px); overflow:auto }
.detail-sticky h3 { font-size:14px; font-weight:600; margin-top:8px }
.evidence-box { margin:0; padding:14px; background:var(--bg-recessed); border-left:2px solid var(--accent); border-radius:0 8px 8px 0; white-space:pre-wrap }
.evidence-box footer { margin-top:8px; font-size:12px }
.ver-row { display:grid; grid-template-columns:auto minmax(0,1fr); gap:10px }
.danger-zone { border-top:1px solid var(--border-subtle); padding-top:16px; align-items:start }
@media (max-width:1050px) {
  .master-detail,.create-grid { grid-template-columns:minmax(0,1fr) }
  .detail-sticky { display:none; position:static; max-height:initial }
  .detail-sticky.selected { display:block; grid-row:1; scroll-margin-top:14px }
}
@media (max-width:640px) {
  .filters { grid-template-columns:repeat(2,minmax(0,1fr)); gap:8px }
  .search { flex-basis:100%; max-width:none }
  .memory-entry { padding:15px }
}
</style>
