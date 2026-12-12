<script setup lang="ts">
import { onMounted, ref } from 'vue';
import { KeyRound, Save, Trash2, SlidersHorizontal, ReceiptText } from 'lucide-vue-next';
import type { ModelRoutingConfig, ProviderCredentialMeta, ProviderId } from '@pme/shared';
import { api, ApiError, type UsageSummaryResponse } from '../api/client';

import { useI18n } from '../utils/i18n';

const { tx, locale } = useI18n();
const loading = ref(true);
const saving = ref(false);
const managing = ref(false);
const routes = ['chat', 'extraction', 'embedding'] as const;
function routeName(key: typeof routes[number]) {
  if (key === 'chat') return tx('对话','Chat');
  if (key === 'extraction') return tx('记忆提取','Extraction');
  return tx('向量化','Embedding');
}
const emit = defineEmits<{ (e: 'telemetry-changed'): void }>();

const PROVIDERS: ProviderId[] = ['mock', 'openai', 'gemini', 'anthropic', 'deepseek', 'ollama', 'workers_ai'];
const COMMERCIAL_PROVIDERS: Array<'openai' | 'gemini' | 'anthropic' | 'deepseek'> = [
  'openai',
  'gemini',
  'anthropic',
  'deepseek',
];

const config = ref<ModelRoutingConfig | null>(null);
const keys = ref<ProviderCredentialMeta[]>([]);
const usage = ref<UsageSummaryResponse | null>(null);
const dailyUsdLimit = ref(2.0);

const keyProvider = ref<'openai' | 'gemini' | 'anthropic' | 'deepseek'>('openai');
const keySecret = ref('');
const systemPromptDraft = ref('');
const notice = ref('');
const errorMsg = ref('');

const PERSONA_PRESETS: Array<{ label: string; prompt: string }> = [
  {
    label: '默认清晰助手',
    prompt: '',
  },
  {
    label: '猫娘女仆风格',
    prompt:
      '请采用轻松可爱的动漫猫娘女仆对话风格与我交流：称呼我为「主人」，语气亲切温柔、轻快俏皮，可以自然带一点「喵~」等语气词；但在讨论代码、技术或事实问题时仍保持严谨、准确、有帮助。',
  },
  {
    label: '冷静架构师',
    prompt:
      '请以冷静、直奔主题的首席系统架构师风格与我交流：先给结论，再用结构化要点列出依据、权衡与风险，避免客套废话。',
  },
];

async function loadAll() {
  loading.value = true;
  errorMsg.value = '';
  try {
    const [cfg, u] = await Promise.all([api.getModelConfig(), api.getUsage()]);
    config.value = cfg.config;
    systemPromptDraft.value = cfg.config.chat.params.systemPrompt ?? '';
    keys.value = cfg.keys;
    usage.value = u;
    dailyUsdLimit.value = u.dailyUsdLimit;
  } catch (err) {
    errorMsg.value = err instanceof ApiError ? err.message : tx('无法加载模型和用量。','Unable to load models and usage.');
  } finally {
    loading.value = false;
  }
}

async function saveConfig() {
  if (!config.value || saving.value || managing.value) return;
  saving.value = true;
  errorMsg.value = '';
  notice.value = '';
  try {
    const trimmedPrompt = systemPromptDraft.value.trim();
    const nextChatParams = { ...config.value.chat.params };
    if (trimmedPrompt) nextChatParams.systemPrompt = trimmedPrompt;
    else delete nextChatParams.systemPrompt;

    const res = await api.updateModelConfig({
      chat: { ...config.value.chat, params: nextChatParams },
      extraction: config.value.extraction,
      embedding: config.value.embedding,
      dailyUsdLimit: dailyUsdLimit.value,
    });
    config.value = res.config;
    systemPromptDraft.value = res.config.chat.params.systemPrompt ?? '';
    if (usage.value) usage.value.dailyUsdLimit = dailyUsdLimit.value;
    notice.value = tx('模型、对话预设和每日上限已保存。','Models, instructions and daily cap saved.');
    emit('telemetry-changed');
  } catch (err) {
    errorMsg.value = err instanceof ApiError ? err.message : tx('保存失败。','Could not save settings.');
  } finally {
    saving.value = false;
  }
}

