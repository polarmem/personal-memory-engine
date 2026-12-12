<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, watchEffect } from 'vue';
import {
  Activity,
  ArrowRight,
  PanelLeft,
  Eye, EyeOff,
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
import Mark from './Mark.vue';
import Landscape from './Landscape.vue';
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

const groups = computed(() => [
  { title: tx('工作区', 'Workspace'), views: ['chat', 'profile', 'timeline'] as const },
  { title: tx('记忆引擎', 'Memory'), views: ['memories', 'graph', 'retrieval', 'consolidation'] as const },
  { title: tx('设置', 'Settings'), views: ['models', 'privacy'] as const },
]);
const pages = computed(() => ({
  chat: { label: tx('对话', 'Chat'), icon: MessageSquare },
  profile: { label: tx('个人画像', 'Profile'), icon: UserIcon },
  timeline: { label: tx('时间轴', 'Timeline'), icon: Clock },
  memories: { label: tx('记忆库', 'Memories'), icon: Database },
  graph: { label: tx('知识图谱', 'Knowledge graph'), icon: Network },
  retrieval: { label: tx('检索实验室', 'Retrieval lab'), icon: Search },
  consolidation: { label: tx('记忆巩固', 'Consolidation'), icon: Activity },
  models: { label: tx('模型与用量', 'Models & usage'), icon: Cpu },
  privacy: { label: tx('隐私与 MCP', 'Privacy & MCP'), icon: Shield },
}));
const reveal = ref(false);
const switching = ref(false);
const switchError = ref('');
const compact = ref(false);
const drawer = ref<HTMLElement>();
const menuToggle = ref<HTMLButtonElement>();
const content = ref<HTMLElement>();
const narrow = window.matchMedia('(max-width: 900px)');
const isMobile = ref(narrow.matches);

watchEffect(() => {
  document.documentElement.lang = locale.value === 'zh' ? 'zh-CN' : 'en';
  document.title = (user.value ? pages.value[activeView.value].label : tx('个人记忆引擎','Personal Memory Engine')) + ' · PME';
});

function onResize() {
  isMobile.value = narrow.matches;
  mobileDrawerOpen.value = false;
}
onUnmounted(() => narrow.removeEventListener('change', onResize));
async function openNav() {
  mobileDrawerOpen.value = true;
  await nextTick();
  drawer.value?.querySelector<HTMLElement>('.active')?.focus();
}
async function closeNav() {
  mobileDrawerOpen.value = false;
  await nextTick();
  menuToggle.value?.focus();
}
function chooseMode(mode: 'login' | 'register') {
  authMode.value = mode;
  reveal.value = false;
  authError.value = '';
}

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
    if (user.value) user.value.dailyUsdLimit = usage.dailyUsdLimit;
  } catch {
    // non-fatal background telemetry refresh
  }
}

