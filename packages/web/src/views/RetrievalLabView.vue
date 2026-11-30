<script setup lang="ts">
import { ref } from 'vue';
import { Search } from 'lucide-vue-next';
import { api, ApiError } from '../api/client';
import {
  EXCLUSION_LABELS,
  LIFECYCLE_META,
  NO_MATCH_LABELS,
  QUERY_INTENT_LABELS,
  SOURCE_CHANNEL_LABELS,
} from '../utils/traceLabels';

const query = ref('小林现在还在星桥吗？');
const topK = ref(8);
const maxMemoryTokens = ref(1200);
const minRelevanceThreshold = ref(0.25);
const running = ref(false);
const errorMsg = ref('');

const result = ref<(Awaited<ReturnType<typeof api.retrieveMemories>> & {
  query: string;
  maxMemoryTokens: number;
}) | null>(null);

async function runRetrieval() {
  if (running.value || !query.value.trim()) return;
  const request = {
    query: query.value.trim(),
    topK: topK.value,
    maxMemoryTokens: maxMemoryTokens.value,
    minRelevanceThreshold: minRelevanceThreshold.value,
  };
  running.value = true;
  errorMsg.value = '';
  result.value = null;
  try {
    const res = await api.retrieveMemories(request);
    result.value = { ...res, query: request.query, maxMemoryTokens: request.maxMemoryTokens };
  } catch (err) {
    errorMsg.value = err instanceof ApiError ? err.message : '检索执行失败';
  } finally {
    running.value = false;
  }
}
</script>

