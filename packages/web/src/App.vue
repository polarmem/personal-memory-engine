<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import {
  Activity,
  Brain,
  Clock,
  Cpu,
  Database,
  LogOut,
  Menu,
  MessageSquare,
  Moon,
  Network,
  Search,
  Shield,
  Sun,
  User as UserIcon,
  X,
} from 'lucide-vue-next';
import type { ModelRoutingConfig, ProviderId, User } from '@pme/shared';
import { api, ApiError } from './api/client';
import { useI18n } from './utils/i18n';
import ChatWorkbenchView from './views/ChatWorkbenchView.vue';
import MemoryCenterView from './views/MemoryCenterView.vue';
import ProfileView from './views/ProfileView.vue';
import TimelineView from './views/TimelineView.vue';
import KnowledgeGraphView from './views/KnowledgeGraphView.vue';
import RetrievalLabView from './views/RetrievalLabView.vue';
import ConsolidationView from './views/ConsolidationView.vue';
import ModelsSpendView from './views/ModelsSpendView.vue';
import PrivacyMcpView from './views/PrivacyMcpView.vue';

type ViewKey =
  | 'chat'
  | 'profile'
  | 'timeline'
  | 'memories'
  | 'graph'
  | 'retrieval'
  | 'consolidation'
  | 'models'
  | 'privacy';

const activeView = ref<ViewKey>('chat');
const mobileDrawerOpen = ref(false);
const theme = ref<'light' | 'dark'>('light');

const checkingAuth = ref(true);
const user = ref<User | null>(null);
const authMode = ref<'login' | 'register'>('login');
const authEmail = ref('');
const authPassword = ref('');
const authBootstrap = ref('');
const authError = ref('');
const authSubmitting = ref(false);

const pendingCount = ref(0);
const todayUsd = ref(0);
const modelConfig = ref<ModelRoutingConfig | null>(null);

const QUICK_MODELS: Array<{ provider: ProviderId; model: string; label: string }> = [
  { provider: 'mock', model: 'pme-synthetic-v1', label: 'Mock · Synthetic (Offline)' },
  { provider: 'workers_ai', model: '@cf/meta/llama-3.1-8b-instruct-fast', label: 'Workers AI · Llama 3.1 8B (Free)' },
  { provider: 'workers_ai', model: '@cf/qwen/qwen2.5-coder-32b-instruct', label: 'Workers AI · Qwen 2.5 32B (Free)' },
  { provider: 'workers_ai', model: '@cf/google/gemma-4-26b-a4b-it', label: 'Workers AI · Gemma 4 26B (Free)' },
  { provider: 'gemini', model: 'gemini-3.8-flash', label: 'Gemini · 3.8 Flash' },
  { provider: 'openai', model: 'gpt-6-luna', label: 'OpenAI · GPT-6 Luna' },
  { provider: 'anthropic', model: 'claude-sonnet-5.5', label: 'Anthropic · Claude Sonnet 5.5' },
  { provider: 'deepseek', model: 'deepseek-flash', label: 'DeepSeek · Flash' },
  { provider: 'ollama', model: 'qwen2.5:1.5b', label: 'Ollama · Local (qwen2.5:1.5b)' },
];

const { locale, toggleLocale, tx } = useI18n();

const viewTitle = computed(() => {
  const map: Record<ViewKey, [string, string]> = {
    chat: ['AI 聊天工作台 · Chat Workbench', 'Chat Workbench'],
    profile: ['个人画像 · Personal Profile', 'Personal Profile'],
    timeline: ['历史对话时间轴 · Episodic Timeline', 'Episodic Timeline'],
    memories: ['个人记忆管理中心 · Memory Registry', 'Memory Registry'],
    graph: ['交互式知识图谱 · Memory Graph', 'Interactive Memory Graph'],
    retrieval: ['记忆检索可视化 · Retrieval Lab', 'Retrieval Lab'],
    consolidation: ['记忆提取与巩固 · Consolidation', 'Memory Consolidation'],
    models: ['模型网关与成本监控 · Models & Spend', 'Models & Spend'],
    privacy: ['数据便携、隐私与 MCP · Privacy & MCP', 'Privacy, Backup & MCP'],
  };
  const pair = map[activeView.value];
  return locale.value === 'en' ? pair[1] : pair[0];
});

