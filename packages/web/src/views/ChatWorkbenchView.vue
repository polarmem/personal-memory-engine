<script setup lang="ts">
import { nextTick, onMounted, ref, watch } from 'vue';
import { Plus, ArrowUp, ShieldAlert, Sparkles, Trash2, ScanSearch, Search, LoaderCircle } from 'lucide-vue-next';
import Mark from '../Mark.vue';
import { category, statusLabel } from '../utils/labels';
import { computed } from 'vue';
import type { ConversationSession, Episode, ModelRoutingConfig } from '@pme/shared';
import { api, ApiError, type ChatTurnResult } from '../api/client';
import {
  LIFECYCLE_META,
  tChannel,
  tIntent,
  tLifecycle,
  tNoMatch,
} from '../utils/traceLabels';
import { useI18n } from '../utils/i18n';

const { locale, tx } = useI18n();

const props = defineProps<{
  activeModel: ModelRoutingConfig['chat'] | null;
}>();

const emit = defineEmits<{
  (e: 'telemetry-changed'): void;
}>();

const conversations = ref<ConversationSession[]>([]);
const activeSessionId = ref<string | null>(null);
const episodes = ref<Episode[]>([]);
const messageInput = ref('');
const maxMemoryTokens = ref(1200);
const sending = ref(false);
const errorMsg = ref('');
const latestTurn = ref<ChatTurnResult | null>(null);
const mobilePane = ref<'sessions' | 'chat' | 'inspector'>('chat');
const messagesContainer = ref<HTMLElement | null>(null);

async function scrollToBottom(smooth = true) {
  await nextTick();
  const el = messagesContainer.value;
  if (!el) return;
  el.scrollTo({ top: el.scrollHeight, behavior: smooth && !window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'smooth' : 'auto' });
}

watch(mobilePane, (pane) => {
  if (pane === 'chat') {
    void scrollToBottom(false);
  }
});

const loading = ref(false);
const creating = ref(false);
const deleting = ref(false);
const busy = computed(() => loading.value || creating.value || sending.value || deleting.value);
const sessionSearch = ref('');
const filtered = computed(() => conversations.value.filter(c =>
  c.title.toLocaleLowerCase().includes(sessionSearch.value.trim().toLocaleLowerCase()),
));
const turnBudget = ref(0);
const draftField = ref<HTMLTextAreaElement>();
const current = computed(() => conversations.value.find(c => c.id === activeSessionId.value));
const suggestions = computed(() => [
  tx('上次我们聊到了哪里？', 'Where did we leave off?'),
  tx('我最近在做哪些项目？', 'What am I working on?'),
]);
function onEnter(event: KeyboardEvent) {
  if (event.isComposing || event.keyCode === 229) return;
  event.preventDefault();
  void handleSend();
}

async function loadConversations() {
  loading.value = true;
  errorMsg.value = '';
  try {
    const res = await api.listConversations();
    conversations.value = res.conversations;
    if (!activeSessionId.value && res.conversations[0]) await selectConversation(res.conversations[0].id);
  } catch (error) {
    errorMsg.value = error instanceof ApiError ? error.message : tx('无法获取会话列表。','Could not load chats.');
  } finally {
    loading.value = false;
  }
}

async function createNewConversation() {
  const title = tx('新对话 ', 'Chat ') + new Date().toLocaleTimeString(locale.value === 'en' ? 'en-US' : 'zh-CN', { hour:'2-digit', minute:'2-digit' });
  const res = await api.createConversation(title);
  conversations.value.unshift(res.conversation);
  activeSessionId.value = res.conversation.id;
  sessionSearch.value = '';
  episodes.value = [];
  latestTurn.value = null;
  mobilePane.value = 'chat';
}

async function newChat() {
  if (busy.value) return;
  creating.value = true;
  errorMsg.value = '';
  try {
    await createNewConversation();
    await nextTick();
    draftField.value?.focus();
  } catch (err) {
    errorMsg.value = err instanceof ApiError ? err.message : tx('新建对话失败。','Could not create chat.');
  } finally {
    creating.value = false;
  }
}

