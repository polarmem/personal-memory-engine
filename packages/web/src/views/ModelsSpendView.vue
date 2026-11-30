<script setup lang="ts">
import { onMounted, ref } from 'vue';
import { KeyRound, Save, Trash2 } from 'lucide-vue-next';
import type { ModelRoutingConfig, ProviderCredentialMeta, ProviderId } from '@pme/shared';
import { api, ApiError, type UsageSummaryResponse } from '../api/client';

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
  try {
    const [cfg, u] = await Promise.all([api.getModelConfig(), api.getUsage()]);
    config.value = cfg.config;
    systemPromptDraft.value = cfg.config.chat.params.systemPrompt ?? '';
    keys.value = cfg.keys;
    usage.value = u;
    dailyUsdLimit.value = u.dailyUsdLimit;
  } catch (err) {
    errorMsg.value = err instanceof ApiError ? err.message : '加载模型与费用数据失败';
  }
}

async function saveConfig() {
  if (!config.value) return;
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
    notice.value = '模型路由、自定义系统预设与每日费用上限已保存（切换任意模型都会自动继承）';
    emit('telemetry-changed');
  } catch (err) {
    errorMsg.value = err instanceof ApiError ? err.message : '保存失败';
  }
}

async function saveKey() {
  if (!keySecret.value.trim()) return;
  errorMsg.value = '';
  notice.value = '';
  try {
    const res = await api.saveProviderKey(keyProvider.value, keySecret.value.trim());
    keySecret.value = '';
    notice.value = `已使用 AES-256-GCM 加密保存 ${res.credential.provider} API Key（尾号 ****${res.credential.maskedSuffix}）`;
    await loadAll();
  } catch (err) {
    errorMsg.value = err instanceof ApiError ? err.message : '密钥保存失败';
  }
}

async function removeKey(provider: 'openai' | 'gemini' | 'anthropic' | 'deepseek') {
  await api.deleteProviderKey(provider);
  notice.value = `已移除 ${provider} 加密密钥`;
  await loadAll();
}

onMounted(loadAll);
</script>