const currentQuickModelKey = computed(() => {
  if (!modelConfig.value) return 'mock::pme-synthetic-v1';
  return `${modelConfig.value.chat.provider}::${modelConfig.value.chat.model}`;
});

const hasCustomQuickModel = computed(
  () => !QUICK_MODELS.some((m) => `${m.provider}::${m.model}` === currentQuickModelKey.value),
);

function applyTheme(next: 'light' | 'dark') {
  theme.value = next;
  document.documentElement.setAttribute('data-theme', next);
  try {
    localStorage.setItem('pme_theme', next);
  } catch {
    // ignore storage restrictions
  }
}

function toggleTheme() {
  applyTheme(theme.value === 'light' ? 'dark' : 'light');
}

async function refreshGlobalTelemetry() {
  try {
    const [prof, cfg, usage] = await Promise.all([
      api.getProfile(false),
      api.getModelConfig(),
      api.getUsage(),
    ]);
    pendingCount.value = prof.pendingConfirmationCount;
    modelConfig.value = cfg.config;
    todayUsd.value = usage.todayUsd;
  } catch {
    // non-fatal background telemetry refresh
  }
}

async function switchQuickModel(event: Event) {
  const val = (event.target as HTMLSelectElement).value;
  const [provider, model] = val.split('::') as [ProviderId, string];
  if (!provider || !model) return;
  try {
    const existingParams = modelConfig.value?.chat.params ?? { temperature: 0.4 };
    const res = await api.updateModelConfig({
      chat: { provider, model, params: { ...existingParams } },
    });
    modelConfig.value = res.config;
  } catch (err) {
    console.error('Failed to switch model:', err);
  }
}

async function handleAuthSubmit() {
  authError.value = '';
  authSubmitting.value = true;
  try {
    const res =
      authMode.value === 'register'
        ? await api.register({
            email: authEmail.value.trim(),
            password: authPassword.value,
            ...(authBootstrap.value.trim() ? { bootstrapSecret: authBootstrap.value.trim() } : {}),
          })
        : await api.login({
            email: authEmail.value.trim(),
            password: authPassword.value,
          });
    api.setSession(res.csrfToken, res.sessionToken ?? '');
    user.value = res.user;
    authPassword.value = '';
    await refreshGlobalTelemetry();
  } catch (err) {
    if (err instanceof ApiError) {
      authError.value = err.message;
      if (err.status === 409 && authMode.value === 'register') {
        authMode.value = 'login';
      }
    } else {
      authError.value = '网络请求失败，请检查后端 Worker 服务状态';
    }
  } finally {
    authSubmitting.value = false;
  }
}

async function handleLogout() {
  try {
    await api.logout();
  } catch {
    // ignore
  }
  api.clearSession();
  user.value = null;
}

function selectView(v: ViewKey) {
  activeView.value = v;
  mobileDrawerOpen.value = false;
}

onMounted(async () => {
  try {
    const saved = localStorage.getItem('pme_theme');
    if (saved === 'dark' || saved === 'light') {
      applyTheme(saved);
    } else if (window.matchMedia('(prefers-color-scheme: dark)').matches) {
      applyTheme('dark');
    }
  } catch {
    // ignore
  }

  try {
    const session = await api.me();
    api.setSession(session.csrfToken, session.sessionToken ?? '');
    user.value = session.user;
    await refreshGlobalTelemetry();
  } catch {
    user.value = null;
  } finally {
    checkingAuth.value = false;
  }
});
</script>