async function selectConversation(id: string) {
  errorMsg.value = '';
  loading.value = true;
  mobilePane.value = 'chat';
  try {
    const res = await api.listEpisodes({ sessionId: id, limit: 100 });
    if (activeSessionId.value !== id) latestTurn.value = null;
    activeSessionId.value = id;
    episodes.value = res.episodes;
    await scrollToBottom(false);
  } catch (err) {
    errorMsg.value = err instanceof ApiError ? err.message : tx('无法读取对话，请重试。','Could not open chat. Try again.');
  } finally {
    loading.value = false;
  }
}

async function handleDeleteConversation(conv: ConversationSession) {
  if (busy.value || !window.confirm(tx(
    '删除「' + conv.title + '」及原始对话？已提取的长期记忆会保留。',
    'Delete “' + conv.title + '” and its messages? Extracted memories will be kept.',
  ))) {
    return;
  }
  errorMsg.value = '';
  try {
    deleting.value = true;
    await api.deleteConversation(conv.id);
    conversations.value = conversations.value.filter((c) => c.id !== conv.id);
    if (activeSessionId.value === conv.id) {
      latestTurn.value = null;
      activeSessionId.value = null;
      episodes.value = [];
      if (conversations.value.length > 0) {
        await selectConversation(conversations.value[0]!.id);
      } else {
        activeSessionId.value = null;
        episodes.value = [];
      }
    }
    emit('telemetry-changed');
  } catch (err) {
    errorMsg.value = err instanceof ApiError ? err.message : tx('删除会话失败','Could not delete chat');
  } finally {
    deleting.value = false;
  }
}

async function handleSend() {
  const text = messageInput.value.trim();
  if (!text || busy.value || !Number.isFinite(maxMemoryTokens.value) || maxMemoryTokens.value < 200 || maxMemoryTokens.value > 4000) return;
  errorMsg.value = '';
  sending.value = true;

  try {
    if (!activeSessionId.value) {
      await createNewConversation();
    }
    const sid = activeSessionId.value!;
    const budget = maxMemoryTokens.value;
    const res = await api.sendChat({
      sessionId: sid,
      content: text,
      maxMemoryTokens: budget,
    });
    if (messageInput.value.trim() === text) messageInput.value = '';
    turnBudget.value = budget;
    latestTurn.value = res;
    episodes.value.push(res.userEpisode, res.assistantEpisode);
    await scrollToBottom(true);
    emit('telemetry-changed');
  } catch (err) {
    errorMsg.value = err instanceof ApiError ? err.message : tx('消息发送失败','Could not send message');
  } finally {
    sending.value = false;
  }
}

function formatTime(ms: number) {
  return new Date(ms).toLocaleTimeString(locale.value === 'en' ? 'en-US' : 'zh-CN', { hour: '2-digit', minute: '2-digit' });
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function formatInlineMarkdown(escapedLine: string): string {
  return escapedLine
    .replace(/`([^`]+)`/g, '<code class="md-inline-code">$1</code>')
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/(^|[^*])\*([^*\n]+)\*(?!\*)/g, '$1<em>$2</em>');
}

function renderSafeMarkdown(raw: string): string {
  const blocks = raw.split(/```/);
  const htmlParts: string[] = [];

  for (let i = 0; i < blocks.length; i++) {
    const segment = blocks[i] ?? '';
    if (i % 2 === 1) {
      const firstNl = segment.indexOf('\n');
      const codeBody = firstNl >= 0 ? segment.slice(firstNl + 1) : segment;
      htmlParts.push(`<pre class="md-pre"><code>${escapeHtml(codeBody.replace(/\n$/, ''))}</code></pre>`);
      continue;
    }

    const lines = segment.split(/\r?\n/);
    let inList = false;
    for (const rawLine of lines) {
      const escaped = escapeHtml(rawLine);
      const listMatch = /^\s*[-*•]\s+(.+)$/.exec(escaped);
      if (listMatch) {
        if (!inList) {
          htmlParts.push('<ul class="md-list">');
          inList = true;
        }
        htmlParts.push(`<li>${formatInlineMarkdown(listMatch[1] ?? '')}</li>`);
        continue;
      }
      if (inList) {
        htmlParts.push('</ul>');
        inList = false;
      }
      const headMatch = /^(#{1,3})\s+(.+)$/.exec(escaped);
      if (headMatch) {
        htmlParts.push(`<div class="md-heading">${formatInlineMarkdown(headMatch[2] ?? '')}</div>`);
      } else if (!escaped.trim()) {
        htmlParts.push('<div class="md-gap"></div>');
      } else {
        htmlParts.push(`<div class="md-line">${formatInlineMarkdown(escaped)}</div>`);
      }
    }
    if (inList) htmlParts.push('</ul>');
  }

  return htmlParts.join('');
}

