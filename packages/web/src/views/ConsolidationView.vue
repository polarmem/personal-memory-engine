<script setup lang="ts">
import { onMounted, ref } from 'vue';
import { Play, RefreshCw } from 'lucide-vue-next';
import type { ConsolidationRunRecord, MemoryRecord } from '@pme/shared';
import { api, ApiError } from '../api/client';

const emit = defineEmits<{ (e: 'telemetry-changed'): void }>();

const runs = ref<ConsolidationRunRecord[]>([]);
const pendingMemories = ref<MemoryRecord[]>([]);
const dryRun = ref(false);
const running = ref(false);
const notice = ref('');
const errorMsg = ref('');

async function loadAll() {
  try {
    const [r, p] = await Promise.all([
      api.listConsolidationRuns(),
      api.listMemories({ reviewStatus: 'pending_confirmation' }),
    ]);
    runs.value = r.runs;
    pendingMemories.value = p.memories;
  } catch (err) {
    errorMsg.value = err instanceof ApiError ? err.message : '加载巩固记录失败';
  }
}

async function runConsolidation() {
  running.value = true;
  errorMsg.value = '';
  notice.value = '';
  try {
    const res = await api.triggerConsolidation(dryRun.value);
    notice.value = `${dryRun.value ? '[Dry-Run] ' : ''}巩固完成：${JSON.stringify(res.run.counts)} (${res.run.durationMs ?? 0} ms)`;
    await loadAll();
    emit('telemetry-changed');
  } catch (err) {
    errorMsg.value = err instanceof ApiError ? err.message : '执行记忆巩固失败';
  } finally {
    running.value = false;
  }
}

async function reviewPending(m: MemoryRecord, action: 'confirm' | 'reject') {
  await api.confirmMemory(m.id, m.version, action);
  await loadAll();
  emit('telemetry-changed');
}

onMounted(loadAll);
</script>

<template>
  <div class="page-pad">
    <div class="panel" style="margin-bottom: 14px">
      <div class="panel-header">
        <span class="panel-title">睡眠式记忆巩固引擎（Sleep Consolidation · Cron + Manual）</span>
      </div>
      <div class="panel-body" style="display: flex; flex-wrap: wrap; align-items: center; gap: 12px">
        <span style="font-size: 12.5px; color: var(--ink-secondary); flex: 1; min-width: 240px">
          执行会话摘要、重复记忆合并、冲突检测、过时标记、长期规律抽象（仅生成待确认推断）与重要性调整。严格保持原始情景证据不可变。
        </span>
        <label style="display: inline-flex; align-items: center; gap: 6px; font-size: 12.5px">
          <input v-model="dryRun" type="checkbox" /> 仅预览（Dry-Run）
        </label>
        <button class="btn btn-primary" :disabled="running" @click="runConsolidation">
          <Play :size="13" /> {{ running ? '整理中…' : '立即运行记忆巩固' }}
        </button>
        <button class="btn" @click="loadAll"><RefreshCw :size="13" /></button>
      </div>
    </div>

    <div v-if="notice" class="alert-banner alert-ok" style="margin-bottom: 12px">{{ notice }}</div>
    <div v-if="errorMsg" class="alert-banner alert-warn" style="margin-bottom: 12px">{{ errorMsg }}</div>

    <!-- Pending Confirmations Queue -->
    <div class="panel" style="margin-bottom: 14px">
      <div class="panel-header">
        <span class="panel-title">待用户确认的模型推断与冲突项 ({{ pendingMemories.length }})</span>
      </div>
      <div class="panel-body">
        <div v-if="pendingMemories.length === 0" style="color: var(--ink-muted); font-size: 12.5px">
          当前没有待确认的敏感推断或冲突项。
        </div>
        <div v-for="m in pendingMemories" :key="m.id" class="pending-row">
          <div style="flex: 1">
            <div style="display: flex; gap: 6px; margin-bottom: 4px">
              <span class="chip chip-infer">{{ m.epistemicType }}</span>
              <span class="chip chip-neutral">{{ m.category }}</span>
              <span class="chip chip-warn">sensitivity={{ m.sensitivity }}</span>
            </div>
            <div>{{ m.content }}</div>
          </div>
          <div style="display: flex; gap: 6px">
            <button class="btn btn-primary btn-sm" @click="reviewPending(m, 'confirm')">确认</button>
            <button class="btn btn-danger btn-sm" @click="reviewPending(m, 'reject')">拒绝</button>
          </div>
        </div>
      </div>
    </div>

    <!-- Historical Runs -->
    <div class="panel" style="overflow-x: auto">
      <div class="panel-header"><span class="panel-title">巩固任务执行历史</span></div>
      <table class="data-table">
        <thead>
          <tr>
            <th>Run ID</th>
            <th>开始时间</th>
            <th>状态</th>
            <th class="mono">耗时</th>
            <th class="mono">处理统计</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="r in runs" :key="r.id">
            <td class="mono">{{ r.id }}</td>
            <td class="mono">{{ new Date(r.startedAt).toLocaleString('zh-CN') }}</td>
            <td><span class="chip" :class="r.status === 'completed' ? 'chip-fact' : 'chip-warn'">{{ r.status }}</span></td>
            <td class="mono">{{ r.durationMs ?? 0 }} ms</td>
            <td class="mono" style="font-size: 11.5px">{{ JSON.stringify(r.counts) }}</td>
          </tr>
          <tr v-if="runs.length === 0">
            <td colspan="5" style="text-align: center; color: var(--ink-muted); padding: 20px">
              尚未运行过巩固任务。
            </td>
          </tr>
        </tbody>
      </table>
    </div>
  </div>
</template>

<style scoped>
.pending-row {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 12px;
  padding: 10px 0;
  border-bottom: 1px solid var(--border-subtle);
}

.pending-row:last-child {
  border-bottom: 0;
}
</style>