<template>
  <!-- Loading -->
  <div v-if="checkingAuth" class="auth-screen">
    <div class="auth-card panel">
      <div class="panel-body mono" style="text-align: center; color: var(--ink-secondary)">
        INITIALIZING PERSONAL MEMORY ENGINE…
      </div>
    </div>
  </div>

  <!-- Default-Deny Auth Gate (Architectural Split-Screen Vault) -->
  <div v-else-if="!user" class="auth-viewport">
    <div class="auth-grid-bg" aria-hidden="true" />
    <div class="auth-ambient-glow" aria-hidden="true" />

    <div class="auth-topbar">
      <div class="brand-mark">
        <span class="brand-emblem"><Brain :size="15" /></span>
        <span>Personal Memory Engine</span>
        <span class="brand-tag">HWM-L1</span>
      </div>
      <div style="display: flex; gap: 6px; align-items: center">
        <button class="btn btn-ghost btn-sm mono" @click="toggleLocale" title="Switch Language">
          {{ locale === 'en' ? '中文' : 'EN' }}
        </button>
        <button class="btn btn-ghost btn-sm" @click="toggleTheme" :title="tx('切换深色/浅色模式', 'Toggle Light/Dark Theme')">
          <Sun v-if="theme === 'dark'" :size="15" />
          <Moon v-else :size="15" />
        </button>
      </div>
    </div>

    <div class="auth-stage">
      <!-- Left Editorial Constellation Hero -->
      <section class="auth-hero">
        <div class="hero-kicker mono">
          <span class="status-dot" />
          HIERARCHICAL WORLD MEMORY · LAYER 1
        </div>

        <h1 class="hero-title">
          Your personal memory,<br />
          <span class="hero-title-accent">independent of every AI vendor.</span>
        </h1>

        <p class="hero-desc">
          {{
            tx(
              '持续积累你的偏好、知识背景、人生经历与长期目标。无论切换 DeepSeek、Gemini、OpenAI、Claude、Workers AI 还是本地 Ollama，记忆始终完整继承、可溯源、受加密保护。',
              'Continuously accumulate, structure, and verify your preferences, knowledge, projects, and relationships. Switch freely across DeepSeek, Gemini, OpenAI, Claude, Workers AI, or Ollama—your memory stays encrypted, traceable, and yours.',
            )
          }}
        </p>

        <!-- Animated Orbital Memory Constellation SVG -->
        <div class="constellation-frame" aria-hidden="true">
          <svg viewBox="0 0 420 210" class="constellation-svg">
            <defs>
              <radialGradient id="coreHalo" cx="50%" cy="50%" r="50%">
                <stop offset="0%" stop-color="var(--accent)" stop-opacity="0.34" />
                <stop offset="100%" stop-color="var(--accent)" stop-opacity="0" />
              </radialGradient>
            </defs>

            <!-- Subtle precision grid crosshairs -->
            <line x1="210" y1="8" x2="210" y2="202" class="svg-axis" />
            <line x1="16" y1="105" x2="404" y2="105" class="svg-axis" />

            <!-- Concentric orbital tracks -->
            <ellipse cx="210" cy="105" rx="168" ry="74" class="svg-orbit svg-orbit-outer" />
            <ellipse cx="210" cy="105" rx="112" ry="50" class="svg-orbit svg-orbit-mid" />
            <circle cx="210" cy="105" r="46" fill="url(#coreHalo)" />

            <!-- Synaptic edges -->
            <g class="svg-links">
              <line x1="210" y1="105" x2="74" y2="54" />
              <line x1="210" y1="105" x2="346" y2="56" />
              <line x1="210" y1="105" x2="88" y2="162" />
              <line x1="210" y1="105" x2="334" y2="158" />
              <line x1="74" y1="54" x2="88" y2="162" class="svg-link-dim" />
              <line x1="346" y1="56" x2="334" y2="158" class="svg-link-dim" />
            </g>

            <!-- Traveling memory retrieval pulses -->
            <circle r="3" class="svg-pulse">
              <animateMotion dur="4.2s" repeatCount="indefinite" path="M 74 54 L 210 105 L 346 56" />
            </circle>
            <circle r="2.6" class="svg-pulse svg-pulse-2">
              <animateMotion dur="5.4s" repeatCount="indefinite" path="M 334 158 L 210 105 L 88 162" />
            </circle>

            <!-- Semantic satellite nodes -->
            <g class="svg-node">
              <circle cx="74" cy="54" r="5" />
              <text x="74" y="39" text-anchor="middle">EPISODIC</text>
            </g>
            <g class="svg-node">
              <circle cx="346" cy="56" r="5" />
              <text x="346" y="41" text-anchor="middle">SEMANTIC</text>
            </g>
            <g class="svg-node">
              <circle cx="88" cy="162" r="5" />
              <text x="88" y="182" text-anchor="middle">GRAPH · 2-HOP</text>
            </g>
            <g class="svg-node">
              <circle cx="334" cy="158" r="5" />
              <text x="334" y="178" text-anchor="middle">MCP · 2025-03</text>
            </g>

            <!-- Central Core -->
            <circle cx="210" cy="105" r="22" class="svg-core-ring" />
            <circle cx="210" cy="105" r="8" class="svg-core-dot" />
            <text x="210" y="143" text-anchor="middle" class="svg-core-label">PME VAULT</text>
          </svg>
        </div>

        <div class="hero-specs mono">
          <div class="spec-pill">D1 + FTS5 + BGE-M3</div>
          <div class="spec-pill">AES-256-GCM KEY VAULT</div>
          <div class="spec-pill">ZERO-LOCK-IN MCP</div>
        </div>
      </section>

      <!-- Right Frosted Auth Card -->
      <section class="auth-card-wrap">
        <div class="auth-card">
          <div class="auth-card-rim" aria-hidden="true" />
          <div class="auth-card-head">
            <div class="auth-card-title">
              {{ authMode === 'login' ? tx('解锁你的个人记忆空间', 'Unlock Your Memory Vault') : tx('初始化所有者空间', 'Initialize Owner Workspace') }}
            </div>
            <div class="auth-card-sub">
              {{ tx('默认拒绝匿名访问 · PBKDF2-SHA256 · 服务端加密密钥库', 'Default-Deny Auth · PBKDF2-SHA256 · AES-256-GCM Key Vault') }}
            </div>
          </div>

          <div class="auth-segmented">
            <button
              type="button"
              class="seg-btn"
              :class="{ active: authMode === 'login' }"
              @click="authMode = 'login'; authError = ''"
            >
              {{ tx('登录 · Sign In', 'Sign In') }}
            </button>
            <button
              type="button"
              class="seg-btn"
              :class="{ active: authMode === 'register' }"
              @click="authMode = 'register'; authError = ''"
            >
              {{ tx('注册 · Register', 'Register') }}
            </button>
          </div>

          <form @submit.prevent="handleAuthSubmit" class="auth-form">
            <label class="field-label">
              <span>Owner Email</span>
              <input
                v-model="authEmail"
                type="email"
                class="input auth-input"
                required
                autocomplete="username"
                placeholder="you@example.com"
              />
            </label>
            <label class="field-label">
              <span>Password <span class="mono" style="color: var(--ink-muted)">(min 12 chars)</span></span>
              <input
                v-model="authPassword"
                type="password"
                class="input auth-input"
                required
                :minlength="authMode === 'register' ? 12 : 1"
                autocomplete="current-password"
                :placeholder="tx('输入密码…', 'Enter password…')"
              />
            </label>
            <label v-if="authMode === 'register'" class="field-label">
              <span>Bootstrap Secret <span style="color: var(--ink-muted)">{{ tx('(邀请保护密钥)', '(optional invite key)') }}</span></span>
              <input v-model="authBootstrap" type="password" class="input auth-input" :placeholder="tx('输入服务器配置的邀请密钥', 'Enter bootstrap secret if configured')" />
            </label>

            <div v-if="authError" class="alert-banner alert-warn">{{ authError }}</div>

            <button type="submit" class="btn btn-primary auth-submit-btn" :disabled="authSubmitting">
              {{ authSubmitting ? 'Authenticating…' : authMode === 'register' ? tx('创建个人记忆空间', 'Create Memory Vault') : tx('进入工作空间', 'Enter Workspace') }}
            </button>
          </form>

          <div class="auth-card-foot mono">
            <span>HTTPS ONLY</span>
            <span>·</span>
            <span>MULTI-MODEL</span>
            <span>·</span>
            <span>SOVEREIGN DATA</span>
          </div>
        </div>
      </section>
    </div>
  </div>

  <!-- Authenticated Workspace Shell -->
  <div v-else class="app-shell">
    <div
      class="drawer-backdrop"
      :class="{ open: mobileDrawerOpen }"
      @click="mobileDrawerOpen = false"
    />

    <aside class="sidebar" :class="{ open: mobileDrawerOpen }">
      <div class="brand-bar">
        <div class="brand-mark">
          <span class="brand-emblem"><Brain :size="14" /></span>
          <span>PME</span>
          <span class="brand-tag">HWM-L1</span>
        </div>
        <button class="btn btn-ghost btn-sm mobile-menu-btn" @click="mobileDrawerOpen = false">
          <X :size="15" />
        </button>
      </div>

      <nav style="flex: 1">
        <div class="nav-group">
          <div class="nav-group-label">Workspace</div>
          <button class="nav-item" :class="{ active: activeView === 'chat' }" @click="selectView('chat')">
            <span class="nav-item-left"><MessageSquare :size="14" /> {{ tx('AI 聊天工作台', 'Chat Workbench') }}</span>
          </button>
          <button class="nav-item" :class="{ active: activeView === 'profile' }" @click="selectView('profile')">
            <span class="nav-item-left"><UserIcon :size="14" /> {{ tx('个人画像', 'Personal Profile') }}</span>
          </button>
          <button class="nav-item" :class="{ active: activeView === 'timeline' }" @click="selectView('timeline')">
            <span class="nav-item-left"><Clock :size="14" /> {{ tx('对话时间轴', 'Episodic Timeline') }}</span>
          </button>
        </div>

        <div class="nav-group">
          <div class="nav-group-label">Memory Engine</div>
          <button class="nav-item" :class="{ active: activeView === 'memories' }" @click="selectView('memories')">
            <span class="nav-item-left"><Database :size="14" /> {{ tx('记忆管理中心', 'Memory Registry') }}</span>
            <span v-if="pendingCount > 0" class="nav-badge" :title="tx('待确认推断', 'Pending confirmation')">{{ pendingCount }}</span>
          </button>
          <button class="nav-item" :class="{ active: activeView === 'graph' }" @click="selectView('graph')">
            <span class="nav-item-left"><Network :size="14" /> {{ tx('交互式知识图谱', 'Memory Graph') }}</span>
          </button>
          <button class="nav-item" :class="{ active: activeView === 'retrieval' }" @click="selectView('retrieval')">
            <span class="nav-item-left"><Search :size="14" /> {{ tx('记忆检索可视化', 'Retrieval Lab') }}</span>
          </button>
          <button class="nav-item" :class="{ active: activeView === 'consolidation' }" @click="selectView('consolidation')">
            <span class="nav-item-left"><Activity :size="14" /> {{ tx('提取与巩固记录', 'Consolidation') }}</span>
          </button>
        </div>

        <div class="nav-group">
          <div class="nav-group-label">Infrastructure</div>
          <button class="nav-item" :class="{ active: activeView === 'models' }" @click="selectView('models')">
            <span class="nav-item-left"><Cpu :size="14" /> {{ tx('模型配置与成本', 'Models & Spend') }}</span>
          </button>
          <button class="nav-item" :class="{ active: activeView === 'privacy' }" @click="selectView('privacy')">
            <span class="nav-item-left"><Shield :size="14" /> {{ tx('数据隐私与 MCP', 'Privacy & MCP') }}</span>
          </button>
        </div>
      </nav>

      <div class="sidebar-footer">
        <div class="mono" style="font-size: 11px; color: var(--ink-secondary); overflow: hidden; text-overflow: ellipsis">
          {{ user.email }}
        </div>
        <button class="btn btn-ghost btn-sm" @click="handleLogout" :title="tx('退出登录', 'Sign out')">
          <LogOut :size="13" />
        </button>
      </div>
    </aside>

    <header class="topbar">
      <div class="topbar-left">
        <button class="btn btn-ghost btn-sm mobile-menu-btn" @click="mobileDrawerOpen = true">
          <Menu :size="16" />
        </button>
        <h1 class="view-title">{{ viewTitle }}</h1>
      </div>

      <div class="topbar-right">
        <select
          class="select mono quick-model-select"
          :value="currentQuickModelKey"
          @change="switchQuickModel"
          :title="tx('切换对话模型（记忆完全共享继承）', 'Switch chat model (memory is shared across all vendors)')"
        >
          <option v-if="hasCustomQuickModel && modelConfig" :value="currentQuickModelKey">
            {{ modelConfig.chat.provider }} · {{ modelConfig.chat.model }}
          </option>
          <option v-for="m in QUICK_MODELS" :key="`${m.provider}::${m.model}`" :value="`${m.provider}::${m.model}`">
            {{ m.label }}
          </option>
        </select>

        <span class="chip chip-neutral mono spend-pill" :title="tx('今日累计费用 / 每日上限', 'Today spend / Daily USD cap')">
          ${{ todayUsd.toFixed(4) }} / ${{ user.dailyUsdLimit.toFixed(2) }}
        </span>

        <button class="btn btn-ghost btn-sm mono" @click="toggleLocale" title="Switch Language">
          {{ locale === 'en' ? '中文' : 'EN' }}
        </button>

        <button class="btn btn-ghost btn-sm" @click="toggleTheme" :title="tx('切换深色/浅色模式', 'Toggle Light/Dark Theme')">
          <Sun v-if="theme === 'dark'" :size="14" />
          <Moon v-else :size="14" />
        </button>
      </div>
    </header>

    <main class="workspace-main">
      <ChatWorkbenchView
        v-if="activeView === 'chat'"
        :active-model="modelConfig?.chat ?? null"
        @telemetry-changed="refreshGlobalTelemetry"
      />
      <MemoryCenterView
        v-else-if="activeView === 'memories'"
        @telemetry-changed="refreshGlobalTelemetry"
      />
      <ProfileView v-else-if="activeView === 'profile'" />
      <TimelineView v-else-if="activeView === 'timeline'" @telemetry-changed="refreshGlobalTelemetry" />
      <KnowledgeGraphView v-else-if="activeView === 'graph'" />
      <RetrievalLabView v-else-if="activeView === 'retrieval'" />
      <ConsolidationView
        v-else-if="activeView === 'consolidation'"
        @telemetry-changed="refreshGlobalTelemetry"
      />
      <ModelsSpendView
        v-else-if="activeView === 'models'"
        @telemetry-changed="refreshGlobalTelemetry"
      />
      <PrivacyMcpView
        v-else-if="activeView === 'privacy'"
        @telemetry-changed="refreshGlobalTelemetry"
      />
    </main>
  </div>
