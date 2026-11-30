<script setup lang="ts">
import { onMounted, ref } from 'vue';
import { Download, Key, ShieldCheck, Trash2, Upload } from 'lucide-vue-next';
import type { ApiToken, AuditLogRecord, BackupArchive, McpScope } from '@pme/shared';
import { api, ApiError } from '../api/client';

const emit = defineEmits<{ (e: 'telemetry-changed'): void }>();

const ALL_SCOPES: McpScope[] = [
  'memory:read',
  'memory:write',
  'memory:delete',
  'memory:consolidate',
  'profile:read',
  'context:read',
];

const tokens = ref<ApiToken[]>([]);
const auditLogs = ref<AuditLogRecord[]>([]);
const tokenName = ref('external-agent-readonly');
const selectedScopes = ref<McpScope[]>(['memory:read', 'profile:read', 'context:read']);
const expiresInDays = ref(30);
const freshlyCreatedToken = ref('');

const restoreJsonText = ref('');
const restoring = ref(false);
const notice = ref('');
const errorMsg = ref('');

const mcpEndpointUrl = `${window.location.origin}/mcp`;

async function loadAll() {
  try {
    const [t, a] = await Promise.all([api.listMcpTokens(), api.listAuditLogs(60)]);
    tokens.value = t.tokens;
    auditLogs.value = a.logs;
  } catch (err) {
    errorMsg.value = err instanceof ApiError ? err.message : '加载隐私与审计数据失败';
  }
}

function toggleScope(scope: McpScope) {
  if (selectedScopes.value.includes(scope)) {
    selectedScopes.value = selectedScopes.value.filter((s) => s !== scope);
  } else {
    selectedScopes.value = [...selectedScopes.value, scope];
  }
}

async function handleCreateToken() {
  errorMsg.value = '';
  freshlyCreatedToken.value = '';
  try {
    const res = await api.createMcpToken({
      name: tokenName.value.trim(),
      scopes: selectedScopes.value,
      expiresInDays: expiresInDays.value,
    });
    freshlyCreatedToken.value = res.plaintextToken;
    notice.value = 'MCP 最小权限令牌已签发（明文仅显示这一次，请妥善保存）';
    await loadAll();
  } catch (err) {
    errorMsg.value = err instanceof ApiError ? err.message : '签发失败';
  }
}

async function handleRevoke(id: string) {
  errorMsg.value = '';
  try {
    await api.revokeMcpToken(id);
    notice.value = `令牌 ${id} 已吊销`;
    await loadAll();
  } catch (err) {
    errorMsg.value = err instanceof ApiError ? err.message : '吊销令牌失败';
  }
}

async function handleExport() {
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
    notice.value = '完整记忆归档（pme_backup_v2，含图谱关系事件与稳定证据 ID，不含任何第三方密钥和密码哈希）已导出';
    await loadAll();
  } catch (err) {
    errorMsg.value = err instanceof ApiError ? err.message : '导出失败';
  }
}

async function handleRestore() {
  if (restoring.value || !restoreJsonText.value.trim()) return;
  if (!window.confirm('恢复备份将用归档内容替换当前账号的记忆、图谱与会话，确定继续吗？')) return;
  errorMsg.value = '';
  notice.value = '';
  restoring.value = true;
  try {
    const parsed = JSON.parse(restoreJsonText.value) as BackupArchive;
    const res = await api.restoreBackup(parsed);
    restoreJsonText.value = '';
    notice.value = `备份恢复完成（generation=${res.restoredGeneration}，已重建 FTS5 与向量索引）`;
    await loadAll();
    emit('telemetry-changed');
  } catch (err) {
    errorMsg.value = err instanceof ApiError ? err.message : '备份 JSON 格式无效或校验失败';
  } finally {
    restoring.value = false;
  }
}

onMounted(loadAll);
</script>