<template>
  <div class="page-pad">
    <div class="panel" style="margin-bottom: 14px">
      <div class="panel-header"><span class="panel-title">记忆检索实验台</span></div>
      <div class="panel-body" style="display: flex; flex-direction: column; gap: 10px">
        <div style="display: flex; gap: 8px">
          <input v-model="query" class="input" placeholder="输入任意中英文查询测试混合检索…" @keyup.enter="runRetrieval" />
          <button class="btn btn-primary" :disabled="running" @click="runRetrieval">
            <Search :size="14" /> {{ running ? '检索中…' : '运行混合检索' }}
          </button>
        </div>

        <div class="param-row mono">
          <label>topK: <input v-model.number="topK" type="number" min="1" max="30" class="input num-in" /></label>
          <label>maxMemoryTokens: <input v-model.number="maxMemoryTokens" type="number" min="200" max="4000" step="100" class="input num-in" /></label>
          <label>minRelevance: <input v-model.number="minRelevanceThreshold" type="number" min="0" max="1" step="0.02" class="input num-in" /></label>
        </div>
      </div>
    </div>

    <div v-if="errorMsg" class="alert-banner alert-warn" style="margin-bottom: 12px">{{ errorMsg }}</div>

    <template v-if="result">
      <section class="panel result-panel" aria-labelledby="selected-memories-title">
        <div class="panel-header" style="display: flex; flex-wrap: wrap; gap: 8px; align-items: center">
          <h2 id="selected-memories-title" class="panel-title result-title">入选记忆（{{ result.memories.length }} 条）</h2>
          <span v-if="result.trace.queryIntent" class="chip chip-stmt">
            意图：{{ QUERY_INTENT_LABELS[result.trace.queryIntent] }}
          </span>
        </div>
        <div class="panel-body">
          <p class="result-query">本次查询 <strong>{{ result.query }}</strong></p>

          <!-- Matched Entities -->
          <div v-if="result.trace.matchedEntities?.length" class="entity-pill-row">
            <span class="mono" style="font-size: 11px; color: var(--ink-muted)">命中实体：</span>
            <span
              v-for="ent in result.trace.matchedEntities"
              :key="`${ent.entityId}-${ent.matchedAlias}`"
              class="chip"
              :class="ent.ambiguous ? 'chip-warn' : 'chip-fact'"
            >
              {{ ent.canonicalName }} ({{ ent.entityType }}) · 匹配「{{ ent.matchedAlias }}」{{ ent.ambiguous ? ' [歧义]' : '' }}
            </span>
          </div>

          <ul v-if="result.memories.length" class="memory-list">
            <li v-for="memory in result.memories" :key="memory.id" class="memory-content">
              <div>{{ memory.content }}</div>
              <template v-for="cand in [result.trace.candidates.find((c) => c.memoryId === memory.id)]" :key="memory.id">
                <div v-if="cand?.sourceChannels?.length" class="channel-row">
                  <span v-for="ch in cand.sourceChannels" :key="ch" class="chip chip-neutral" style="font-size: 10.5px">
                    {{ SOURCE_CHANNEL_LABELS[ch] }}
                  </span>
                </div>
                <div v-if="cand?.edgeContexts?.length" class="edge-ctx-list">
                  <div v-for="ctx in cand.edgeContexts" :key="`${ctx.edgeId}-${ctx.eventId ?? 'none'}`" class="edge-ctx-item">
                    <span class="chip" :class="LIFECYCLE_META[ctx.lifecycleState].chipClass" style="font-size: 10px">
                      {{ LIFECYCLE_META[ctx.lifecycleState].label }}
                    </span>
                    <span class="mono" style="font-size: 11px">
                      {{ ctx.srcName }} —[{{ ctx.relationType }}]→ {{ ctx.dstName }}
                      <template v-if="ctx.eventType"> · {{ ctx.eventType === 'end' ? '退出事件' : '断言事件' }}</template>
                    </span>
                    <span v-if="ctx.quote" class="edge-ctx-quote">“{{ ctx.quote }}”</span>
                  </div>
                </div>
              </template>
            </li>
          </ul>
          <p v-else class="result-query" style="margin-top: 8px">
            {{ result.trace.noMatchReason ? NO_MATCH_LABELS[result.trace.noMatchReason] : '本次没有长期记忆入选（tokensUsed = 0）。' }}
            <template v-if="result.trace.candidates.length">展开下方评分可查看排除原因。</template>
          </p>
        </div>
      </section>

      <details class="panel result-panel">
        <summary class="detail-summary panel-title">候选记忆评分（{{ result.trace.candidates.length }} 条）</summary>
        <div class="panel-body">
          <div class="kpi-strip">
            <div class="kpi-cell">
              <div class="kpi-label">Tokens Used / Budget</div>
              <div class="kpi-value">{{ result.trace.tokensUsed }} / {{ result.maxMemoryTokens }}</div>
            </div>
            <div class="kpi-cell">
              <div class="kpi-label">Local Retrieval Latency</div>
              <div class="kpi-value">{{ result.trace.localLatencyMs }} ms</div>
            </div>
            <div class="kpi-cell">
              <div class="kpi-label">Embedding Latency</div>
              <div class="kpi-value">{{ result.trace.embeddingLatencyMs }} ms</div>
            </div>
            <div class="kpi-cell">
              <div class="kpi-label">Vector Backend</div>
              <div class="kpi-value">{{ result.trace.vectorBackend }}</div>
            </div>
          </div>

          <div class="table-scroll">
            <table class="data-table">
              <thead>
                <tr>
                  <th>记忆 ID / 状态 / 来源通道</th>
                  <th class="mono">Total</th>
                  <th class="mono">Vec</th>
                  <th class="mono">BM25</th>
                  <th class="mono">Recency</th>
                  <th class="mono">Imp</th>
                  <th class="mono">Conf</th>
                  <th class="mono">Graph</th>
                  <th class="mono">Tokens</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="c in result.trace.candidates" :key="c.memoryId">
                  <td>
                    <div class="mono" style="font-size: 11.5px">{{ c.memoryId }} (v{{ c.version }})</div>
                    <div style="display: flex; flex-wrap: wrap; gap: 4px; margin-top: 4px">
                      <span v-if="!c.excludedReason" class="chip chip-fact">已入选</span>
                      <span v-else class="chip chip-warn">{{ EXCLUSION_LABELS[c.excludedReason] }}</span>
                      <span
                        v-for="ch in c.sourceChannels ?? []"
                        :key="ch"
                        class="chip chip-neutral"
                        style="font-size: 10px"
                      >
                        {{ SOURCE_CHANNEL_LABELS[ch] }}
                      </span>
                    </div>
                    <div v-if="c.edgeContexts?.length" class="edge-ctx-mini mono">
                      <div v-for="ctx in c.edgeContexts" :key="`${ctx.edgeId}-${ctx.eventId ?? 'none'}`">
                        {{ ctx.srcName }}—[{{ ctx.relationType }}]→{{ ctx.dstName }} ({{ LIFECYCLE_META[ctx.lifecycleState].label }})
                        <template v-if="ctx.quote"> · “{{ ctx.quote }}”</template>
                      </div>
                    </div>
                  </td>
                  <td class="mono" style="font-weight: 600">{{ c.scores.total.toFixed(3) }}</td>
                  <td class="mono">{{ c.scores.vector.toFixed(2) }}</td>
                  <td class="mono">{{ c.scores.bm25.toFixed(2) }}</td>
                  <td class="mono">{{ c.scores.recency.toFixed(2) }}</td>
                  <td class="mono">{{ c.scores.importance.toFixed(2) }}</td>
                  <td class="mono">{{ c.scores.confidence.toFixed(2) }}</td>
                  <td class="mono">{{ c.scores.graph.toFixed(2) }}</td>
                  <td class="mono">{{ c.estimatedTokens }}</td>
                </tr>
              </tbody>
            </table>
          </div>
        </div>
      </details>

      <details class="panel">
        <summary class="detail-summary panel-title">模型收到的记忆文本预览</summary>
        <div class="panel-body">
          <pre class="code-box mono">{{ result.fencedPromptPreview || '没有入选记忆可供预览（零注入）。' }}</pre>
        </div>
      </details>
    </template>
  </div>