</template>

<style scoped>
.auth-screen {
  min-height: 100vh;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 20px;
}

.auth-viewport {
  position: relative;
  min-height: 100vh;
  display: flex;
  flex-direction: column;
  overflow-x: hidden;
  background: var(--bg-canvas);
}

.auth-grid-bg {
  position: fixed;
  inset: 0;
  pointer-events: none;
  background-image: radial-gradient(var(--border-strong) 1px, transparent 1px);
  background-size: 26px 26px;
  opacity: 0.55;
  mask-image: radial-gradient(ellipse 80% 70% at 50% 45%, #000 35%, transparent 100%);
  -webkit-mask-image: radial-gradient(ellipse 80% 70% at 50% 45%, #000 35%, transparent 100%);
}

.auth-ambient-glow {
  position: fixed;
  inset: 0;
  pointer-events: none;
  background:
    radial-gradient(620px circle at 22% 38%, var(--accent-soft), transparent 62%),
    radial-gradient(480px circle at 82% 72%, rgba(84, 214, 163, 0.06), transparent 60%);
}

.auth-topbar {
  position: relative;
  z-index: 2;
  height: 58px;
  padding: 0 28px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  max-width: 1220px;
  width: 100%;
  margin: 0 auto;
}

.auth-stage {
  position: relative;
  z-index: 2;
  flex: 1;
  display: grid;
  grid-template-columns: minmax(0, 1.15fr) minmax(0, 420px);
  align-items: center;
  gap: 52px;
  max-width: 1180px;
  width: 100%;
  margin: 0 auto;
  padding: 16px 28px 40px;
}

.auth-hero {
  display: flex;
  flex-direction: column;
  gap: 16px;
  animation: authFadeUp 0.55s cubic-bezier(0.22, 1, 0.36, 1) both;
}

.hero-kicker {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  font-size: 11px;
  letter-spacing: 0.1em;
  color: var(--ink-secondary);
}

.status-dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: var(--fact-fg);
  box-shadow: 0 0 10px var(--fact-fg);
}

.hero-title {
  margin: 0;
  font-size: clamp(28px, 3.6vw, 42px);
  line-height: 1.14;
  font-weight: 700;
  letter-spacing: -0.035em;
  color: var(--ink-primary);
}

.hero-title-accent {
  color: var(--accent);
}

.hero-desc {
  margin: 0;
  max-width: 520px;
  font-size: 13.5px;
  line-height: 1.7;
  color: var(--ink-secondary);
}

.constellation-frame {
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-lg);
  background: var(--bg-surface-translucent);
  backdrop-filter: blur(10px);
  -webkit-backdrop-filter: blur(10px);
  padding: 10px 14px;
  box-shadow: var(--shadow-md), var(--rim-highlight);
  max-width: 510px;
}

