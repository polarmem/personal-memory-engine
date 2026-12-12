<script setup lang="ts">
import { onMounted, ref } from 'vue';
import { Download, Key, ShieldCheck, Trash2, Upload, History, X } from 'lucide-vue-next';
import type { ApiToken, AuditLogRecord, BackupArchive, McpScope } from '@pme/shared';
import { api, ApiError } from '../api/client';

import { useI18n } from '../utils/i18n';

const { tx, locale } = useI18n();
const loading = ref(true);
const busy = ref(false);
const emit = defineEmits<{ (e: 'telemetry-changed'): void }>();

const readScopes: McpScope[] = ['memory:read', 'profile:read', 'context:read'];
const changeScopes: McpScope[] = ['memory:write', 'memory:consolidate', 'memory:delete'];
const scopeNames: Record<McpScope, [string, string]> = {
  'memory:read':['读取记忆','Read memories'], 'profile:read':['读取档案','Read profile'],
  'context:read':['读取上下文','Read context'], 'memory:write':['写入记忆','Write memories'],
  'memory:consolidate':['整理记忆','Consolidate'], 'memory:delete':['删除记忆','Delete memories'],
};

const tokens = ref<ApiToken[]>([]);
const auditLogs = ref<AuditLogRecord[]>([]);
const tokenName = ref('external-agent-readonly');
const selectedScopes = ref<McpScope[]>([...readScopes]);
const expiresInDays = ref(30);
const freshlyCreatedToken = ref('');

const restoreJsonText = ref('');
const restoring = ref(false);
const notice = ref('');
const errorMsg = ref('');

const mcpEndpointUrl = `${window.location.origin}/mcp`;

async function loadAll() {
  loading.value = true;
  errorMsg.value = '';
  try {
    const [t, a] = await Promise.all([api.listMcpTokens(), api.listAuditLogs(60)]);
    tokens.value = t.tokens;
    auditLogs.value = a.logs;
  } catch (err) {
    errorMsg.value = err instanceof ApiError ? err.message : tx('无法加载令牌和审计记录。','Could not load tokens and audit logs.');
  } finally {
    loading.value = false;
  }
}

async function handleCreateToken() {
  if (busy.value || restoring.value) return;
  busy.value = true;
  notice.value = '';
  errorMsg.value = '';
  freshlyCreatedToken.value = '';
  try {
    const res = await api.createMcpToken({
      name: tokenName.value.trim(),
      scopes: selectedScopes.value,
      expiresInDays: expiresInDays.value,
    });
    freshlyCreatedToken.value = res.plaintextToken;
    notice.value = tx('令牌已创建。请妥善保存，关闭后无法再次查看。','Token created. Save it safely. It cannot be viewed again.');
    await loadAll();
  } catch (err) {
    errorMsg.value = err instanceof ApiError ? err.message : tx('签发失败。','Could not create this token.');
  } finally {
    busy.value = false;
  }
}

async function handleRevoke(token: ApiToken) {
  if (busy.value || restoring.value || !window.confirm(tx('吊销这个令牌？使用它的应用将失去访问权限。','Revoke this token? Apps using it will lose access.') + ' ' + token.name)) return;
  busy.value = true;
  notice.value = '';
  errorMsg.value = '';
  try {
    await api.revokeMcpToken(token.id);
    freshlyCreatedToken.value = '';
    notice.value = tx('已吊销令牌：','Token revoked: ') + token.name;
    await loadAll();
  } catch (err) {
    errorMsg.value = err instanceof ApiError ? err.message : tx('吊销失败。','Could not revoke this token.');
  } finally {
    busy.value = false;
  }
}