onMounted(loadConversations);
</script>

<template>
  <div class="workbench">
    <div class="mobile-pane-tabs">
      <button class="mobile-tab-btn" :aria-pressed="mobilePane === 'sessions'" @click="mobilePane = 'sessions'">{{ tx('会话','Chats') }} · {{ conversations.length }}</button>
      <button class="mobile-tab-btn" :aria-pressed="mobilePane === 'chat'" @click="mobilePane = 'chat'">{{ tx('对话','Chat') }}</button>
      <button class="mobile-tab-btn" :aria-pressed="mobilePane === 'inspector'" @click="mobilePane = 'inspector'">{{ tx('记忆','Inspector') }}{{ latestTurn ? ' · ' + latestTurn.retrieval.memories.length : '' }}</button>
    </div>
    <section class="sessions-col" :class="{ 'mobile-pane-active': mobilePane === 'sessions' }">
      <div class="col-header">
        <h2 class="panel-title">{{ tx('会话','Sessions') }}</h2>
        <button class="btn btn-sm btn-ghost" @click="newChat" :disabled="busy"><Plus :size="16" /> {{ tx('新建','New') }}</button>
      </div>
      <label class="session-search">
        <Search :size="15" />
        <input type="search" v-model="sessionSearch" :aria-label="tx('搜索会话','Search sessions')" :placeholder="tx('搜索会话','Search sessions')">
      </label>
      <div class="session-list">
        <div v-for="c in filtered" :key="c.id" class="session-item-wrap" :class="{ active:c.id === activeSessionId }">
          <button class="session-row" :title="c.title" :disabled="busy" :aria-current="c.id === activeSessionId || undefined" @click="selectConversation(c.id)">
            <span class="session-title">{{ c.title }}</span>
            <time class="session-meta">{{ new Date(c.updatedAt).toLocaleDateString(locale === 'en' ? 'en-US' : 'zh-CN', { month:'short', day:'numeric' }) }}</time>
          </button>
          <button class="btn btn-ghost btn-sm session-del-btn" :aria-label="tx('删除会话：','Delete chat: ') + c.title" :disabled="busy" @click="handleDeleteConversation(c)"><Trash2 :size="14"/></button>
        </div>
        <div v-if="!loading && !filtered.length" class="empty-state">{{ sessionSearch ? tx('没有匹配的会话','No results') : tx('对话会保存在这里。','Your chats will appear here.') }}</div>
      </div>
      <div v-if="errorMsg && mobilePane === 'sessions'" class="alert-banner alert-warn">{{ errorMsg }}</div>
    </section>
    <section class="chat-col" :class="{ 'mobile-pane-active': mobilePane === 'chat' }">
      <div v-if="current" class="chat-heading">{{ current.title }}</div>
      <div ref="messagesContainer" class="messages-scroll" role="log" :aria-busy="loading">
        <div v-if="loading && !episodes.length" class="empty-state">{{ tx('正在读取会话…','Loading chats…') }}</div>
        <div v-else-if="!episodes.length" class="empty-chat">
          <Mark/>
          <h2>{{ tx('今天想聊些什么？','What’s on your mind?') }}</h2>
          <p>{{ tx('换个模型，也能接着聊。','Your memories travel across models.') }}</p>
          <div class="suggestions">
            <button v-for="q in suggestions" :key="q" class="btn btn-sm" @click="messageInput = q; draftField?.focus()">{{ q }}</button>
          </div>
        </div>
        <article v-for="ep in episodes" :key="ep.id" class="msg-row" :class="ep.role === 'user' ? 'msg-user' : 'msg-assistant'">
          <div class="msg-meta">
            <template v-if="ep.role === 'user'">{{ tx('你', 'You') }}</template>
            <template v-else><Mark/><b>{{ ep.provider ?? tx('助手','Assistant') }}</b><span>{{ ep.modelId }}</span></template>
            <time>{{ formatTime(ep.createdAt) }}</time>
          </div>
          <div v-if="ep.role === 'user'" class="msg-body">{{ ep.content }}</div>
          <div v-else class="msg-body md-body" v-html="renderSafeMarkdown(ep.content)" />
        </article>
      </div>
      <div v-if="errorMsg" role="alert" class="alert-banner alert-warn">{{ errorMsg }}
        <button v-if="!conversations.length" class="text-button" @click="loadConversations">{{ tx('刷新','Reload') }}</button>
      </div>
      <form class="composer" @submit.prevent="handleSend">
        <textarea ref="draftField" v-model="messageInput" class="textarea" rows="2" :placeholder="tx('写下你想聊的事…','Write a message…')"
          :aria-label="tx('消息','Message')" @keydown.enter.exact="onEnter" />
        <div class="row between">
          <label class="budget-control">
            <span>{{ tx('记忆预算','Budget') }}</span>
            <input v-model.number="maxMemoryTokens" :disabled="sending" type="number" min="200" max="4000" step="any" required />
            <span>tokens</span>
          </label>
          <button type="submit" class="btn btn-primary" :disabled="busy || !messageInput.trim()" :aria-label="tx('发送','Send')" :title="tx('Enter 发送，Shift + Enter 换行','Enter to send, Shift + Enter for a new line')">
            <LoaderCircle v-if="sending" class="spin" :size="18"/><ArrowUp v-else :size="19"/>
          </button>
        </div>
      </form>
      <div class="composer-note" role="status">
        <span v-if="sending">{{ tx('正在检索与回复…','Retrieving memories…') }}</span>
        <template v-else>
          <span v-if="props.activeModel">{{ props.activeModel.model }}</span><span>{{ tx('Shift + Enter 换行','Shift + Enter for a new line') }}</span>
        </template>
      </div>
    </section>
    <section class="inspector-col" :class="{ 'mobile-pane-active': mobilePane === 'inspector' }">
      <div class="col-header">
        <h2 class="panel-title"><ScanSearch :size="17"/> {{ tx('本轮记忆','Memory inspector') }}</h2>
        <span v-if="latestTurn" class="chip chip-neutral mono">{{ latestTurn.retrieval.trace.localLatencyMs }} ms</span>
      </div>
      <div class="inspector-scroll">
        <div v-if="!latestTurn" class="empty-state">
          <svg viewBox="0 0 138 88" width="138" aria-hidden="true">
            <g stroke="currentColor" fill="none" stroke-width=".9">
              <ellipse v-for="i in 9" :key="i" :cx="48+i*4" cy="44" rx="45" ry="23" :transform="'rotate('+(i*10-50)+' 68 44)'" :opacity=".35+i*.05" />
            </g>
            <circle cx="68" cy="44" r="4" fill="var(--copper)" />
          </svg>
          <b>{{ tx('记忆从哪里来？','What shaped the reply?') }}</b>
          <p>{{ tx('发送消息后，在这里查看引用的旧记忆与新提取的内容。','Send a message to see recalled memories and newly extracted details.') }}</p>
        </div>
        <template v-else>
          <!-- Telemetry summary -->
          <div class="mini-stats mono">
            <div>
              <span class="k">{{ tx('引用','Recalled') }}</span>
              <span class="v">{{ latestTurn.retrieval.memories.length }}</span>
            </div>
            <div>
              <span class="k">{{ tx('记忆用量','Tokens') }}</span>
              <span class="v">{{ latestTurn.retrieval.trace.tokensUsed }}/{{ turnBudget }}</span>
            </div>
            <div>
              <span class="k">{{ tx('费用','Cost') }}</span>
              <span class="v">${{ latestTurn.costUsd.toFixed(5) }}</span>
            </div>
            <div>
              <span class="k">{{ tx('向量检索','Vector') }}</span>
              <span class="v">{{ latestTurn.retrieval.trace.vectorBackend }}</span>
            </div>
          </div>

          <!-- Poisoning warnings -->
          <div
            v-if="latestTurn.extraction.blockedPoisoning.length > 0"
            class="alert-banner alert-warn"
            style="margin-bottom: 12px; display: flex; gap: 8px; align-items: flex-start"
          >
            <ShieldAlert :size="15" style="flex-shrink: 0; margin-top: 2px" />
            <div>
              <strong>{{ tx('已拦截疑似记忆投毒','Blocked potential prompt injection') }}</strong>
              <div class="mono" style="font-size: 11px; margin-top: 2px">
                {{ tx('规则','Rules') }}: {{ latestTurn.extraction.blockedPoisoning.map((b) => b.reasons.join(', ')).join('; ') }}
              </div>
            </div>
          </div>

          <!-- Newly extracted / updated -->
          <div class="inspector-section">
            <div class="section-head">
              <Sparkles :size="13" /> {{ tx(`本轮提取 (${latestTurn.extraction.created.length} 新增 · ${latestTurn.extraction.updated.length} 更新)`, `Extracted (${latestTurn.extraction.created.length} new · ${latestTurn.extraction.updated.length} updated)`) }}
            </div>
            <div v-if="latestTurn.extraction.mode" class="muted-line">
              {{ latestTurn.extraction.mode === 'skipped'
                ? tx('已跳过提取','Extraction skipped') : latestTurn.extraction.mode === 'model'
                ? tx('模型辅助提取', 'Model-assisted extraction')
                : latestTurn.extraction.mode === 'fallback'
                  ? tx('模型不可用，已回退到规则', 'Model unavailable, used rules')
                  : tx('规则提取。可在模型设置中启用提取模型。', 'Rules only. Enable an extraction model in settings.') }}
            </div>
            <div
              v-if="latestTurn.extraction.created.length === 0 && latestTurn.extraction.updated.length === 0"
              class="muted-line"
            >
              {{ tx('本轮未提取到新的长期记忆。', 'No new long-term memories extracted this turn.') }}
            </div>
            <div
              v-for="m in [...latestTurn.extraction.created, ...latestTurn.extraction.updated]"
              :key="m.id"
              class="trace-item"
            >
              <div class="trace-top">
                <span class="chip chip-stmt">{{ category(m.category) }}</span>
                <span class="chip" :class="m.reviewStatus === 'pending_confirmation' ? 'chip-warn' : 'chip-fact'">
                  v{{ m.version }} · {{ statusLabel(m.epistemicType) }}
                </span>
              </div>
              <div class="trace-content">{{ m.content }}</div>
            </div>
          </div>

          <!-- Retrieved memories -->
          <div class="inspector-section">
            <div class="section-head" style="justify-content: space-between">
              <span>{{ tx('注入上下文的记忆', 'Injected Memories') }} ({{ latestTurn.retrieval.memories.length }})</span>
              <span v-if="latestTurn.retrieval.trace.queryIntent" class="chip chip-stmt" style="font-size: 10px">
                {{ tIntent(latestTurn.retrieval.trace.queryIntent) }}
              </span>
            </div>

            <div
              v-if="latestTurn.retrieval.trace.matchedEntities?.length"
              style="display: flex; flex-wrap: wrap; gap: 4px; margin-bottom: 8px"
            >
              <span
                v-for="ent in latestTurn.retrieval.trace.matchedEntities"
                :key="`${ent.entityId}-${ent.matchedAlias}`"
                class="chip"
                :class="ent.ambiguous ? 'chip-warn' : 'chip-fact'"
                style="font-size: 10px"
              >
                {{ ent.canonicalName }}·{{ ent.matchedAlias }}{{ ent.ambiguous ? tx(' [歧义]', ' [ambiguous]') : '' }}
              </span>
            </div>

            <div v-if="latestTurn.retrieval.memories.length === 0" class="muted-line">
              {{
                latestTurn.retrieval.trace.noMatchReason
                  ? tNoMatch(latestTurn.retrieval.trace.noMatchReason)
                  : tx('相关性门槛已过滤无关记忆，本轮未注入长期记忆（同会话近期消息仍正常提供）。', 'Relevance gate filtered unrelated items; 0 memories injected.')
              }}
            </div>
            <div v-for="m in latestTurn.retrieval.memories" :key="m.id" class="trace-item">
              <template
                v-for="cand in [latestTurn.retrieval.trace.candidates.find((c) => c.memoryId === m.id)]"
                :key="m.id"
              >
                <div class="trace-top">
                  <span class="chip chip-neutral">{{ category(m.category) }}</span>
                  <span class="mono" style="font-size: 11px; color: var(--accent)">
                    score {{ (cand?.scores.total ?? 0).toFixed(3) }}
                  </span>
                </div>
                <div class="trace-content">{{ m.content }}</div>
                <div
                  v-if="cand?.sourceChannels?.length"
                  style="display: flex; flex-wrap: wrap; gap: 4px; margin-top: 5px"
                >
                  <span v-for="ch in cand.sourceChannels" :key="ch" class="chip chip-neutral" style="font-size: 10px">
                    {{ tChannel(ch) }}
                  </span>
                </div>
                <div
                  v-if="cand?.edgeContexts?.length"
                  style="margin-top: 5px; padding-top: 5px; border-top: 1px dashed var(--border-subtle); font-size: 11px; color: var(--ink-secondary)"
                >
                  <div v-for="ctx in cand.edgeContexts" :key="`${ctx.edgeId}-${ctx.eventId ?? 'none'}`" style="margin-bottom: 3px">
                    <span class="chip" :class="LIFECYCLE_META[ctx.lifecycleState].chipClass" style="font-size: 9.5px; margin-right: 4px">
                      {{ tLifecycle(ctx.lifecycleState) }}
                    </span>
                    <span class="mono">{{ ctx.srcName }}—[{{ ctx.relationType }}]→{{ ctx.dstName }}</span>
                    <div v-if="ctx.quote" style="color: var(--ink-primary); font-style: italic; margin-top: 2px">
                      “{{ ctx.quote }}”
                    </div>
                  </div>
                </div>
              </template>
            </div>
          </div>
        </template>
      </div>
    </section>
  </div>