.constellation-svg {
  width: 100%;
  height: auto;
  display: block;
}

.svg-axis {
  stroke: var(--border-subtle);
  stroke-width: 1;
  stroke-dasharray: 2 4;
}

.svg-orbit {
  fill: none;
  stroke: var(--border-strong);
  stroke-width: 1;
}

.svg-orbit-outer {
  stroke-dasharray: 4 6;
  opacity: 0.65;
}

.svg-orbit-mid {
  stroke-dasharray: 2 4;
  opacity: 0.85;
}

.svg-links line {
  stroke: var(--accent);
  stroke-opacity: 0.32;
  stroke-width: 1.15;
}

.svg-links .svg-link-dim {
  stroke-opacity: 0.14;
  stroke-dasharray: 3 4;
}

.svg-pulse {
  fill: var(--accent);
}

.svg-pulse-2 {
  fill: var(--fact-fg);
}

.svg-node circle {
  fill: var(--bg-surface);
  stroke: var(--accent);
  stroke-width: 1.6;
}

.svg-node text {
  fill: var(--ink-secondary);
  font-family: var(--font-mono);
  font-size: 9.5px;
  letter-spacing: 0.08em;
}

.svg-core-ring {
  fill: var(--bg-surface);
  stroke: var(--accent);
  stroke-width: 1.4;
  stroke-opacity: 0.55;
}

