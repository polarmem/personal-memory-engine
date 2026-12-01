<script setup lang="ts">
import { nextTick, onMounted, ref, watch } from 'vue';
import { Plus, Send, ShieldAlert, Sparkles, Trash2 } from 'lucide-vue-next';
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
  el.scrollTo({ top: el.scrollHeight, behavior: smooth ? 'smooth' : 'auto' });
}

watch(mobilePane, (pane) => {
  if (pane === 'chat') {
    void scrollToBottom(false);
  }
});

async function loadConversations() {
  const res = await api.listConversations();
  conversations.value = res.conversations;
  if (!activeSessionId.value && res.conversations.length > 0) {
    await selectConversation(res.conversations[0]!.id);
  }
}

async function createNewConversation() {
  const title = `Session ${new Date().toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })}`;
  const res = await api.createConversation(title);
  conversations.value.unshift(res.conversation);
  activeSessionId.value = res.conversation.id;
  episodes.value = [];
  latestTurn.value = null;
  mobilePane.value = 'chat';
}

async function selectConversation(id: string) {
  activeSessionId.value = id;
  mobilePane.value = 'chat';
  const res = await api.listEpisodes({ sessionId: id, limit: 100 });
  episodes.value = res.episodes;
  await scrollToBottom(false);
}

async function handleDeleteConversation(conv: ConversationSession) {
  if (!window.confirm(`确定要删除会话「${conv.title}」及其原始对话记录吗？\n（已提炼到「记忆管理中心」的长期记忆仍会保留）`)) {
    return;
  }
  errorMsg.value = '';
  try {
    await api.deleteConversation(conv.id);
    conversations.value = conversations.value.filter((c) => c.id !== conv.id);
    if (activeSessionId.value === conv.id) {
      latestTurn.value = null;
      if (conversations.value.length > 0) {
        await selectConversation(conversations.value[0]!.id);
      } else {
        activeSessionId.value = null;
        episodes.value = [];
      }
    }
    emit('telemetry-changed');
  } catch (err) {
    errorMsg.value = err instanceof ApiError ? err.message : '删除会话失败';
  }
}

async function handleSend() {
  const text = messageInput.value.trim();
  if (!text || sending.value) return;
  errorMsg.value = '';
  sending.value = true;

  try {
    if (!activeSessionId.value) {
      await createNewConversation();
    }
    const sid = activeSessionId.value!;
    const res = await api.sendChat({
      sessionId: sid,
      content: text,
      maxMemoryTokens: maxMemoryTokens.value,
    });
    messageInput.value = '';
    latestTurn.value = res;
    episodes.value.push(res.userEpisode, res.assistantEpisode);
    await scrollToBottom(true);
    emit('telemetry-changed');
  } catch (err) {
    errorMsg.value = err instanceof ApiError ? err.message : '发送消息失败';
  } finally {
    sending.value = false;
  }
}