async function switchQuickModel(event: Event) {
  const val = (event.target as HTMLSelectElement).value;
  const [provider, model] = val.split('::') as [ProviderId, string];
  if (!provider || !model || switching.value) return;
  switching.value = true;
  switchError.value = '';
  try {
    const existingParams = modelConfig.value?.chat.params ?? { temperature: 0.4 };
    const res = await api.updateModelConfig({
      chat: { provider, model, params: { ...existingParams } },
    });
    modelConfig.value = res.config;
  } catch (err) {
    (event.target as HTMLSelectElement).value = currentQuickModelKey.value;
    switchError.value = err instanceof ApiError ? err.message : tx('模型切换失败','Could not switch model');
  } finally {
    switching.value = false;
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
    authBootstrap.value = '';
    reveal.value = false;
    await refreshGlobalTelemetry();
  } catch (err) {
    if (err instanceof ApiError) {
      authError.value = err.message;
      if (err.status === 409 && authMode.value === 'register') {
        authMode.value = 'login';
      }
    } else {
      authError.value = tx('无法连接服务，请稍后重试。', 'Connection failed. Please try again.');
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
  mobileDrawerOpen.value = false;
  activeView.value = 'chat';
  modelConfig.value = null;
  pendingCount.value = 0;
  todayUsd.value = 0;
  switchError.value = '';
  user.value = null;
}

function selectView(v: ViewKey) {
  activeView.value = v;
  mobileDrawerOpen.value = false;
  void nextTick(() => {
    content.value?.scrollTo(0, 0);
    content.value?.focus({ preventScroll: true });
  });
}

onMounted(async () => {
  narrow.addEventListener('change', onResize);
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
  <div v-if="checkingAuth" class="splash" role="status" :aria-label="tx('载入中', 'Loading')"><Mark /></div>

  <div v-else-if="!user" class="gate">
    <header class="gate-header">
      <div class="signature"><Mark /> PME <span>Personal Memory Engine</span></div>
      <div class="toolbar">
        <button class="btn btn-ghost locale-toggle" @click="toggleLocale" aria-label="Switch language">
          {{ locale === 'en' ? '中文' : 'EN' }}
        </button>
        <button class="btn btn-ghost theme-toggle" @click="toggleTheme" :aria-label="tx('切换主题','Toggle theme')">
          <Sun v-if="theme === 'dark'" :size="18"/><Moon v-else :size="18"/>
        </button>
      </div>
    </header>
    <div class="print" aria-hidden="true">
      <div class="print-copy">
        <div class="folio">01 <span/> HWM &nbsp; / &nbsp; PME</div>
        <p>{{ tx('记忆自有来处。', 'A place for memory.') }}</p>
        <span>{{ tx('换一个模型，接着上次的对话。', 'Switch models. Keep the thread.') }}</span>
      </div>
      <Landscape/>
    </div>
    <main class="gate-form">
      <div class="auth-card">
        <h1>{{ authMode === 'login' ? tx('欢迎回来', 'Welcome back') : tx('创建账户', 'Create an account') }}</h1>
        <p>{{ authMode === 'login' ? tx('登录你的个人记忆空间。', 'Sign in to your personal memory space.') : tx('设置所有者邮箱与密码。', 'Set your owner email and password.') }}</p>
        <form class="auth-form" @submit.prevent="handleAuthSubmit">
          <label class="field">
            {{ tx('邮箱','Email') }}
            <input class="input auth-input" v-model="authEmail" type="email" required autocomplete="username" placeholder="you@example.com" />
          </label>
          <div class="field">
            <label for="auth-pw">{{ tx('密码','Password') }}</label>
            <div class="secret">
              <input id="auth-pw" class="input auth-input" v-model="authPassword" :type="reveal ? 'text' : 'password'" required
                :minlength="authMode === 'register' ? 12 : 1" :autocomplete="authMode === 'register' ? 'new-password' : 'current-password'"
                :placeholder="authMode === 'register' ? tx('至少 12 位', 'At least 12 characters') : tx('输入密码', 'Enter password')" />
              <button type="button" class="btn btn-ghost" :aria-label="reveal ? tx('隐藏密码','Hide password') : tx('显示密码','Show password')" @click="reveal = !reveal">
                <EyeOff v-if="reveal" :size="17"/><Eye v-else :size="17"/>
              </button>
            </div>
          </div>
          <label v-if="authMode === 'register'" class="field">
            {{ tx('邀请密钥（如已配置）','Invitation key (if required)') }}
            <input v-model="authBootstrap" type="password" class="input auth-input" autocomplete="off" placeholder="Bootstrap Secret" />
          </label>
          <div v-if="authError" role="alert" class="alert-banner alert-warn">{{ authError }}</div>
          <button class="btn btn-primary auth-submit-btn" type="submit" :disabled="authSubmitting">
            {{ authSubmitting ? tx('验证中…','Checking…') : authMode === 'register' ? tx('创建账户','Create account') : tx('登录','Sign in') }}
            <ArrowRight :size="17" />
          </button>
        </form>
        <div class="gate-alternative">
          {{ authMode === 'login' ? tx('第一次使用？','New here?') : tx('已有账户？','Have an account?') }}
          <button type="button" class="text-button seg-btn" :disabled="authSubmitting"
            @click="chooseMode(authMode === 'login' ? 'register' : 'login')">
            {{ authMode === 'login' ? tx('注册', 'Create an account') : tx('登录','Sign in') }}
          </button>
        </div>
      </div>
    </main>
  </div>

  <div v-else class="app-shell" :class="{ compact: compact && !isMobile }" @keydown.esc="mobileDrawerOpen && closeNav()">
    <div v-if="mobileDrawerOpen" class="drawer-backdrop" @click="closeNav" />
    <aside ref="drawer" class="sidebar" :class="{ open: mobileDrawerOpen }" id="workspace-navigation"
      :inert="isMobile && !mobileDrawerOpen" :aria-label="tx('导航','Navigation')">
      <div class="brand-bar">
        <div class="signature"><Mark /><span>PME</span></div>
        <button v-if="isMobile" class="btn btn-ghost mobile-menu-btn" :aria-label="tx('关闭菜单','Close navigation')" @click="closeNav"><X :size="19"/></button>
      </div>
      <nav>
        <section v-for="group in groups" :key="group.views[0]" class="nav-group" :aria-label="group.title">
          <h2 class="nav-group-label">{{ group.title }}</h2>
          <button v-for="id in group.views" :key="id" class="nav-item" :class="{ active: activeView === id }"
            :data-view="id" :aria-current="activeView === id ? 'page' : undefined" :title="pages[id].label" :aria-label="pages[id].label" @click="selectView(id)">
            <component :is="pages[id].icon" :size="17" />
            <span>{{ pages[id].label }}</span>
            <span v-if="id === 'memories' && pendingCount" class="nav-badge" :title="tx('待确认', 'Pending review')">{{ pendingCount }}</span>
          </button>
        </section>
      </nav>
      <div class="sidebar-footer">
        <div class="identity">
          <span class="avatar">{{ user.email.slice(0,1).toUpperCase() }}</span>
          <span class="account">{{ user.email }}</span>
        </div>
        <button class="btn btn-ghost" @click="handleLogout" :aria-label="tx('退出登录', 'Sign out')" :title="tx('退出登录', 'Sign out')"><LogOut :size="16" /></button>
      </div>
    </aside>
    <header class="topbar" :inert="mobileDrawerOpen">
      <div class="toolbar title-group">
        <button v-if="isMobile" ref="menuToggle" class="btn btn-ghost mobile-menu-btn" @click="openNav"
          :aria-expanded="mobileDrawerOpen" aria-controls="workspace-navigation" :aria-label="tx('打开导航','Open navigation')"><Menu :size="19" /></button>
        <button v-else class="btn btn-ghost" @click="compact = !compact" :aria-expanded="!compact" aria-controls="workspace-navigation"
          :aria-label="tx('展开或收起导航','Toggle sidebar')"><PanelLeft :size="17" /></button>
        <h1 class="view-title">{{ pages[activeView].label }}</h1>
      </div>
      <div class="toolbar topbar-right">
        <select class="select quick-model-select" :value="currentQuickModelKey" @change="switchQuickModel"
          :disabled="switching || !modelConfig" :aria-label="tx('对话模型','Chat model')" :title="modelConfig?.chat.model">
          <option v-if="!modelConfig" :value="currentQuickModelKey">{{ tx('模型未就绪','No model') }}</option>
          <option v-else-if="hasCustomQuickModel" :value="currentQuickModelKey">{{ modelConfig.chat.provider }} · {{ modelConfig.chat.model }}</option>
          <option v-for="m in QUICK_MODELS" :key="m.provider + m.model" :value="m.provider + '::' + m.model">{{ m.label }}</option>
        </select>
        <span class="spend-pill mono" :title="tx('今日费用 / 每日上限','Today / daily limit')">
          ${{ todayUsd.toFixed(4) }} / ${{ user.dailyUsdLimit.toFixed(2) }}
        </span>
        <button class="btn btn-ghost locale-toggle" @click="toggleLocale" aria-label="Switch language">{{ locale === 'en' ? '中文' : 'EN' }}</button>
        <button class="btn btn-ghost theme-toggle" @click="toggleTheme" :aria-label="tx('切换主题','Toggle theme')">
          <Sun v-if="theme === 'dark'" :size="17" /><Moon v-else :size="17" />
        </button>
      </div>
    </header>
    <main class="workspace-main" ref="content" tabindex="-1" :inert="mobileDrawerOpen" :aria-label="pages[activeView].label">
      <div v-if="switchError" role="alert" class="alert-banner alert-warn">{{ switchError }}
        <button class="text-button" @click="switchError = ''">{{ tx('关闭','Dismiss') }}</button>
      </div>
      <ChatWorkbenchView
        v-if="activeView === 'chat'"
        :active-model="modelConfig?.chat ?? null"
        @telemetry-changed="refreshGlobalTelemetry"
      />
      <MemoryCenterView
        v-else-if="activeView === 'memories'"
        @telemetry-changed="refreshGlobalTelemetry"
      />
      <ProfileView v-else-if="activeView === 'profile'" @telemetry-changed="refreshGlobalTelemetry" />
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