.svg-core-dot {
  fill: var(--accent);
}

.svg-core-label {
  fill: var(--ink-primary);
  font-family: var(--font-mono);
  font-size: 10px;
  font-weight: 600;
  letter-spacing: 0.12em;
}

.hero-specs {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}

.spec-pill {
  font-size: 10.5px;
  letter-spacing: 0.04em;
  padding: 4px 10px;
  border-radius: 999px;
  border: 1px solid var(--border-subtle);
  background: var(--bg-surface);
  color: var(--ink-secondary);
}

.auth-card-wrap {
  width: 100%;
  animation: authFadeUp 0.62s cubic-bezier(0.22, 1, 0.36, 1) 0.06s both;
}

.auth-card {
  position: relative;
  width: 100%;
  border-radius: var(--radius-lg);
  border: 1px solid var(--border-subtle);
  background: var(--bg-surface-translucent);
  backdrop-filter: blur(18px);
  -webkit-backdrop-filter: blur(18px);
  padding: 26px 24px 20px;
  box-shadow: var(--shadow-card), var(--rim-highlight);
  overflow: hidden;
}

.auth-card-rim {
  position: absolute;
  top: 0;
  left: 14%;
  right: 14%;
  height: 1.5px;
  background: linear-gradient(90deg, transparent, var(--accent), transparent);
  opacity: 0.85;
}