function formatTime(ms: number) {
  return new Date(ms).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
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
    <!-- Mobile Sub-Tab Switcher (<= 1120px) -->
    <div class="mobile-pane-tabs">
      <button
        type="button"
        class="mobile-tab-btn"
        :class="{ active: mobilePane === 'sessions' }"
        @click="mobilePane = 'sessions'"
      >
        {{ tx('会话列表', 'Sessions') }} ({{ conversations.length }})
      </button>
      <button
        type="button"
        class="mobile-tab-btn"
        :class="{ active: mobilePane === 'chat' }"
        @click="mobilePane = 'chat'"
      >
        {{ tx('对话流', 'Chat') }}
      </button>
      <button
        type="button"
        class="mobile-tab-btn"
        :class="{ active: mobilePane === 'inspector' }"
        @click="mobilePane = 'inspector'"
      >
        {{ tx('记忆检查', 'Inspector') }}{{ latestTurn ? ` (${latestTurn.retrieval.memories.length})` : '' }}
      </button>
    </div>

    <!-- Left Column: Sessions -->
    <section class="sessions-col" :class="{ 'mobile-pane-active': mobilePane === 'sessions' }">
      <div class="col-header">
        <span class="panel-title">{{ tx('会话列表', 'Sessions') }}</span>
        <button class="btn btn-primary btn-sm" @click="createNewConversation">
          <Plus :size="13" /> {{ tx('新建', 'New') }}
        </button>
      </div>
      <div class="session-list">
        <div
          v-for="c in conversations"
          :key="c.id"
          class="session-item-wrap"
          :class="{ active: c.id === activeSessionId }"
        >
          <button
            type="button"
            class="session-row"
            @click="selectConversation(c.id)"
          >
            <div class="session-title">{{ c.title }}</div>
            <div class="mono session-meta">{{ new Date(c.updatedAt).toLocaleDateString(locale === 'en' ? 'en-US' : 'zh-CN') }}</div>
          </button>
          <button
            type="button"
            class="session-del-btn"
            :title="tx('删除该会话', 'Delete session')"
            @click.stop="handleDeleteConversation(c)"
          >
            <Trash2 :size="13" />
          </button>
        </div>
        <div v-if="conversations.length === 0" class="empty-hint">
          {{ tx('点击「新建」开启一段带长期记忆的对话。', 'Click "New" to start a memory-backed conversation.') }}
        </div>
      </div>
    </section>

    <!-- Center Column: Stream & Composer -->
    <section class="chat-col" :class="{ 'mobile-pane-active': mobilePane === 'chat' }">
      <div class="col-header chat-col-header">
        <div class="chat-header-title">
          <span class="panel-title" style="white-space: nowrap">{{ tx('对话流', 'Conversation') }}</span>
          <span v-if="props.activeModel" class="chip chip-stmt model-chip">
            {{ props.activeModel.provider }} / {{ props.activeModel.model }}
          </span>
        </div>
        <label class="budget-control mono">
          <span>Budget:</span>
          <input
            v-model.number="maxMemoryTokens"
            type="number"
            min="200"
            max="4000"
            step="100"
            class="input"
            style="width: 68px; padding: 3px 6px; font-size: 11.5px"
          />
          <span>tok</span>
        </label>
      </div>

      <div ref="messagesContainer" class="messages-scroll">
        <div v-if="episodes.length === 0" class="empty-chat">
          <p style="font-weight: 600; margin: 0 0 6px">跨会话、跨模型的个人长期记忆工作台</p>
          <p style="margin: 0; color: var(--ink-secondary); max-width: 480px">
            试试告诉 AI 你的偏好、项目或长期目标，然后新建一个会话并在顶部切换不同模型（如 Gemini ↔ OpenAI），右侧检索面板会实时展示记忆提取、打分与 Token 预算分配。
          </p>
        </div>

        <article
          v-for="ep in episodes"
          :key="ep.id"
          class="msg-row"
          :class="ep.role === 'user' ? 'msg-user' : 'msg-assistant'"
        >
          <div class="msg-meta mono">
            <span>{{ ep.role === 'user' ? 'OWNER' : `ASSISTANT · ${ep.provider ?? 'mock'}/${ep.modelId ?? ''}` }}</span>
            <span>{{ formatTime(ep.createdAt) }}</span>
          </div>
          <div v-if="ep.role === 'user'" class="msg-body">{{ ep.content }}</div>
          <div v-else class="msg-body md-body" v-html="renderSafeMarkdown(ep.content)" />
        </article>
      </div>

      <div v-if="errorMsg" class="alert-banner alert-warn" style="margin: 0 14px 8px">
        {{ errorMsg }}
      </div>

      <form class="composer" @submit.prevent="handleSend">
        <textarea
          v-model="messageInput"
          class="textarea"
          rows="2"
          :placeholder="tx('输入消息…（按 Enter 发送，Shift+Enter 换行）', 'Message your memory-backed AI… (Enter to send, Shift+Enter for newline)')"
          @keydown.enter.exact.prevent="handleSend"
        />
        <button type="submit" class="btn btn-primary" :disabled="sending || !messageInput.trim()">
          <Send :size="14" /> {{ sending ? tx('思考与检索中…', 'Retrieving…') : tx('发送', 'Send') }}
        </button>
      </form>
    </section>

    <!-- Right Column: Live Retrieval & Extraction Inspector -->
    <section class="inspector-col" :class="{ 'mobile-pane-active': mobilePane === 'inspector' }">
      <div class="col-header">
        <span class="panel-title">{{ tx('实时记忆检索与提取检查器', 'Live Retrieval & Extraction Inspector') }}</span>
        <span v-if="latestTurn" class="chip chip-neutral mono">
          {{ latestTurn.retrieval.trace.localLatencyMs }}ms
        </span>
      </div>

      <div class="inspector-scroll">
        <div v-if="!latestTurn" class="empty-hint">
          {{ tx('发送一条消息后，此处实时显示动态检索命中的记忆、混合打分明细、Token 预算及本轮新提取/更新的长期记忆。', 'Send a message to inspect hybrid retrieval scores, matched graph entities, token budget, and newly extracted memories in real time.') }}
        </div>

        <template v-else>
          <!-- Telemetry summary -->
          <div class="mini-stats mono">
            <div>
              <span class="k">INJECTED</span>
              <span class="v">{{ latestTurn.retrieval.memories.length }}</span>
            </div>
            <div>
              <span class="k">MEM TOKENS</span>
              <span class="v">{{ latestTurn.retrieval.trace.tokensUsed }}/{{ maxMemoryTokens }}</span>
            </div>
            <div>
              <span class="k">COST USD</span>
              <span class="v">${{ latestTurn.costUsd.toFixed(5) }}</span>
            </div>
            <div>
              <span class="k">VECTOR</span>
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
              <strong>已拦截疑似记忆投毒 / Prompt Injection</strong>
              <div class="mono" style="font-size: 11px; margin-top: 2px">
                规则: {{ latestTurn.extraction.blockedPoisoning.map((b) => b.reasons.join(', ')).join('; ') }}
              </div>
            </div>
          </div>

          <!-- Newly extracted / updated -->
          <div class="inspector-section">
            <div class="section-head">
              <Sparkles :size="13" /> {{ tx(`本轮提取 (${latestTurn.extraction.created.length} 新增 · ${latestTurn.extraction.updated.length} 更新)`, `Extracted (${latestTurn.extraction.created.length} new · ${latestTurn.extraction.updated.length} updated)`) }}
            </div>
            <div v-if="latestTurn.extraction.mode" class="muted-line">
              {{ latestTurn.extraction.mode === 'model'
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
                <span class="chip chip-stmt">{{ m.category }}</span>
                <span class="chip" :class="m.reviewStatus === 'pending_confirmation' ? 'chip-warn' : 'chip-fact'">
                  v{{ m.version }} · {{ m.epistemicType }}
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
                  <span class="chip chip-neutral">{{ m.category }}</span>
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
.workbench {
  display: grid;
  grid-template-columns: 220px minmax(0, 1fr) 310px;
  flex: 1;
  min-height: 0;
  overflow: hidden;
}

.sessions-col,
.chat-col,
.inspector-col {
  display: flex;
  flex-direction: column;
  min-height: 0;
  overflow: hidden;
}

.sessions-col {
  border-right: 1px solid var(--border-subtle);
  background: var(--bg-surface);
}

.inspector-col {
  border-left: 1px solid var(--border-subtle);
  background: var(--bg-surface);
}

.col-header {
  min-height: 44px;
  padding: 6px 12px;
  border-bottom: 1px solid var(--border-subtle);
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 6px 8px;
  flex-shrink: 0;
  min-width: 0;
}

.chat-header-title {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
  max-width: 100%;
  flex-wrap: wrap;
}

.model-chip {
  max-width: 100%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.session-list,
.inspector-scroll {
  flex: 1;
  overflow-y: auto;
  padding: 8px;
}

.session-item-wrap {
  display: flex;
  align-items: center;
  gap: 4px;
  border: 1px solid transparent;
  border-radius: var(--radius-sm);
  margin-bottom: 4px;
  transition: background 0.12s ease, border-color 0.12s ease;
}

.session-item-wrap:hover {
  background: var(--bg-hover);
}

.session-item-wrap.active {
  background: var(--accent-soft);
  border-color: var(--border-subtle);
}

.session-row {
  flex: 1;
  min-width: 0;
  text-align: left;
  border: 0;
  background: transparent;
  color: var(--ink-primary);
  padding: 8px 6px 8px 10px;
  cursor: pointer;
  font-family: inherit;
}

.session-del-btn {
  flex-shrink: 0;
  border: 0;
  background: transparent;
  color: var(--ink-muted);
  padding: 6px 8px;
  margin-right: 2px;
  border-radius: var(--radius-sm);
  cursor: pointer;
  opacity: 0.45;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  transition: opacity 0.12s ease, color 0.12s ease, background 0.12s ease;
}

.session-item-wrap:hover .session-del-btn,
.session-item-wrap.active .session-del-btn {
  opacity: 0.85;
}

.session-del-btn:hover {
  opacity: 1;
  color: var(--warn-fg);
  background: var(--warn-bg);
}

.session-title {
  font-size: 12.5px;
  font-weight: 500;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.session-meta {
  font-size: 10.5px;
  color: var(--ink-muted);
}

.messages-scroll {
  flex: 1;
  overflow-y: auto;
  padding: 16px 18px;
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.empty-chat {
  margin: auto;
  text-align: center;
  padding: 24px;
  border: 1px dashed var(--border-strong);
  border-radius: var(--radius-md);
}

.msg-row {
  padding: 11px 14px;
  border-radius: 12px 12px 12px 4px;
  border: 1px solid var(--border-subtle);
  background: var(--bg-surface);
  box-shadow: var(--shadow-sm);
  max-width: 86%;
  animation: msgFadeIn 0.18s ease-out both;
}

.msg-user {
  align-self: flex-end;
  border-radius: 12px 12px 4px 12px;
  background: var(--accent-soft);
  border-color: rgba(34, 84, 214, 0.18);
}

.msg-assistant {
  align-self: flex-start;
  border-left: 2.5px solid var(--accent);
}

@keyframes msgFadeIn {
  from {
    opacity: 0;
    transform: translateY(4px);
  }
  to {
    opacity: 1;
    transform: translateY(0);
  }
}

.msg-meta {
  display: flex;
  justify-content: space-between;
  gap: 16px;
  font-size: 10.5px;
  color: var(--ink-muted);
  margin-bottom: 5px;
}

.msg-body {
  white-space: pre-wrap;
  word-break: break-word;
  overflow-wrap: anywhere;
}

.md-body {
  white-space: normal;
  line-height: 1.6;
  overflow-wrap: anywhere;
  word-break: break-word;
  max-width: 100%;
}

.md-body :deep(.md-line) {
  margin: 2px 0;
}

.md-body :deep(.md-gap) {
  height: 8px;
}

.md-body :deep(.md-heading) {
  font-weight: 600;
  margin: 6px 0 3px;
}

.md-body :deep(.md-list) {
  margin: 4px 0 6px;
  padding-left: 18px;
}

.md-body :deep(.md-list li) {
  margin: 2px 0;
}

.md-body :deep(.md-inline-code) {
  font-family: var(--font-mono);
  font-size: 12px;
  padding: 1px 4px;
  border-radius: 3px;
  background: var(--bg-recessed);
  border: 1px solid var(--border-subtle);
}

.md-body :deep(.md-pre) {
  font-family: var(--font-mono);
  font-size: 12px;
  padding: 9px 11px;
  margin: 6px 0;
  border-radius: var(--radius-sm);
  background: var(--bg-recessed);
  border: 1px solid var(--border-subtle);
  overflow-x: auto;
  white-space: pre;
}

.composer {
  padding: 10px 14px;
  border-top: 1px solid var(--border-subtle);
  background: var(--bg-surface);
  display: flex;
  gap: 8px;
  align-items: flex-end;
  min-width: 0;
  max-width: 100%;
}

.composer .textarea {
  flex: 1;
  min-width: 0;
}

.composer button {
  flex-shrink: 0;
  white-space: nowrap;
}

.budget-control {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 11.5px;
  color: var(--ink-secondary);
}

.mini-stats {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 6px;
  margin-bottom: 12px;
}

.mini-stats > div {
  background: var(--bg-recessed);
  padding: 7px 9px;
  border-radius: var(--radius-sm);
  display: flex;
  flex-direction: column;
}

.mini-stats .k {
  font-size: 10px;
  color: var(--ink-muted);
}

.mini-stats .v {
  font-size: 13px;
  font-weight: 600;
}

.inspector-section {
  margin-bottom: 14px;
}

.section-head {
  font-size: 11.5px;
  font-weight: 600;
  color: var(--ink-secondary);
  margin-bottom: 6px;
  display: flex;
  align-items: center;
  gap: 5px;
}

.trace-item {
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-sm);
  padding: 8px 9px;
  margin-bottom: 6px;
  background: var(--bg-canvas);
}

.trace-top {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 6px;
  margin-bottom: 4px;
}

.trace-content {
  font-size: 12.5px;
}

.empty-hint,
.muted-line {
  font-size: 12px;
  color: var(--ink-muted);
  padding: 10px 4px;
}

.mobile-pane-tabs {
  display: none;
}

@media (max-width: 1120px) {
  .workbench {
    display: flex;
    flex-direction: column;
    overflow: hidden;
  }

  .mobile-pane-tabs {
    display: grid;
    grid-template-columns: repeat(3, minmax(0, 1fr));
    gap: 6px;
    padding: 8px 10px;
    border-bottom: 1px solid var(--border-subtle);
    background: var(--bg-surface);
    flex-shrink: 0;
  }

  .mobile-tab-btn {
    border: 1px solid var(--border-subtle);
    background: var(--bg-canvas);
    color: var(--ink-secondary);
    border-radius: var(--radius-sm);
    padding: 6px 8px;
    font-size: 12px;
    font-weight: 500;
    font-family: inherit;
    cursor: pointer;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  .mobile-tab-btn.active {
    background: var(--accent-soft);
    color: var(--ink-primary);
    border-color: var(--accent);
    font-weight: 600;
  }

  .sessions-col,
  .chat-col,
  .inspector-col {
    display: none;
    border: 0;
    flex: 1;
    min-height: 0;
    max-height: none;
    min-width: 0;
    max-width: 100%;
  }

  .sessions-col.mobile-pane-active,
  .chat-col.mobile-pane-active,
  .inspector-col.mobile-pane-active {
    display: flex;
  }

  .messages-scroll {
    padding: 12px;
  }

  .msg-row {
    max-width: 100%;
    min-width: 0;
  }

  .composer {
    padding: 8px 10px;
  }
}
</style>
