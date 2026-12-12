<script setup lang="ts">
import { ref } from 'vue';
import { Search } from 'lucide-vue-next';
import { api, ApiError } from '../api/client';
import { LIFECYCLE_META, tExclusion, tNoMatch, tIntent, tChannel, tLifecycle } from '../utils/traceLabels';
import { useI18n } from '../utils/i18n';

const { tx } = useI18n();
const query = ref('');
const search = ref<HTMLInputElement>();
function suggest(example: string) {
  query.value = example;
  search.value?.focus();
}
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
    errorMsg.value = err instanceof ApiError ? err.message : tx('检索失败，请重试。', 'Retrieval failed. Try again.');
  } finally {
    running.value = false;
  }
}
</script>

<template>
  <div class="page-pad retrieval">
    <form class="panel panel-body stack" @submit.prevent="runRetrieval">
      <label for="lookup" class="panel-title">{{ tx('想找哪段记忆？', 'What do you want to recall?') }}</label>
      <div class="toolbar search">
        <input ref="search" id="lookup" v-model="query" class="input" :placeholder="tx('输入问题或关键词…','Ask a question or enter keywords…')" required />
        <button class="btn btn-primary" :disabled="running || !query.trim()">
          <Search :size="16" /> {{ running ? tx('检索中…','Searching…') : tx('检索','Search') }}
        </button>
      </div>
      <div class="param-row">
        <label class="field">{{ tx('返回上限','Top K') }}<input v-model.number="topK" type="number" min="1" max="30" class="input num-in" required /></label>
        <label class="field">{{ tx('Token 预算','Token limit') }}<input v-model.number="maxMemoryTokens" type="number" min="200" max="4000" class="input num-in" required /></label>
        <label class="field">{{ tx('最低相关度','Min. relevance') }}<input v-model.number="minRelevanceThreshold" type="number" min="0" max="1" step="any" class="input num-in" required /></label>
      </div>
    </form>
    <div v-if="errorMsg" role="alert" class="alert-banner alert-warn">{{ errorMsg }}</div>
    <div v-else-if="running" role="status" class="empty-state">{{ tx('正在匹配记忆…','Finding matches…') }}</div>
    <div v-else-if="!result" class="stack suggestions">
      <p class="muted">{{ tx('试试这些问题，看看哪些记忆会被选入模型上下文。','Explore which memories would be included in the model context.') }}</p>
      <div class="row">
        <button v-for="q in [tx('最近我在忙哪些项目？','Which projects am I working on?'), tx('我喜欢读什么书？','What books do I like?')]" :key="q" class="btn" @click="suggest(q)">{{ q }}</button>
      </div>
    </div>

    <template v-if="result">
      <section class="panel result-panel" aria-live="polite" aria-labelledby="selected-memories-title">
        <div class="panel-header" style="display: flex; flex-wrap: wrap; gap: 8px; align-items: center">
          <h2 id="selected-memories-title" class="panel-title result-title">{{ tx('入选记忆','Selected memories') }} · {{ result.memories.length }}</h2>
          <span v-if="result.trace.queryIntent" class="chip chip-stmt">
            {{ tx('意图','Intent') }} · {{ tIntent(result.trace.queryIntent) }}
          </span>
        </div>
        <div class="panel-body">
          <p class="result-query">{{ tx('查询','Query') }} · <strong>{{ result.query }}</strong></p>

          <!-- Matched Entities -->
          <div v-if="result.trace.matchedEntities?.length" class="entity-pill-row">
            <span class="mono" style="font-size: 11px; color: var(--ink-muted)">{{ tx('匹配实体','Matched entities') }}</span>
            <span
              v-for="ent in result.trace.matchedEntities"
              :key="`${ent.entityId}-${ent.matchedAlias}`"
              class="chip"
              :class="ent.ambiguous ? 'chip-warn' : 'chip-fact'"
            >
              {{ ent.canonicalName }} ({{ ent.entityType }}) · {{ ent.matchedAlias }}{{ ent.ambiguous ? tx('（歧义）',' (ambiguous)') : '' }}
            </span>
          </div>

          <ul v-if="result.memories.length" class="memory-list">
            <li v-for="memory in result.memories" :key="memory.id" class="memory-content">
              <div>{{ memory.content }}</div>
              <template v-for="cand in [result.trace.candidates.find((c) => c.memoryId === memory.id)]" :key="memory.id">
                <div v-if="cand?.sourceChannels?.length" class="channel-row">
                  <span v-for="ch in cand.sourceChannels" :key="ch" class="chip chip-neutral">
                    {{ tChannel(ch) }}
                  </span>
                </div>
                <div v-if="cand?.edgeContexts?.length" class="edge-ctx-list">
                  <div v-for="ctx in cand.edgeContexts" :key="`${ctx.edgeId}-${ctx.eventId ?? 'none'}`" class="edge-ctx-item">
                    <span class="chip" :class="LIFECYCLE_META[ctx.lifecycleState].chipClass">
                      {{ tLifecycle(ctx.lifecycleState) }}
                    </span>
                    <span class="mono" style="font-size: 11px">
                      {{ ctx.srcName }} —[{{ ctx.relationType }}]→ {{ ctx.dstName }}
                      <template v-if="ctx.eventType"> · {{ ctx.eventType === 'end' ? tx('退出事件','End event') : tx('断言事件','Assertion') }}</template>
                    </span>
                    <span v-if="ctx.quote" class="edge-ctx-quote">“{{ ctx.quote }}”</span>
                  </div>
                </div>
              </template>
            </li>
          </ul>
          <p v-else class="result-query" style="margin-top: 8px">
            {{ result.trace.noMatchReason ? tNoMatch(result.trace.noMatchReason) : tx('没有符合条件的长期记忆。','No memories matched.') }}
            <template v-if="result.trace.candidates.length">{{ tx('展开评分，查看排除原因。',' See the scores below for reasons.') }}</template>
          </p>
        </div>
      </section>

      <details class="panel result-panel">
        <summary class="detail-summary panel-title">{{ tx('候选记忆评分','Candidate scores') }} · {{ result.trace.candidates.length }}</summary>
        <div class="panel-body">
          <div class="kpi-strip">
            <div class="kpi-cell">
              <div class="kpi-label">{{ tx('Token 用量 / 预算','Tokens / budget') }}</div>
              <div class="kpi-value">{{ result.trace.tokensUsed }} / {{ result.maxMemoryTokens }}</div>
            </div>
            <div class="kpi-cell">
              <div class="kpi-label">{{ tx('本地检索','Local retrieval') }}</div>
              <div class="kpi-value">{{ result.trace.localLatencyMs }} ms</div>
            </div>
            <div class="kpi-cell">
              <div class="kpi-label">{{ tx('向量化耗时','Embedding time') }}</div>
              <div class="kpi-value">{{ result.trace.embeddingLatencyMs }} ms</div>
            </div>
            <div class="kpi-cell">
              <div class="kpi-label">{{ tx('向量服务','Vector backend') }}</div>
              <div class="kpi-value">{{ result.trace.vectorBackend }}</div>
            </div>
          </div>

          <div class="table-scroll">
            <table class="data-table">
              <thead>
                <tr>
                  <th>{{ tx('记忆 ID / 状态 / 来源','ID / Status / Source') }}</th>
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
                      <span v-if="!c.excludedReason" class="chip chip-fact">{{ tx('已入选','Selected') }}</span>
                      <span v-else class="chip chip-warn">{{ tExclusion(c.excludedReason) }}</span>
                      <span
                        v-for="ch in c.sourceChannels ?? []"
                        :key="ch"
                        class="chip chip-neutral"

                      >
                        {{ tChannel(ch) }}
                      </span>
                    </div>
                    <div v-if="c.edgeContexts?.length" class="edge-ctx-mini mono">
                      <div v-for="ctx in c.edgeContexts" :key="`${ctx.edgeId}-${ctx.eventId ?? 'none'}`">
                        {{ ctx.srcName }}—[{{ ctx.relationType }}]→{{ ctx.dstName }} ({{ tLifecycle(ctx.lifecycleState) }})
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
        <summary class="detail-summary panel-title">{{ tx('模型上下文预览','Model context preview') }}</summary>
        <div class="panel-body">
          <pre class="code-box mono">{{ result.fencedPromptPreview || tx('没有入选记忆可供预览。','No memories selected.') }}</pre>
        </div>
      </details>
    </template>
  </div>