.auth-card-head {
  margin-bottom: 18px;
}

.auth-card-title {
  font-size: 18px;
  font-weight: 650;
  letter-spacing: -0.02em;
  color: var(--ink-primary);
}

.auth-card-sub {
  margin-top: 4px;
  font-size: 12px;
  color: var(--ink-muted);
}

.auth-segmented {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 4px;
  padding: 4px;
  border-radius: var(--radius-sm);
  background: var(--bg-recessed);
  border: 1px solid var(--border-subtle);
  margin-bottom: 18px;
}

.seg-btn {
  border: 0;
  background: transparent;
  color: var(--ink-secondary);
  padding: 7px 10px;
  border-radius: 4px;
  font-size: 12.5px;
  font-weight: 500;
  font-family: inherit;
  cursor: pointer;
  transition: background 0.14s ease, color 0.14s ease, box-shadow 0.14s ease;
}

.seg-btn.active {
  background: var(--bg-surface);
  color: var(--ink-primary);
  font-weight: 600;
  box-shadow: var(--shadow-sm);
}

.auth-form {
  display: flex;
  flex-direction: column;
  gap: 13px;
}

.auth-input {
  padding: 9px 11px;
  font-size: 13.5px;
}

.auth-submit-btn {
  width: 100%;
  padding: 10px 14px;
  font-size: 13.5px;
  font-weight: 600;
  margin-top: 4px;
}

