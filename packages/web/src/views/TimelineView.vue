<script setup lang="ts">
import { onMounted, ref } from 'vue';
import { Upload, RefreshCw, Clock } from 'lucide-vue-next';
import type { Episode } from '@pme/shared';
import { api, ApiError } from '../api/client';

import { useI18n } from '../utils/i18n';
const { tx, locale } = useI18n();
const loading = ref(false);
const importing = ref(false);
const loadError = ref('');
const emit = defineEmits<{ (e: 'telemetry-changed'): void }>();

const episodes = ref<Episode[]>([]);
const providerFilter = ref('');
const sourceFilter = ref('');
const showImport = ref(false);
const importTitle = ref(tx('历史授权笔记导入','Imported notes'));
const importContent = ref('');
const importNotice = ref('');
const importError = ref('');
let pendingImport: { title: string; content: string; idempotencyKey: string } | null = null;

async function loadTimeline() {
  loading.value = true;
  loadError.value = '';
  try {
    const res = await api.listEpisodes({
    provider: providerFilter.value || undefined,
    source: sourceFilter.value || undefined,
    limit: 120,
  });
    episodes.value = res.episodes;
  } catch (err) {
    loadError.value = err instanceof ApiError ? err.message : tx('载入时间轴失败','Could not load timeline');
  } finally { loading.value = false; }
}

async function handleImport() {
  if (importing.value) return;
  importing.value = true;
  importError.value = '';
  importNotice.value = '';
  try {
    const title = importTitle.value.trim() || 'Imported Archive';
    const content = importContent.value.trim();
    if (!pendingImport || pendingImport.content !== content || pendingImport.title !== title) {
      pendingImport = {title, content, idempotencyKey: crypto.randomUUID()};
    }
    const res = await api.importHistoricalText({...pendingImport, extractMemories: true});
    pendingImport = null;
    importContent.value = '';
    showImport.value = false;
    importNotice.value = res.replayed
      ? tx('该批次已导入，没有重复写入。', 'This batch was already imported.')
      : tx('已导入 ' + res.episodeId + '，提取 ' + res.extractedCount + ' 条，拦截 ' + res.blockedPoisoningCount + ' 条。', 'Imported ' + res.episodeId + '. Extracted: ' + res.extractedCount + ', blocked: ' + res.blockedPoisoningCount + '.');
    await loadTimeline();
    emit('telemetry-changed');
  } catch (err) {
    importError.value = err instanceof ApiError ? err.message : tx('导入失败','Import failed');
  } finally { importing.value = false; }
}

onMounted(loadTimeline);
</script>