async function handleExport() {
  if (busy.value || restoring.value) return;
  busy.value = true;
  notice.value = '';
  errorMsg.value = '';
  try {
    const archive = await api.exportBackup();
    const blob = new Blob([JSON.stringify(archive, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `pme-backup-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    URL.revokeObjectURL(url);
    notice.value = tx('已生成备份，正在下载。','Backup created. Download started.');
    await loadAll();
  } catch (err) {
    errorMsg.value = err instanceof ApiError ? err.message : tx('导出失败。','Could not export the backup.');
  } finally {
    busy.value = false;
  }
}

async function handleRestore() {
  if (busy.value || restoring.value || !restoreJsonText.value.trim()) return;
  if (!window.confirm(tx('恢复将覆盖当前账号的记忆、图谱与会话，确定继续吗？','Restore and overwrite the memories, graph and conversations for this account?'))) return;
  errorMsg.value = '';
  notice.value = '';
  restoring.value = true;
  try {
    const parsed = JSON.parse(restoreJsonText.value) as BackupArchive;
    const res = await api.restoreBackup(parsed);
    restoreJsonText.value = '';
    notice.value = tx('已恢复备份，并重建索引。版本：','Backup restored and reindexed. Generation: ') + res.restoredGeneration;
    await loadAll();
    emit('telemetry-changed');
  } catch (err) {
    errorMsg.value = err instanceof ApiError ? err.message : tx('备份 JSON 格式无效或校验失败。','Invalid backup JSON or validation failed.');
  } finally {
    restoring.value = false;
  }
}

onMounted(loadAll);
</script>

<template>
  <div class="page-pad">
    <div v-if="notice" class="alert-banner alert-ok" role="status">{{ notice }}</div>
    <div v-if="errorMsg" class="alert-banner alert-warn row between" role="alert">
      {{ errorMsg }} <button class="btn btn-sm" :disabled="busy || restoring || loading" @click="loadAll">{{ tx('刷新列表','Refresh lists') }}</button>
    </div>

    <div class="two-col">
      <section class="panel">
        <div class="panel-header"><h2 class="panel-title"><Key :size="17"/>{{ tx('MCP 访问令牌','MCP access tokens') }}</h2><span class="muted">Streamable HTTP</span></div>
        <form class="panel-body stack" @submit.prevent="handleCreateToken">
          <code class="endpoint">POST {{ mcpEndpointUrl }}</code>
          <div class="token-fields">
            <label class="field">{{ tx('应用或令牌名称','App or token name') }}<input v-model="tokenName" class="input" :disabled="busy" required /></label>
            <label class="field">{{ tx('有效天数','Days valid') }}<input v-model.number="expiresInDays" type="number" min="1" max="365" class="input" :disabled="busy" required /></label>
          </div>
          <fieldset v-for="(group,index) in [readScopes,changeScopes]" :key="index" :disabled="busy">
            <legend>{{ index ? tx('允许变更','Allow changes') : tx('只读权限','Read access') }}</legend>
            <div class="scopes">
              <label v-for="s in group" :key="s" class="scope-pill check">
                <input v-model="selectedScopes" type="checkbox" :value="s" />
                <span>{{ tx(...scopeNames[s]) }}<code>{{ s }}</code></span>
              </label>
            </div>
          </fieldset>
          <p v-if="changeScopes.some(s => selectedScopes.includes(s))" class="alert-banner alert-warn">{{ tx('此令牌可以修改记忆。仅授予应用确实需要的权限。','This token can modify memories. Grant only the access this app needs.') }}</p>
          <div v-if="freshlyCreatedToken" class="alert-banner alert-ok">
            <div class="row between">
              <b>{{ tx('仅显示一次，请立即保存','Shown once. Save now.') }}</b>
              <button type="button" class="btn btn-sm" @click="freshlyCreatedToken = ''; notice = ''"><X :size="14"/>{{ tx('关闭','Dismiss') }}</button>
            </div>
            <code class="token">Bearer {{ freshlyCreatedToken }}</code>
          </div>
          <button v-else class="btn btn-primary" :disabled="busy || restoring || !tokenName.trim() || !selectedScopes.length">
            <Key :size="14"/>{{ tx('创建令牌','Create token') }}
          </button>
        </form>
        <div v-if="!tokens.length" class="empty-state rule">{{ loading ? tx('正在加载…','Loading…') : errorMsg ? '—' : tx('暂无访问令牌。','No access tokens yet.') }}</div>
        <div v-for="t in tokens" :key="t.id" class="panel-body toolbar rule">
          <div class="grow">
            <div class="row">
              <b>{{ t.name }}</b>
              <span v-if="t.revokedAt" class="chip chip-warn">{{ tx('已吊销','Revoked') }}</span>
              <span v-else-if="t.expiresAt <= Date.now()" class="chip chip-neutral">{{ tx('已过期','Expired') }}</span>
              <span v-else class="chip chip-fact">{{ tx('有效至 ','Until ') }}{{ new Date(t.expiresAt).toLocaleDateString(locale === 'zh' ? 'zh-CN' : 'en-US') }}</span>
            </div>
            <code class="muted">{{ t.scopes.join(' · ') }}</code>
          </div>
          <button v-if="!t.revokedAt" class="btn btn-danger btn-sm" :aria-label="tx('吊销令牌 ','Revoke token ') + t.name" :disabled="busy || restoring" @click="handleRevoke(t)">
            <Trash2 :size="14"/>{{ tx('吊销','Revoke') }}
          </button>
        </div>
      </section>
      <section class="panel">
        <div class="panel-header"><h2 class="panel-title"><ShieldCheck :size="18"/>{{ tx('备份与恢复','Backup & restore') }}</h2></div>
        <div class="panel-body stack">
          <p class="muted">{{ tx('完整备份包含会话、记忆、关系事件和证据 ID，不包含第三方密钥或密码哈希。请妥善保管本地副本。','The archive includes conversations, memories, graph events and evidence IDs, not provider keys or password hashes. Keep local copies safe.') }}</p>
          <button class="btn" :disabled="busy || restoring" @click="handleExport"><Download :size="15"/>{{ tx('下载完整备份','Download backup') }} · JSON v2</button>
          <details>
            <summary>{{ tx('删除与保留周期','Deletion and retention') }}</summary>
            <p class="muted">{{ tx('删除记忆会清理 D1、FTS5 和向量索引，并协调清理远端 Vectorize。可选的 R2 快照默认保留 30 天后定期清理。下载的本地备份需自行管理。','Deletion clears D1, FTS5 and vector indexes and schedules remote Vectorize cleanup. Optional R2 snapshots are retained for 30 days by default. Manage your own downloaded copies.') }}</p>
          </details>
        </div>
        <div class="panel-body stack rule">
          <label class="field">{{ tx('从 JSON 恢复','Restore from JSON') }}
            <textarea v-model="restoreJsonText" class="textarea mono" rows="4" spellcheck="false" :disabled="restoring" :placeholder="tx('粘贴 pme_backup_v1 或 v2 内容…','Paste pme_backup_v1 or v2 JSON…')" />
          </label>
          <p class="muted">{{ tx('恢复会覆盖当前会话、记忆和图谱，并重建索引。','Restoring replaces conversations, memories and graph data and rebuilds the indexes.') }}</p>
          <button class="btn btn-danger" :disabled="busy || restoring || !restoreJsonText.trim()" @click="handleRestore">
            <Upload :size="15"/>{{ restoring ? tx('恢复中…','Restoring…') : tx('校验并恢复备份','Validate and restore') }}
          </button>
        </div>
      </section>
    </div>
    <section class="panel">
      <div class="panel-header"><h2 class="panel-title"><History :size="17"/>{{ tx('审计日志','Audit log') }}<span class="chip chip-neutral">{{ auditLogs.length }}</span></h2></div>
      <div v-if="!auditLogs.length" class="empty-state">{{ loading ? tx('正在加载…','Loading…') : errorMsg ? '—' : tx('暂无审计记录。','No audit events yet.') }}</div>
      <details v-for="log in auditLogs" :key="log.id" class="audit">
        <summary>
          <time>{{ new Date(log.createdAt).toLocaleString(locale === 'zh' ? 'zh-CN' : 'en-US') }}</time>
          <span class="chip" :class="log.severity === 'error' || log.severity === 'warning' ? 'chip-warn' : 'chip-neutral'">{{ log.severity }}</span>
          <code>{{ log.action }}</code>
        </summary>
        <p class="muted">{{ tx('操作者','Actor') }} · {{ log.actorType }}　{{ tx('资源','Resource') }} · {{ log.resourceType }} {{ log.resourceId ?? '' }}</p>
        <pre class="endpoint">{{ JSON.stringify(log.detail,null,2) }}</pre>
      </details>
    </section>
  </div>
</template>
<style scoped>
.two-col { display:grid; grid-template-columns:minmax(0,1.45fr) minmax(305px,1fr); gap:18px; align-items:start }
.endpoint { display:block; border-radius:var(--radius-sm); background:var(--bg-recessed); color:var(--ink-secondary); line-height:1.6; padding:10px 12px; font-size:12px; white-space:pre-wrap; margin:0 }
.token-fields { display:grid; grid-template-columns:minmax(0,1fr) 94px; gap:10px }
.token { display:block; margin-top:10px; user-select:all }
fieldset { border:0; padding:0; min-width:0; margin:0 }
legend { padding:0; font-size:13px; color:var(--ink-secondary); font-weight:550; margin-bottom:7px }
.scopes { display:grid; grid-template-columns:repeat(auto-fit,minmax(min(150px,100%),1fr)); gap:8px }
.scope-pill { padding:9px; border:1px solid var(--border-subtle); border-radius:var(--radius-sm); font-size:13px }
.scope-pill:has(:checked) { background:var(--accent-soft); border-color:transparent }
.scope-pill code { display:block; color:var(--ink-secondary); font-size:10px }
.rule,.audit+.audit { border-top:1px solid var(--border-subtle) }
summary { font-size:13px; color:var(--ink-secondary) }
.audit { padding:13px 18px }
.audit time { display:inline-block; min-width:170px; font-variant-numeric:tabular-nums }
.audit summary code { color:var(--ink-primary); margin-left:10px }
details p { margin:10px 0 }
@media(max-width:1120px) { .two-col { grid-template-columns:minmax(0,1fr) } }
@media(max-width:600px) {
  .audit summary code { display:block; margin:6px 0 0 15px }
  .audit { padding:12px }
  .scopes { grid-template-columns:repeat(2,minmax(0,1fr)) }
  .scope-pill { flex-direction:column; align-items:start; gap:4px }
}
</style>
