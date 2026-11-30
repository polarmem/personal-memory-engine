<script setup lang="ts">
import { onMounted, ref } from 'vue';
import { Check, History, Plus, Quote, Trash2, X } from 'lucide-vue-next';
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

const CATEGORIES: MemoryCategory[] = [
  'preference',
  'personality_pattern',
  'skill_knowledge',
  'long_term_goal',
  'relationship',
  'life_experience',
  'project',
  'explicit_fact',
];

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
    memories.value = res.memories;
  } catch (err) {
    errorMsg.value = err instanceof ApiError ? err.message : '加载记忆失败';
  } finally {
    loading.value = false;
  }
}

async function inspectMemory(m: MemoryRecord) {
  selected.value = m;
  editContent.value = m.content;
  editImportance.value = m.importance;
  try {
    const detail = await api.getMemoryDetail(m.id);
    selected.value = detail.memory;
    versions.value = detail.versions;
    evidence.value = detail.evidence;
  } catch (err) {
    errorMsg.value = err instanceof ApiError ? err.message : '读取记忆详情失败';
  }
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
    notice.value = `已创建记忆 ${res.memory.id}`;
    await loadMemories();
    await inspectMemory(res.memory);
    emit('telemetry-changed');
  } catch (err) {
    errorMsg.value = err instanceof ApiError ? err.message : '创建失败';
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
    notice.value = `已更新至版本 v${res.memory.version}（历史版本已完整保留）`;
    await loadMemories();
    await inspectMemory(res.memory);
    emit('telemetry-changed');
  } catch (err) {
    errorMsg.value = err instanceof ApiError ? err.message : '更新失败';
  }
}

const reviewingId = ref<string | null>(null);

async function quickReview(m: MemoryRecord, action: 'confirm' | 'reject') {
  if (reviewingId.value) return;
  reviewingId.value = m.id;
  errorMsg.value = '';
  try {
    const res = await api.confirmMemory(m.id, m.version, action);
    notice.value =
      action === 'confirm'
        ? `已确认记忆（v${res.memory.version}）`
        : '已拒绝该候选，将不再注入模型上下文';
    await loadMemories();
    if (selected.value?.id === m.id) {
      await inspectMemory(res.memory);
    }
    emit('telemetry-changed');
  } catch (err) {
    errorMsg.value = err instanceof ApiError ? err.message : '操作失败';
  } finally {
    reviewingId.value = null;
  }
}

async function handleReview(action: 'confirm' | 'reject') {
  if (!selected.value) return;
  await quickReview(selected.value, action);
}