.auth-card-foot {
  margin-top: 18px;
  padding-top: 14px;
  border-top: 1px solid var(--border-subtle);
  display: flex;
  justify-content: center;
  gap: 8px;
  font-size: 10px;
  letter-spacing: 0.08em;
  color: var(--ink-muted);
}

@keyframes authFadeUp {
  from {
    opacity: 0;
    transform: translateY(10px);
  }
  to {
    opacity: 1;
    transform: translateY(0);
  }
}

.field-label {
  display: flex;
  flex-direction: column;
  gap: 5px;
  font-size: 12px;
  font-weight: 500;
  color: var(--ink-secondary);
}

.sidebar-footer {
  padding: 10px 12px;
  border-top: 1px solid var(--border-subtle);
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.quick-model-select {
  width: auto;
  max-width: 220px;
  padding: 5px 9px;
  font-size: 12px;
  height: 32px;
  flex-shrink: 1;
}

@media (max-width: 900px) {
  .auth-topbar {
    padding: 0 16px;
  }

  .auth-stage {
    grid-template-columns: 1fr;
    gap: 20px;
    padding: 8px 16px 28px;
    align-content: start;
  }

  .hero-desc,
  .hero-specs {
    display: none;
  }

  .constellation-frame {
    max-width: 100%;
    padding: 6px 10px;
  }

  .auth-card {
    padding: 20px 18px 16px;
  }
}

@media (max-width: 720px) {
  .spend-pill {
    display: none;
  }

  .quick-model-select {
    max-width: 118px;
    font-size: 11px;
    padding: 3px 6px;
  }
}
</style>