</template>

<style scoped>
.result-panel {
  margin-bottom: 14px;
}

.result-title,
.result-query {
  margin: 0;
}

.result-query {
  color: var(--ink-secondary);
  overflow-wrap: anywhere;
}

.entity-pill-row {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  align-items: center;
  margin-top: 8px;
}

.channel-row {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
  margin-top: 6px;
}

.edge-ctx-list {
  display: flex;
  flex-direction: column;
  gap: 4px;
  margin-top: 6px;
  padding-top: 6px;
  border-top: 1px dashed var(--border-subtle);
}

.edge-ctx-item {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  align-items: center;
  font-size: 11.5px;
  color: var(--ink-secondary);
}

.edge-ctx-quote {
  color: var(--ink-primary);
  font-style: italic;
}

.edge-ctx-mini {
  margin-top: 4px;
  font-size: 10.5px;
  color: var(--ink-muted);
}

.memory-list {
  display: grid;
  gap: 8px;
  list-style: none;
  margin: 12px 0 0;
  padding: 0;
}

.memory-content {
  padding: 12px;
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-sm);
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}

.detail-summary {
  padding: 12px 16px;
  cursor: pointer;
}

.table-scroll {
  overflow-x: auto;
}

.param-row {
  display: flex;
  flex-wrap: wrap;
  gap: 14px;
  font-size: 12px;
  color: var(--ink-secondary);
}

.num-in {
  width: 82px;
  display: inline-block;
  padding: 3px 6px;
  margin-left: 4px;
}

.code-box {
  margin: 0;
  padding: 12px;
  background: var(--bg-recessed);
  border-radius: var(--radius-sm);
  font-size: 12px;
  white-space: pre-wrap;
  word-break: break-word;
  overflow-x: auto;
}
</style>