<template>
  <div class="page-pad">
    <div v-if="notice" class="alert-banner alert-ok" style="margin-bottom: 12px">{{ notice }}</div>
    <div v-if="errorMsg" class="alert-banner alert-warn" style="margin-bottom: 12px">{{ errorMsg }}</div>

    <div class="two-col" style="margin-bottom: 14px">
      <!-- MCP Token & Permission Isolation -->
      <div class="panel">
        <div class="panel-header"><span class="panel-title">外部 Agent MCP 权限隔离令牌（Streamable HTTP）</span></div>
        <div class="panel-body" style="display: flex; flex-direction: column; gap: 10px">
          <div class="mono" style="font-size: 11.5px; background: var(--bg-recessed); padding: 8px 10px; border-radius: var(--radius-sm); overflow-wrap: anywhere">
            Endpoint: POST {{ mcpEndpointUrl }}
          </div>

          <div style="display: flex; gap: 8px">
            <input v-model="tokenName" class="input" placeholder="令牌名称（如 gemini-cli / codex-agent）" />
            <input v-model.number="expiresInDays" type="number" min="1" max="365" class="input mono" style="width: 82px" title="有效天数" />
          </div>

          <div style="display: flex; flex-wrap: wrap; gap: 6px">
            <label v-for="s in ALL_SCOPES" :key="s" class="scope-pill mono">
              <input type="checkbox" :checked="selectedScopes.includes(s)" @change="toggleScope(s)" />
              {{ s }}
            </label>
          </div>

          <button class="btn btn-primary" :disabled="!tokenName.trim() || selectedScopes.length === 0" @click="handleCreateToken">
            <Key :size="13" /> 签发最小权限 MCP 令牌
          </button>

          <div v-if="freshlyCreatedToken" class="alert-banner alert-ok mono" style="word-break: break-all; font-size: 11.5px">
            Bearer {{ freshlyCreatedToken }}
          </div>

          <div style="overflow-x: auto">
          <table class="data-table">
            <thead>
              <tr>
                <th>名称</th>
                <th>权限范围</th>
                <th>状态</th>
                <th></th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="t in tokens" :key="t.id">
                <td style="font-weight: 500">{{ t.name }}</td>
                <td class="mono" style="font-size: 11px">{{ t.scopes.join(', ') }}</td>
                <td>
                  <span class="chip" :class="t.revokedAt ? 'chip-warn' : 'chip-fact'">
                    {{ t.revokedAt ? 'REVOKED' : 'ACTIVE' }}
                  </span>
                </td>
                <td>
                  <button
                    v-if="!t.revokedAt"
                    class="btn btn-danger btn-sm"
                    aria-label="吊销令牌"
                    title="吊销令牌"
                    @click="handleRevoke(t.id)"
                  >
                    <Trash2 :size="12" />
                  </button>
                </td>
              </tr>
            </tbody>
          </table>
          </div>
        </div>
      </div>

      <!-- Data Export, Backup & Restore -->
      <div class="panel">
        <div class="panel-header"><span class="panel-title">数据主权：导出、备份恢复与保留周期说明</span></div>
        <div class="panel-body" style="display: flex; flex-direction: column; gap: 10px">
          <div class="alert-banner" style="font-size: 12px; display: flex; gap: 8px; align-items: flex-start">
            <ShieldCheck :size="15" style="flex-shrink: 0; margin-top: 2px" />
            <div>
              删除记忆会立即从 D1、FTS5 倒排索引和向量索引中清除，并自动协调远端 Vectorize 清理。可选云端快照（R2）默认保留 30 天后由 Cron 自动清除；已下载到本地的离线 JSON 备份由用户自行管理。
            </div>
          </div>

          <button class="btn btn-primary" @click="handleExport">
            <Download :size="14" /> 导出完整个人记忆备份（pme_backup_v2.json）
          </button>

          <label style="font-size: 12px; font-weight: 600; color: var(--ink-secondary)">从 JSON 归档恢复（兼容 pme_backup_v1 / v2，校验结构并原子重建索引）</label>
          <textarea
            v-model="restoreJsonText"
            class="textarea mono"
            rows="5"
            placeholder='粘贴 pme_backup_v2 或 pme_backup_v1 JSON 内容…'
          />
          <button class="btn" :disabled="restoring || !restoreJsonText.trim()" @click="handleRestore">
            <Upload :size="14" /> {{ restoring ? '正在恢复…' : '校验并恢复备份' }}
          </button>
        </div>
      </div>
    </div>

    <!-- Security Audit Log -->
    <div class="panel" style="overflow-x: auto">
      <div class="panel-header"><span class="panel-title">安全与记忆修改审计日志 ({{ auditLogs.length }})</span></div>
      <table class="data-table">
        <thead>
          <tr>
            <th>时间</th>
            <th>操作者</th>
            <th>动作</th>
            <th>级别</th>
            <th>资源</th>
            <th class="mono">明细</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="log in auditLogs" :key="log.id">
            <td class="mono" style="white-space: nowrap">{{ new Date(log.createdAt).toLocaleString('zh-CN') }}</td>
            <td class="mono">{{ log.actorType }}</td>
            <td class="mono" style="font-weight: 500">{{ log.action }}</td>
            <td>
              <span
                class="chip"
                :class="log.severity === 'error' || log.severity === 'warning' ? 'chip-warn' : 'chip-neutral'"
              >
                {{ log.severity }}
              </span>
            </td>
            <td class="mono">{{ log.resourceType }} {{ log.resourceId ?? '' }}</td>
            <td class="mono" style="font-size: 11px; color: var(--ink-muted)">{{ JSON.stringify(log.detail) }}</td>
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

.scope-pill {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-size: 11.5px;
  padding: 3px 8px;
  border: 1px solid var(--border-strong);
  border-radius: var(--radius-sm);
  cursor: pointer;
}

@media (max-width: 920px) {
  .two-col {
    grid-template-columns: 1fr;
  }
}
</style>