<template>
  <div class="page-pad">
    <div v-if="notice" class="alert-banner alert-ok" style="margin-bottom: 12px">{{ notice }}</div>
    <div v-if="errorMsg" class="alert-banner alert-warn" style="margin-bottom: 12px">{{ errorMsg }}</div>

    <!-- Usage KPIs -->
    <div class="kpi-strip" v-if="usage">
      <div class="kpi-cell">
        <div class="kpi-label">Today Spend / Cap</div>
        <div class="kpi-value">${{ usage.todayUsd.toFixed(4) }} / ${{ usage.dailyUsdLimit.toFixed(2) }}</div>
      </div>
      <div class="kpi-cell">
        <div class="kpi-label">Total Input Tokens</div>
        <div class="kpi-value">{{ usage.totalInputTokens.toLocaleString() }}</div>
      </div>
      <div class="kpi-cell">
        <div class="kpi-label">Total Output Tokens</div>
        <div class="kpi-value">{{ usage.totalOutputTokens.toLocaleString() }}</div>
      </div>
      <div class="kpi-cell">
        <div class="kpi-label">Stored Commercial Keys</div>
        <div class="kpi-value">{{ keys.length }}</div>
      </div>
    </div>

    <div class="two-col">
      <!-- Independent Model Routing -->
      <div class="panel" v-if="config">
        <div class="panel-header"><span class="panel-title">独立模型路由（对话 / 提取 / 向量分别配置）</span></div>
        <div class="panel-body" style="display: flex; flex-direction: column; gap: 12px">
          <div class="route-box">
            <div class="route-label">1. Chat 对话模型</div>
            <div class="route-grid">
              <select v-model="config.chat.provider" class="select">
                <option v-for="p in PROVIDERS" :key="p" :value="p">{{ p }}</option>
              </select>
              <input v-model="config.chat.model" class="input mono" placeholder="e.g. gpt-6-luna / gemini-3.8-flash" />
            </div>
          </div>

          <div class="route-box">
            <div class="route-label">2. Extraction 记忆提取模型</div>
            <div class="route-grid">
              <select v-model="config.extraction.provider" class="select">
                <option v-for="p in PROVIDERS" :key="p" :value="p">{{ p }}</option>
              </select>
              <input v-model="config.extraction.model" class="input mono" placeholder="e.g. deepseek-flash / gemini-3.8-flash" />
            </div>
          </div>

          <div class="route-box">
            <div class="route-label">3. Embedding 向量模型</div>
            <div class="route-grid">
              <select v-model="config.embedding.provider" class="select">
                <option v-for="p in PROVIDERS" :key="p" :value="p">{{ p }}</option>
              </select>
              <input v-model="config.embedding.model" class="input mono" placeholder="e.g. text-embedding-3-small / @cf/baai/bge-m3" />
            </div>
          </div>

          <div class="route-box">
            <div style="display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-bottom: 6px; flex-wrap: wrap">
              <div class="route-label" style="margin-bottom: 0">4. 自定义系统预设 / AI 对话风格（跨模型自动继承）</div>
              <div style="display: flex; gap: 5px; flex-wrap: wrap">
                <button
                  v-for="preset in PERSONA_PRESETS"
                  :key="preset.label"
                  type="button"
                  class="btn btn-sm"
                  @click="systemPromptDraft = preset.prompt"
                >
                  {{ preset.label }}
                </button>
              </div>
            </div>
            <textarea
              v-model="systemPromptDraft"
              class="textarea"
              rows="3"
              maxlength="4096"
              placeholder="可选：填写你希望 AI 长期遵循的对话风格、称呼或回复格式（将注入受信任系统指令，并与个人长期记忆分离）…"
            />
          </div>

          <label style="display: flex; align-items: center; justify-content: space-between; gap: 10px; font-size: 12.5px">
            <span>每日费用熔断上限 (USD):</span>
            <input v-model.number="dailyUsdLimit" type="number" min="0" max="500" step="0.5" class="input mono" style="width: 110px" />
          </label>

          <button class="btn btn-primary" @click="saveConfig"><Save :size="14" /> 保存路由与预设</button>
        </div>
      </div>

      <!-- Server-Side Encrypted API Key Vault -->
      <div class="panel">
        <div class="panel-header"><span class="panel-title">商业 API 密钥金库（AES-256-GCM 服务端加密存储）</span></div>
        <div class="panel-body" style="display: flex; flex-direction: column; gap: 12px">
          <div class="alert-banner" style="font-size: 12px">
            严格遵守商业 API 与 CLI 订阅隔离政策（ADR-006）：仅支持官方商业 API Key 或显式配置的本地 Ollama，密钥绝不回传前端明文。
          </div>

          <div style="display: flex; gap: 8px">
            <select v-model="keyProvider" class="select" style="width: 130px">
              <option v-for="p in COMMERCIAL_PROVIDERS" :key="p" :value="p">{{ p }}</option>
            </select>
            <input v-model="keySecret" type="password" class="input mono" placeholder="粘贴官方 API Key…" />
            <button class="btn btn-primary" :disabled="!keySecret.trim()" @click="saveKey">
              <KeyRound :size="13" /> 加密保存
            </button>
          </div>

          <table class="data-table">
            <thead>
              <tr>
                <th>Provider</th>
                <th class="mono">Masked</th>
                <th class="mono">Endpoint</th>
                <th></th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="k in keys" :key="k.id">
                <td class="mono" style="font-weight: 600">{{ k.provider }}</td>
                <td class="mono">****{{ k.maskedSuffix }}</td>
                <td class="mono" style="font-size: 11px; color: var(--ink-muted)">{{ k.endpointUrl }}</td>
                <td>
                  <button class="btn btn-danger btn-sm" @click="removeKey(k.provider)">
                    <Trash2 :size="12" />
                  </button>
                </td>
              </tr>
              <tr v-if="keys.length === 0">
                <td colspan="4" style="text-align: center; color: var(--ink-muted)">
                  尚未保存商业 API Key（当前可使用 Mock 合成引擎或本地 Ollama 测试）。
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>
    </div>

    <!-- Usage Ledger -->
    <div class="panel" style="margin-top: 14px; overflow-x: auto" v-if="usage">
      <div class="panel-header"><span class="panel-title">Token 消耗与成本流水</span></div>
      <table class="data-table">
        <thead>
          <tr>
            <th>时间</th>
            <th>Provider / Model</th>
            <th class="mono">Input</th>
            <th class="mono">Output</th>
            <th class="mono">Cost (USD)</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="row in usage.recent" :key="row.id">
            <td class="mono">{{ new Date(row.createdAt).toLocaleString('zh-CN') }}</td>
            <td class="mono">{{ row.provider }} / {{ row.modelId }}</td>
            <td class="mono">{{ row.inputTokens }}</td>
            <td class="mono">{{ row.outputTokens }}</td>
            <td class="mono">${{ row.costUsd.toFixed(6) }}</td>
          </tr>
          <tr v-if="usage.recent.length === 0">
            <td colspan="5" style="text-align: center; color: var(--ink-muted); padding: 18px">暂无调用记录。</td>
          </tr>
        </tbody>
      </table>
    </div>
  </div>
</template>

<style scoped>
.two-col {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 14px;
}

.route-box {
  padding: 10px;
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-sm);
  background: var(--bg-canvas);
}

.route-label {
  font-size: 12px;
  font-weight: 600;
  margin-bottom: 6px;
}

.route-grid {
  display: grid;
  grid-template-columns: 140px 1fr;
  gap: 8px;
}

@media (max-width: 920px) {
  .two-col {
    grid-template-columns: 1fr;
  }
}
</style>
