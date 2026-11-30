<script setup lang="ts">
import { onMounted, ref } from 'vue';
import { Upload } from 'lucide-vue-next';
import type { Episode } from '@pme/shared';
import { api, ApiError } from '../api/client';

const emit = defineEmits<{ (e: 'telemetry-changed'): void }>();

const episodes = ref<Episode[]>([]);
const providerFilter = ref('');
const sourceFilter = ref('');
const showImport = ref(false);
const importTitle = ref('历史授权笔记导入');
const importContent = ref('');
const importNotice = ref('');
const importError = ref('');

async function loadTimeline() {
  const res = await api.listEpisodes({
    provider: providerFilter.value || undefined,
    source: sourceFilter.value || undefined,
    limit: 120,
  });
  episodes.value = res.episodes;
}

async function handleImport() {
  importError.value = '';
  importNotice.value = '';
  try {
    const res = await api.importHistoricalText({
      title: importTitle.value.trim() || 'Imported Archive',
      content: importContent.value.trim(),
      extractMemories: true,
    });
    importContent.value = '';
    showImport.value = false;
    importNotice.value = `已导入原始证据 ${res.episodeId}，提取 ${res.extractedCount} 条记忆（拦截 ${res.blockedPoisoningCount} 条异常指令）`;
    await loadTimeline();
    emit('telemetry-changed');
  } catch (err) {
    importError.value = err instanceof ApiError ? err.message : '导入失败';
  }
}

onMounted(loadTimeline);
</script>

<template>
  <div class="page-pad">
    <div class="panel" style="margin-bottom: 14px">
      <div class="panel-body" style="display: flex; flex-wrap: wrap; gap: 8px; align-items: center">
        <select v-model="sourceFilter" class="select" style="width: 140px" @change="loadTimeline">
          <option value="">全部来源</option>
          <option value="web">web</option>
          <option value="mcp">mcp</option>
          <option value="api">api</option>
          <option value="import">import</option>
        </select>
        <select v-model="providerFilter" class="select" style="width: 150px" @change="loadTimeline">
          <option value="">全部模型厂商</option>
          <option value="openai">openai</option>
          <option value="gemini">gemini</option>
          <option value="anthropic">anthropic</option>
          <option value="deepseek">deepseek</option>
          <option value="ollama">ollama</option>
          <option value="mock">mock</option>
        </select>
        <button class="btn" @click="loadTimeline">刷新</button>
        <button class="btn btn-primary" style="margin-left: auto" @click="showImport = !showImport">
          <Upload :size="13" /> 导入授权历史资料
        </button>
      </div>
    </div>

    <div v-if="importNotice" class="alert-banner alert-ok" style="margin-bottom: 12px">{{ importNotice }}</div>
    <div v-if="importError" class="alert-banner alert-warn" style="margin-bottom: 12px">{{ importError }}</div>

    <div v-if="showImport" class="panel" style="margin-bottom: 14px">
      <div class="panel-header"><span class="panel-title">导入用户授权历史资料（作为不可变情景证据保存）</span></div>
      <div class="panel-body" style="display: flex; flex-direction: column; gap: 10px">
        <input v-model="importTitle" class="input" placeholder="资料标题" />
        <textarea v-model="importContent" class="textarea" rows="4" placeholder="粘贴历史记录、自我介绍或个人笔记…" />
        <div>
          <button class="btn btn-primary" :disabled="!importContent.trim()" @click="handleImport">
            写入情景库并提取记忆
          </button>
        </div>
      </div>
    </div>

    <div class="panel">
      <table class="data-table">
        <thead>
          <tr>
            <th>时间</th>
            <th>角色 / 来源</th>
            <th>模型</th>
            <th>原始内容（不可变证据）</th>
            <th class="mono">SHA-256</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="ep in episodes" :key="ep.id">
            <td class="mono" style="white-space: nowrap">{{ new Date(ep.createdAt).toLocaleString('zh-CN') }}</td>
            <td>
              <span class="chip" :class="ep.role === 'user' ? 'chip-stmt' : 'chip-neutral'">{{ ep.role }}</span>
              <span class="chip chip-neutral" style="margin-left: 4px">{{ ep.source }}</span>
            </td>
            <td class="mono">{{ ep.provider ? `${ep.provider}/${ep.modelId ?? ''}` : '—' }}</td>
            <td style="white-space: pre-wrap; max-width: 540px">{{ ep.content }}</td>
            <td class="mono" style="color: var(--ink-muted)">{{ ep.contentSha256.slice(0, 10) }}…</td>
          </tr>
          <tr v-if="episodes.length === 0">
            <td colspan="5" style="text-align: center; color: var(--ink-muted); padding: 24px">
              暂无历史情景记录。
            </td>
          </tr>
        </tbody>
      </table>
    </div>
  </div>
</template>