</template>

<style scoped>
.retrieval { max-width:1120px }
.search .btn { flex:none }
.param-row { display:grid; grid-template-columns:repeat(3,minmax(0,1fr)); gap:10px; border-top:1px solid var(--border-subtle); padding-top:14px }
.param-row label { flex-direction:row; align-items:center; flex-wrap:wrap; font-weight:400 }
.num-in { width:95px; font-variant-numeric:tabular-nums }
.suggestions { padding:10px 0 0 3px }
.detail-summary { padding:16px 20px; display:list-item; cursor:pointer; color:var(--accent) }
.memory-list { list-style:none; margin:14px 0 0; padding:0; counter-reset:match }
.memory-content { position:relative; padding:16px 0 16px 40px; border-top:1px solid var(--border-subtle); white-space:pre-wrap }
.memory-content::before { content:counter(match,decimal-leading-zero); counter-increment:match; position:absolute; left:0; color:var(--accent); font:14px/1.6 var(--font-mono) }
.entity-pill-row,.channel-row,.edge-ctx-item { display:flex; align-items:center; flex-wrap:wrap; gap:6px; margin-top:8px }
.edge-ctx-mini,.edge-ctx-item,.result-query { color:var(--ink-secondary); font-size:13px }
.edge-ctx-mini { font-size:11px }
.data-table td:first-child { min-width:220px }
.data-table td:not(:first-child) { white-space:nowrap }
.table-scroll { margin-top:16px }
.code-box { margin:0; padding:14px; border-radius:var(--radius-sm); white-space:pre-wrap; font-size:13px; background:var(--bg-recessed) }
@media(max-width:760px) {
  .num-in { width:100% }
  .param-row label { font-size:12px; align-content:end }
  .param-row { gap:6px }
  .detail-summary { padding:14px }
}
</style>