async function saveKey() {
  if (!keySecret.value.trim() || saving.value || managing.value) return;
  managing.value = true;
  errorMsg.value = '';
  notice.value = '';
  try {
    const res = await api.saveProviderKey(keyProvider.value, keySecret.value.trim());
    keySecret.value = '';
    keys.value = [...keys.value.filter(k => k.provider !== res.credential.provider), res.credential];
    notice.value = res.credential.provider + tx(' 密钥已加密保存。',' key saved securely.');
  } catch (err) {
    errorMsg.value = err instanceof ApiError ? err.message : tx('密钥保存失败。','Could not save this key.');
  } finally {
    managing.value = false;
  }
}

async function removeKey(provider: 'openai' | 'gemini' | 'anthropic' | 'deepseek') {
  if (saving.value || managing.value || !window.confirm(tx('移除该服务的密钥？','Remove this provider key?') + ' ' + provider)) return;
  managing.value = true;
  errorMsg.value = '';
  notice.value = '';
  try {
    await api.deleteProviderKey(provider);
    keys.value = keys.value.filter(k => k.provider !== provider);
    notice.value = provider + tx(' 密钥已移除。',' key removed.');
  } catch (err) {
    errorMsg.value = err instanceof ApiError ? err.message : tx('密钥移除失败。','Could not remove this key.');
  } finally {
    managing.value = false;
  }
}

onMounted(loadAll);
</script>