<template>
  <div class="page-pad">
    <div class="row timeline-filters">
      <select class="select" v-model="sourceFilter" :disabled="loading" @change="loadTimeline" :aria-label="tx('来源','Source')">
        <option value="">{{ tx('全部来源','All sources') }}</option>
        <option v-for="s in ['web','mcp','api','import']" :key="s" :value="s">{{ s }}</option>
      </select>
      <select class="select" v-model="providerFilter" :disabled="loading" @change="loadTimeline" :aria-label="tx('模型厂商','Provider')">
        <option value="">{{ tx('全部模型厂商','All providers') }}</option>
        <option v-for="p in ['openai','gemini','anthropic','deepseek','ollama','workers_ai','mock']" :key="p" :value="p">{{ p }}</option>
      </select>
      <button class="btn" @click="loadTimeline" :disabled="loading"><RefreshCw :size="15"/>{{ tx('刷新','Reload') }}</button>
      <button class="btn btn-primary" :aria-expanded="showImport" @click="showImport = !showImport"><Upload :size="15"/>{{ tx('导入历史资料','Import notes') }}</button>
    </div>
    <div v-if="importNotice" role="status" class="alert-banner alert-ok">{{ importNotice }}</div>
    <div v-if="importError || loadError" role="alert" class="alert-banner alert-warn">{{ importError || loadError }}</div>
    <div v-if="showImport" class="panel">
      <div class="panel-header"><h2 class="panel-title">{{ tx('导入已获授权的资料','Import authorized notes') }}</h2></div>
      <form class="panel-body stack" @submit.prevent="handleImport">
        <p class="muted">{{ tx('原文将作为不可更改的证据保存。','The original text will be stored as immutable evidence.') }}</p>
        <label class="field">{{ tx('资料标题','Title') }}<input v-model="importTitle" class="input"/></label>
        <label class="field">{{ tx('原文','Text') }}<textarea class="textarea" v-model="importContent" rows="5" :placeholder="tx('粘贴历史记录或笔记…','Paste notes or conversation history…')"/></label>
        <div><button class="btn btn-primary" :disabled="!importContent.trim() || importing">{{ importing ? tx('正在导入…','Importing…') : tx('保存并提取记忆','Save and extract memories') }}</button></div>
      </form>
    </div>
    <section class="panel">
      <div class="panel-header">
        <h2 class="panel-title"><Clock :size="18"/>{{ tx('原始对话与资料','Conversations & notes') }}</h2>
        <span class="muted">{{ tx('当前显示 ','Showing ') }}{{ episodes.length }}</span>
      </div>
      <div v-if="loading" class="empty-state" role="status">{{ tx('载入中…','Loading…') }}</div>
      <div v-else-if="!episodes.length && !loadError" class="empty-state">{{ tx('暂无历史记录。','No entries yet.') }}</div>
      <ol v-else class="entries">
        <li v-for="ep in episodes" :key="ep.id">
          <time :datetime="new Date(ep.createdAt).toISOString()">
            {{ new Date(ep.createdAt).toLocaleDateString(locale === 'en' ? 'en-US' : 'zh-CN') }}
            <span>{{ new Date(ep.createdAt).toLocaleTimeString(locale === 'en' ? 'en-US' : 'zh-CN') }}</span>
          </time>
          <article>
            <div class="row">
              <span class="chip" :class="ep.role === 'user' ? 'chip-fact' : 'chip-neutral'">
                {{ ep.role === 'user' ? tx('我','Me') : ep.role === 'assistant' ? tx('助手','Assistant') : ep.role }}
              </span>
              <span class="muted">{{ ep.source }}</span>
              <span v-if="ep.provider" class="muted">{{ ep.provider }} / {{ ep.modelId }}</span>
            </div>
            <p>{{ ep.content }}</p>
            <details class="mono">
              <summary>SHA-256 · {{ ep.contentSha256.slice(0,10) }}…</summary>
              {{ ep.contentSha256 }}
            </details>
          </article>
        </li>
      </ol>
    </section>
  </div>
</template>

<style scoped>
.timeline-filters .select { width:auto; flex:0 1 160px }
.timeline-filters .btn-primary { margin-left:auto }
.entries { list-style:none; margin:0; padding:12px 24px }
.entries li { display:grid; grid-template-columns:126px minmax(0,1fr) }
time { font-size:13px; font-variant-numeric:tabular-nums; font-weight:550; padding-block:21px }
time span { display:block; font-size:12px; color:var(--ink-muted); font-weight:400 }
article { position:relative; padding:20px 0 20px 28px; border-left:1px solid var(--border-subtle) }
article::before { content:""; position:absolute; top:27px; left:-5px; width:9px; height:9px; background:var(--accent); border:2px solid var(--bg-surface); border-radius:50%; box-shadow:0 0 0 1px var(--border-strong) }
article p { margin-block:11px; max-width:80ch; line-height:1.85; white-space:pre-wrap }
details { color:var(--ink-muted); font-size:12px }
summary { width:fit-content }
@media (max-width:640px) {
  .timeline-filters .select { flex:1 1 43% }
  .entries { padding:0 16px }
  .entries li { display:block; border-bottom:1px solid var(--border-subtle) }
  time { display:block; padding:16px 0 8px }
  time span { display:inline; margin-left:8px }
  article { border:0; padding:0 0 16px }
  article::before { display:none }
}
</style>