async function handleDelete() {
  if (!selected.value) return;
  try {
    const id = selected.value.id;
    await api.deleteMemory(id, selected.value.version, suppressReextraction.value);
    selected.value = null;
    versions.value = [];
    evidence.value = [];
    notice.value = `记忆 ${id} 已级联删除（已同步清理 FTS5 与向量索引）`;
    await loadMemories();
    emit('telemetry-changed');
  } catch (err) {
    errorMsg.value = err instanceof ApiError ? err.message : '删除失败';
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
    <!-- Filter Bar -->
    <div class="panel" style="margin-bottom: 14px">
      <div class="panel-body filter-row">
        <input
          v-model="searchText"
          class="input"
          style="max-width: 240px"
          :placeholder="tx('关键词过滤…', 'Filter by keyword…')"
          @keyup.enter="loadMemories"
        />
        <select v-model="filterStatus" class="select" style="width: 120px" @change="loadMemories">
          <option value="active">Active</option>
          <option value="superseded">Superseded</option>
          <option value="outdated">Outdated</option>
          <option value="">{{ tx('全部状态', 'All statuses') }}</option>
        </select>
        <select v-model="filterCategory" class="select" style="width: 155px" @change="loadMemories">
          <option value="">{{ tx('全部分类', 'All categories') }}</option>
          <option v-for="c in CATEGORIES" :key="c" :value="c">{{ c }}</option>
        </select>
        <select v-model="filterEpistemic" class="select" style="width: 155px" @change="loadMemories">
          <option value="">{{ tx('全部来源', 'All provenance') }}</option>
          <option value="objective_fact">objective_fact</option>
          <option value="user_statement">user_statement</option>
          <option value="model_inference">model_inference</option>
        </select>
        <select v-model="filterReview" class="select" style="width: 165px" @change="loadMemories">
          <option value="">{{ tx('全部审核状态', 'All review states') }}</option>
          <option value="pending_confirmation">pending_confirmation</option>
          <option value="confirmed">confirmed</option>
          <option value="unreviewed">unreviewed</option>
          <option value="rejected">rejected</option>
        </select>
        <button class="btn" @click="loadMemories">{{ tx('查询', 'Filter') }}</button>
        <button class="btn btn-primary" style="margin-left: auto" @click="showCreate = !showCreate">
          <Plus :size="14" /> {{ tx('新增记忆', 'New Memory') }}
        </button>
      </div>
    </div>

    <div v-if="notice" class="alert-banner alert-ok" style="margin-bottom: 12px">{{ notice }}</div>
    <div v-if="errorMsg" class="alert-banner alert-warn" style="margin-bottom: 12px">{{ errorMsg }}</div>

    <!-- Inline Create Panel -->
    <div v-if="showCreate" class="panel" style="margin-bottom: 14px">
      <div class="panel-header">
        <span class="panel-title">手动写入记忆</span>
        <button class="btn btn-ghost btn-sm" @click="showCreate = false"><X :size="14" /></button>
      </div>
      <div class="panel-body create-grid">
        <textarea v-model="newContent" class="textarea" placeholder="输入清晰、原子化的个人事实或偏好…" />
        <div class="create-controls">
          <select v-model="newCategory" class="select">
            <option v-for="c in CATEGORIES" :key="c" :value="c">{{ c }}</option>
          </select>
          <input v-model="newCanonicalKey" class="input mono" placeholder="canonical_key (如 preference.drink)" />
          <label style="display: flex; align-items: center; gap: 6px; font-size: 12px">
            <input v-model="newSingleValued" type="checkbox" /> 单值槽位（更新时自动替代旧值）
          </label>
          <label class="mono" style="font-size: 12px">
            Importance: {{ newImportance }}
            <input v-model.number="newImportance" type="range" min="0.1" max="1" step="0.05" style="width: 100%" />
          </label>
          <button class="btn btn-primary" :disabled="!newContent.trim()" @click="handleCreate">保存记忆</button>
        </div>
      </div>
    </div>

    <!-- Master-Detail Layout -->
    <div class="master-detail">
      <div class="panel" style="overflow-x: auto">
        <table class="data-table">
          <thead>
            <tr>
              <th>{{ tx('记忆内容', 'Memory Content') }}</th>
              <th>{{ tx('分类', 'Category') }}</th>
              <th>{{ tx('来源 / 审核', 'Provenance / Review') }}</th>
              <th class="mono">Conf / Imp</th>
              <th class="mono">Ver</th>
            </tr>
          </thead>
          <tbody>
            <tr
              v-for="m in memories"
              :key="m.id"
              style="cursor: pointer"
              :style="selected?.id === m.id ? 'background: var(--accent-soft)' : ''"
              @click="inspectMemory(m)"
            >
              <td>
                <div style="font-weight: 500; overflow-wrap: anywhere">{{ m.content || '(deleted)' }}</div>
                <div v-if="m.canonicalKey" class="mono" style="font-size: 11px; color: var(--ink-muted); word-break: break-all">
                  key={{ m.canonicalKey }}
                </div>
              </td>
              <td><span class="chip chip-neutral">{{ m.category }}</span></td>
              <td>
                <div style="display: flex; flex-wrap: wrap; gap: 4px; align-items: center">
                  <span class="chip" :class="provenanceClass(m.epistemicType)">{{ m.epistemicType }}</span>
                  <template v-if="m.reviewStatus === 'pending_confirmation'">
                    <span class="chip chip-warn">{{ tx('待确认', 'Pending') }}</span>
                    <button
                      class="btn btn-sm btn-primary"
                      style="padding: 2px 7px; font-size: 11px"
                      :disabled="reviewingId === m.id"
                      @click.stop="quickReview(m, 'confirm')"
                    >
                      {{ tx('确认', 'Confirm') }}
                    </button>
                    <button
                      class="btn btn-sm"
                      style="padding: 2px 7px; font-size: 11px"
                      :disabled="reviewingId === m.id"
                      @click.stop="quickReview(m, 'reject')"
                    >
                      {{ tx('拒绝', 'Reject') }}
                    </button>
                  </template>
                  <span v-else-if="m.status !== 'active'" class="chip chip-neutral">{{ m.status }}</span>
                </div>
              </td>
              <td class="mono">{{ m.confidence.toFixed(2) }} / {{ m.importance.toFixed(2) }}</td>
              <td class="mono">v{{ m.version }}</td>
            </tr>
            <tr v-if="!loading && memories.length === 0">
              <td colspan="5" style="text-align: center; color: var(--ink-muted); padding: 24px">
                暂无符合条件的记忆记录。
              </td>
            </tr>
          </tbody>
        </table>
      </div>

      <!-- Detail Inspector -->
      <div class="panel detail-sticky">
        <div class="panel-header">
          <span class="panel-title">{{ tx('记忆溯源与版本详情', 'Provenance & Version Detail') }}</span>
          <span v-if="selected" class="mono" style="font-size: 11px; color: var(--ink-muted)">{{ selected.id }}</span>
        </div>
        <div v-if="!selected" class="panel-body" style="color: var(--ink-muted); font-size: 12.5px">
          {{ tx('点击左侧任意一条记忆，查看原始证据引用、历史版本演变、执行编辑、确认推断或级联删除。', 'Select any memory on the left to inspect raw evidence spans, version history, edit, confirm, or cascade delete.') }}
        </div>
        <div v-else class="panel-body" style="display: flex; flex-direction: column; gap: 14px">
          <div style="display: flex; flex-wrap: wrap; gap: 6px">
            <span class="chip" :class="provenanceClass(selected.epistemicType)">{{ selected.epistemicType }}</span>
            <span class="chip" :class="selected.reviewStatus === 'pending_confirmation' ? 'chip-warn' : 'chip-neutral'">
              review={{ selected.reviewStatus }}
            </span>
            <span class="chip chip-neutral">status={{ selected.status }}</span>
            <span class="chip chip-neutral">v{{ selected.version }}</span>
          </div>

          <div v-if="selected.reviewStatus === 'pending_confirmation'" style="display: flex; gap: 8px">
            <button class="btn btn-primary btn-sm" @click="handleReview('confirm')">
              <Check :size="13" /> {{ tx('确认该推断', 'Confirm Memory') }}
            </button>
            <button class="btn btn-danger btn-sm" @click="handleReview('reject')">
              <X :size="13" /> {{ tx('拒绝并隔离', 'Reject & Quarantine') }}
            </button>
          </div>

          <div v-if="selected.status !== 'deleted'" style="display: flex; flex-direction: column; gap: 8px">
            <textarea v-model="editContent" class="textarea" rows="3" />
            <div style="display: flex; align-items: center; justify-content: space-between; gap: 10px">
              <label class="mono" style="font-size: 11.5px">
                Importance: {{ editImportance.toFixed(2) }}
                <input v-model.number="editImportance" type="range" min="0" max="1" step="0.05" />
              </label>
              <button class="btn btn-primary btn-sm" @click="handleSaveEdit">{{ tx('保存新版本', 'Save New Version') }}</button>
            </div>
          </div>

          <!-- Original Evidence -->
          <div>
            <div class="sub-head"><Quote :size="13" /> {{ tx('原始证据追溯', 'Raw Evidence Provenance') }} ({{ evidence.length }})</div>
            <div v-if="evidence.length === 0" class="muted-note">{{ tx('手动写入记忆（无关联对话原文）。', 'Manually created memory (no linked dialogue span).') }}</div>
            <div v-for="ev in evidence" :key="ev.episodeId + ev.memoryVersion" class="evidence-box">
              <div class="mono" style="font-size: 11px; color: var(--ink-muted)">
                v{{ ev.memoryVersion }} · episode={{ ev.episodeId }} · span [{{ ev.charStart }}, {{ ev.charEnd }}]
              </div>
              <blockquote class="quote-text">“{{ ev.quote }}”</blockquote>
            </div>
          </div>

          <!-- Version History -->
          <div>
            <div class="sub-head"><History :size="13" /> {{ tx('历史版本', 'Version History') }} ({{ versions.length }})</div>
            <div v-for="v in versions" :key="v.version" class="ver-row">
              <span class="chip chip-neutral">v{{ v.version }}</span>
              <span style="flex: 1">{{ v.snapshot.content || '(deleted)' }}</span>
              <span class="mono" style="font-size: 11px; color: var(--ink-muted)">
                {{ new Date(v.createdAt).toLocaleString(locale === 'en' ? 'en-US' : 'zh-CN') }}
              </span>
            </div>
          </div>

          <!-- Cascade Delete -->
          <div v-if="selected.status !== 'deleted'" class="danger-zone">
            <label style="display: flex; align-items: center; gap: 6px; font-size: 12px">
              <input v-model="suppressReextraction" type="checkbox" /> {{ tx('写入墓碑以阻止从历史对话再次提取（遗忘模式）', 'Write suppression tombstone to prevent re-extraction') }}
            </label>
            <button class="btn btn-danger btn-sm" @click="handleDelete">
              <Trash2 :size="13" /> {{ tx('级联删除该记忆', 'Cascade Delete Memory') }}
            </button>
          </div>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.filter-row {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  align-items: center;
}

.create-grid {
  display: grid;
  grid-template-columns: 1fr 260px;
  gap: 12px;
}

.create-controls {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.master-detail {
  display: grid;
  grid-template-columns: minmax(0, 1.35fr) minmax(320px, 1fr);
  gap: 14px;
  align-items: start;
}

.detail-sticky {
  position: sticky;
  top: 16px;
  max-height: calc(100vh - 88px);
  overflow-y: auto;
}

.sub-head {
  font-size: 12px;
  font-weight: 600;
  color: var(--ink-secondary);
  margin-bottom: 6px;
  display: flex;
  align-items: center;
  gap: 5px;
}

.evidence-box {
  background: var(--bg-recessed);
  border-radius: var(--radius-sm);
  padding: 8px 10px;
  margin-bottom: 6px;
}

.quote-text {
  margin: 4px 0 0;
  padding-left: 8px;
  border-left: 2px solid var(--accent);
  font-size: 12.5px;
}

.ver-row {
  display: flex;
  align-items: baseline;
  gap: 8px;
  padding: 5px 0;
  border-bottom: 1px solid var(--border-subtle);
  font-size: 12px;
}

.danger-zone {
  padding-top: 10px;
  border-top: 1px solid var(--border-subtle);
  display: flex;
  flex-direction: column;
  gap: 8px;
  align-items: flex-start;
}

.muted-note {
  font-size: 12px;
  color: var(--ink-muted);
}

@media (max-width: 960px) {
  .master-detail,
  .create-grid {
    grid-template-columns: 1fr;
  }

  .detail-sticky {
    position: static;
    max-height: none;
  }
}
</style>