</template>


<style scoped>
.workbench { display:grid; grid-template-columns:clamp(195px,16vw,270px) minmax(0,1fr) clamp(258px,21vw,360px); flex:1; min-height:0; background:var(--bg-surface) }
.sessions-col,.chat-col,.inspector-col { display:flex; flex-direction:column; min-height:0; min-width:0 }
.sessions-col { border-right:1px solid var(--border-subtle); padding:0 12px }
.inspector-col { border-left:1px solid var(--border-subtle); background:var(--bg-canvas) }
.col-header { display:flex; align-items:center; justify-content:space-between; gap:8px; flex-wrap:wrap; min-height:63px; padding:12px 7px }
.inspector-col .col-header { padding:12px 19px }
.session-search { display:flex; align-items:center; gap:8px; background:var(--bg-recessed); padding:8px 10px; border-radius:9px; color:var(--ink-muted); margin-bottom:12px }
.session-search:focus-within { box-shadow:0 0 0 2px var(--accent) }
.session-search input { flex:1; background:none; border:0; outline:none; color:var(--ink-primary); padding:0; font-size:13px }
.session-list,.inspector-scroll,.messages-scroll { flex:1; min-height:0; overflow-y:auto; overflow-wrap:anywhere }
.session-item-wrap { display:flex; align-items:center; border-radius:10px; margin:2px 0 5px; padding-right:4px }
.session-item-wrap:hover { background:var(--bg-hover) }
.session-item-wrap.active { background:var(--accent-soft); color:var(--accent) }
.session-row { border:0; background:none; flex:1; padding:10px 8px 10px 12px; text-align:left; display:grid; gap:4px }
.session-title { font-size:14px; font-weight:550; overflow:hidden; white-space:nowrap; text-overflow:ellipsis }
.session-meta { font-size:12px; color:var(--ink-secondary) }
.session-del-btn { min-width:31px; padding:4px; color:var(--ink-muted) }
.session-del-btn:hover:not(:disabled) { background:var(--warn-bg); color:var(--warn-fg) }
@media (hover:hover) {
  .session-item-wrap:not(:hover,:focus-within) .session-del-btn { opacity:0 }
}
.chat-col { --side:max(24px,calc((100% - 720px) / 2)) }
.chat-heading { font-size:15px; font-weight:580; padding:19px var(--side) 10px; flex:none; white-space:nowrap; overflow:hidden; text-overflow:ellipsis }
.messages-scroll { display:flex; flex-direction:column; gap:28px; padding:20px var(--side) 32px }
.messages-scroll > * { flex:none }
.empty-chat { margin:auto; text-align:center; padding:20px 0 }
.empty-chat .pme-mark { width:52px; height:52px; margin:auto }
.empty-chat h2 { margin:17px 0 8px; font:500 clamp(25px,2.25vw,34px)/1.35 var(--font-serif); letter-spacing:-.025em }
.empty-chat p { color:var(--ink-muted) }
.suggestions { display:flex; flex-wrap:wrap; gap:8px; justify-content:center; margin-top:24px }
.suggestions .btn { font-weight:450; border-radius:22px; color:var(--ink-secondary); border-color:var(--border-subtle); padding:8px 13px }
.msg-row { min-width:0; max-width:100% }
.msg-user { align-self:flex-end; max-width:90% }
.msg-user .msg-body { padding:11px 16px; background:var(--accent-soft); border-radius:17px 17px 4px 17px }
.msg-user .msg-meta { justify-content:flex-end }
.msg-meta { display:flex; flex-wrap:wrap; gap:8px; align-items:center; font-size:12px; color:var(--ink-muted); margin:0 1px 8px }
.msg-meta b { font-size:14px; color:var(--ink-primary); font-weight:600; text-transform:capitalize }
.msg-meta .pme-mark { width:23px; height:23px }
.msg-meta time { font-variant-numeric:tabular-nums; white-space:nowrap }
.msg-body { white-space:pre-wrap; font-size:15px; line-height:1.85; overflow-wrap:anywhere }
.md-body { white-space:normal }
.md-body :deep(.md-gap) { height:.65em }
.md-body :deep(.md-heading) { font-weight:600; font-size:1.12em; margin:.55em 0 .2em }
.md-body :deep(.md-list) { margin:.4em 0; padding-left:1.5em }
.md-body :deep(.md-inline-code) { padding:2px 5px; border-radius:5px; background:var(--bg-recessed); font-size:13px }
.md-body :deep(.md-pre) { padding:14px; margin:10px 0; border-radius:10px; background:var(--bg-recessed); font-size:13px; line-height:1.6; white-space:pre; overflow-x:auto }
.composer { margin:10px var(--side) 0; padding:13px 14px 11px; border:1px solid var(--border-strong); border-radius:18px; box-shadow:var(--shadow-card) }
.composer:focus-within { border-color:var(--accent) }
.composer .textarea { display:block; min-height:52px; max-height:25dvh; padding:0 2px; margin-bottom:5px; resize:none; font:15px/1.65 var(--font-sans); outline:none; border:0; box-shadow:none; field-sizing:content }
.composer button { padding:0; border-radius:50%; min-height:38px; width:38px }
.composer-note { display:flex; align-items:center; justify-content:center; gap:12px; margin:10px var(--side) max(14px,env(safe-area-inset-bottom)); font-size:11.5px; color:var(--ink-muted) }
.composer-note > span { overflow:hidden; white-space:nowrap; text-overflow:ellipsis }
.budget-control { display:flex; align-items:center; gap:5px; font-size:12px; color:var(--ink-muted) }
.budget-control input { width:68px; min-height:30px; padding:2px 4px; text-align:center; border-radius:6px; font:13px var(--font-mono); background:var(--bg-recessed); border:0; color:var(--ink-primary) }
.spin { animation:spin .9s linear infinite }
@keyframes spin { to { transform:rotate(360deg) } }
.inspector-scroll { padding:0 19px 20px }
.inspector-scroll .empty-state { margin-top:clamp(20px,7vh,68px); padding:18px 3px; max-width:280px; margin-inline:auto }
.inspector-scroll .empty-state svg { margin-bottom:9px }
.mini-stats { display:grid; grid-template-columns:repeat(2,minmax(0,1fr)); gap:14px 10px; font-family:var(--font-sans); padding:0 0 18px; border-bottom:1px solid var(--border-subtle) }
.mini-stats > div { display:grid; gap:2px }
.k,.muted-line { color:var(--ink-muted); font-size:12px }
.v { font-size:14px; font-weight:550; font-variant-numeric:tabular-nums }
.inspector-section { margin:20px 0 }
.section-head,.trace-top { display:flex; flex-wrap:wrap; align-items:center; gap:6px; font-size:13px; font-weight:600; margin-bottom:8px }
.trace-top { justify-content:space-between }
.trace-item { background:var(--bg-surface); border:1px solid var(--border-subtle); padding:12px; border-radius:10px; margin-top:9px }
.trace-content { font-size:13px }
.mobile-pane-tabs { display:none }
@media (max-width:1140px) {
  .workbench { display:flex; flex-direction:column }
  .mobile-pane-tabs { display:grid; grid-template-columns:repeat(3,minmax(0,1fr)); border-bottom:1px solid var(--border-subtle); padding-inline:12px; gap:8px }
  .mobile-tab-btn { padding:11px 2px; border:0; color:var(--ink-muted); border-bottom:2px solid transparent; background:none; font-size:13px }
  .mobile-tab-btn[aria-pressed=true] { border-color:var(--accent); color:var(--accent); font-weight:600 }
  .workbench section { display:none; border:0 }
  .workbench .mobile-pane-active { display:flex; flex:1 }
  .chat-col { --side:max(15px,calc((100% - 720px)/2)) }
  .chat-heading { font-size:14px; padding-top:13px }
  .composer-note { margin-bottom:max(9px,env(safe-area-inset-bottom)) }
  .msg-user { max-width:95% }
}
@media (pointer:coarse) {
  .composer .textarea,.session-search input,.budget-control input { font-size:16px }
  .composer button { min-height:42px; width:42px }
}
@media (max-height:520px) {
  .composer-note,.chat-heading { display:none }
  .composer { padding:8px; margin-block:5px }
  .composer .textarea { min-height:30px; height:30px }
}
</style>