<template>
  <div class="page-pad">
    <div v-if="loading" class="empty-state" role="status">{{ tx('加载模型和用量…','Loading models and usage…') }}</div>
    <div v-if="notice" class="alert-banner alert-ok" role="status">{{ notice }}</div>
    <div v-if="errorMsg" class="alert-banner alert-warn row between" role="alert">
      {{ errorMsg }}<button v-if="!config" class="btn btn-sm" @click="loadAll">{{ tx('重试','Retry') }}</button>
    </div>
    <div class="kpi-strip" v-if="usage">
      <div class="kpi-cell">
        <div class="kpi-label">{{ tx('今日费用 / 上限','Spent today / cap') }}</div>
        <div class="kpi-value">${{ usage.todayUsd.toFixed(4) }} <small>/ ${{ usage.dailyUsdLimit.toFixed(2) }}</small></div>
      </div>
      <div class="kpi-cell"><div class="kpi-label">{{ tx('累计输入 Token','Input tokens') }}</div><div class="kpi-value">{{ usage.totalInputTokens.toLocaleString() }}</div></div>
      <div class="kpi-cell"><div class="kpi-label">{{ tx('累计输出 Token','Output tokens') }}</div><div class="kpi-value">{{ usage.totalOutputTokens.toLocaleString() }}</div></div>
      <div class="kpi-cell"><div class="kpi-label">{{ tx('已存密钥','Saved keys') }}</div><div class="kpi-value">{{ keys.length }}</div></div>
    </div>
    <div class="two-col" v-if="config">
      <form class="panel" @submit.prevent="saveConfig">
        <div class="panel-header"><h2 class="panel-title"><SlidersHorizontal :size="17"/>{{ tx('模型路由','Model routing') }}</h2></div>
        <fieldset class="panel-body stack" :disabled="saving">
          <div v-for="r in routes" :key="r" class="route-grid">
            <label :for="'provider-'+r">{{ routeName(r) }}</label>
            <select v-model="config[r].provider" class="select" :id="'provider-'+r" :aria-label="routeName(r) + tx('服务商',' provider')">
              <option v-for="p in PROVIDERS" :key="p" :value="p">{{ p }}</option>
            </select>
            <input v-model="config[r].model" class="input mono" :aria-label="routeName(r) + tx('模型',' model')" :placeholder="tx('模型 ID','Model ID')" required />
          </div>
          <div class="row between rule">
            <label for="instructions">{{ tx('对话预设','Chat instructions') }}</label>
            <div class="row">
              <button v-for="(preset,i) in PERSONA_PRESETS" :key="preset.label" type="button" class="btn btn-sm"
                :aria-pressed="preset.prompt === systemPromptDraft" @click="systemPromptDraft = preset.prompt">
                {{ tx(preset.label, ['Default','Cat maid','Architect'][i] ?? preset.label) }}
              </button>
            </div>
          </div>
          <textarea id="instructions" v-model="systemPromptDraft" class="textarea" rows="3" maxlength="4096"
            :placeholder="tx('称呼、表达方式或回复格式。切换模型后仍然生效，与长期记忆分开保存。','Tone, names or formatting. Kept across models, separate from memories.')" />
          <div class="row between">
            <label class="toolbar">{{ tx('每日费用上限 (USD)','Daily cap (USD)') }}
              <input v-model.number="dailyUsdLimit" type="number" min="0" max="500" step="any" class="input limit" required />
            </label>
            <button class="btn btn-primary" :disabled="saving || managing"><Save :size="15"/>{{ saving ? tx('保存中…','Saving…') : tx('保存设置','Save settings') }}</button>
          </div>
        </fieldset>
      </form>
      <section class="panel">
        <div class="panel-header"><h2 class="panel-title"><KeyRound :size="17"/>{{ tx('API 密钥','API keys') }}</h2></div>
        <form class="panel-body stack" @submit.prevent="saveKey">
          <p class="muted">{{ tx('使用官方 API 密钥，不使用 CLI 订阅凭据。密钥在服务端以 AES-256-GCM 加密，保存后只显示尾号。','Use official API keys, not CLI credentials. Keys are encrypted server-side with AES-256-GCM. Only the suffix is shown.') }}</p>
          <label class="field">{{ tx('服务商','Provider') }}
            <select v-model="keyProvider" class="select" :disabled="managing">
              <option v-for="p in COMMERCIAL_PROVIDERS" :key="p" :value="p">{{ p }}</option>
            </select>
          </label>
          <label class="field">{{ tx('密钥','Key') }}
            <input v-model="keySecret" type="password" class="input" autocomplete="off" autocapitalize="off" spellcheck="false" :disabled="managing" :placeholder="tx('粘贴 API 密钥…','Paste API key…')" required />
          </label>
          <button class="btn" :disabled="!keySecret.trim() || saving || managing">{{ tx('加密保存','Save encrypted key') }}</button>
          <div v-for="k in keys" :key="k.id" class="rule toolbar">
            <div class="grow">
              <b>{{ k.provider }}</b> <span class="muted mono">••••{{ k.maskedSuffix }}</span>
              <p class="muted">{{ k.endpointUrl }}</p>
            </div>
            <button class="btn btn-danger btn-sm" type="button" :aria-label="tx('移除密钥 ','Remove key ') + k.provider" :disabled="managing || saving" @click="removeKey(k.provider)"><Trash2 :size="15"/></button>
          </div>
          <p v-if="!keys.length" class="muted rule">{{ tx('暂无密钥。你也可以使用 Mock 或本地 Ollama。','No saved keys. Mock or local Ollama can also be used.') }}</p>
        </form>
      </section>
    </div>
    <section class="panel" v-if="usage">
      <div class="panel-header"><h2 class="panel-title"><ReceiptText :size="17"/>{{ tx('近期调用','Recent usage') }}</h2></div>
      <div class="table-scroll">
        <table class="data-table">
          <thead><tr><th>{{ tx('时间','Time') }}</th><th>{{ tx('服务商 / 模型','Provider / Model') }}</th><th>{{ tx('输入','Input') }}</th><th>{{ tx('输出','Output') }}</th><th>{{ tx('费用','Cost') }} (USD)</th></tr></thead>
          <tbody>
            <tr v-for="row in usage.recent" :key="row.id">
              <td>{{ new Date(row.createdAt).toLocaleString(locale === 'zh' ? 'zh-CN' : 'en-US') }}</td>
              <td>{{ row.provider }} / {{ row.modelId }}</td>
              <td>{{ row.inputTokens.toLocaleString() }}</td>
              <td>{{ row.outputTokens.toLocaleString() }}</td>
              <td>${{ row.costUsd.toFixed(6) }}</td>
            </tr>
            <tr v-if="!usage.recent.length"><td colspan="5">{{ tx('暂无调用记录。','No usage yet.') }}</td></tr>
          </tbody>
        </table>
      </div>
    </section>
  </div>
</template>
<style scoped>
.two-col { display:grid; grid-template-columns:minmax(0,1.5fr) minmax(310px,1fr); gap:18px; align-items:start }
fieldset { margin:0; border:0; font-size:13px }
.route-grid { display:grid; grid-template-columns:78px minmax(110px,.55fr) minmax(0,1fr); gap:8px; align-items:center; font-weight:550 }
.limit { width:92px }
.rule { padding-top:15px; border-top:1px solid var(--border-subtle) }
[aria-pressed=true] { background:var(--accent-soft); color:var(--accent); border-color:transparent }
.data-table { font-variant-numeric:tabular-nums; white-space:nowrap }
.data-table :is(th,td):nth-child(n+3) { text-align:right }
@media(max-width:1120px) { .two-col { grid-template-columns:minmax(0,1fr) } }
@media(max-width:650px) {
  .route-grid { grid-template-columns:minmax(0,.85fr) minmax(0,1.4fr) }
  .route-grid label { grid-column:1/-1 }
  .kpi-value small { display:block }
}
</style>
