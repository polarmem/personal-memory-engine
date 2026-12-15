<script setup lang="ts">
import { onMounted, ref } from 'vue';
import type { MemoryCategory, MemoryRecord } from '@pme/shared';
import { api, ApiError, type UserProfileResponse } from '../api/client';

import { Pencil, Trash2, BookOpen, BriefcaseBusiness, Flag, Heart, SlidersHorizontal, Contact, Users, MapPin } from 'lucide-vue-next';
import { useI18n } from '../utils/i18n';
import { categories, category, statusLabel } from '../utils/labels';
const { tx } = useI18n();
const emit = defineEmits<{ (e: 'telemetry-changed'): void }>();
const glyphs = {
  preference: SlidersHorizontal, personality_pattern: Heart, skill_knowledge: BookOpen,
  long_term_goal: Flag, project: BriefcaseBusiness, relationship: Users, life_experience: MapPin, explicit_fact: Contact,
};

const includeInferred = ref(false);
const profile = ref<UserProfileResponse | null>(null);
const loading = ref(false);
const editing = ref<string | null>(null);
const draft = ref('');
const draftCategory = ref<MemoryCategory>('preference');
const saving = ref(false);
const error = ref('');

function editItem(item: MemoryRecord) {
  editing.value = item.id;
  draft.value = item.content;
  draftCategory.value = item.category;
}

async function changeItem(item: MemoryRecord, remove = false) {
  if (saving.value) return;
  if (remove && !window.confirm(tx('删除这条画像及对应的长期记忆？原始对话仍保留。', 'Delete this memory? Original conversations are kept.'))) return;
  saving.value = true;
  error.value = '';
  try {
    if (remove) await api.deleteMemory(item.id, item.version);
    else await api.updateMemory(item.id, { expectedVersion: item.version, content: draft.value.trim(), category: draftCategory.value });
    editing.value = null;
    await loadProfile();
    emit('telemetry-changed');
  } catch (cause) {
    error.value = cause instanceof ApiError ? cause.message : tx('保存画像失败', 'Could not save this memory');
  } finally {
    saving.value = false;
  }
}

async function loadProfile(append = false) {
  error.value = '';
  loading.value = true;
  try {
    const previous = append ? profile.value : null;
    const page = await api.getProfile(includeInferred.value, previous?.nextOffset ?? 0);
    if (previous) {
      for (const section of page.sections) {
        const old = previous.sections.find(s => s.category === section.category)?.items ?? [];
        const seen = new Set(old.map(m => m.id));
        section.items = [...old, ...section.items.filter(m => !seen.has(m.id))];
      }
    }
    profile.value = page;
  } catch (err) {
    error.value = err instanceof ApiError ? err.message : tx('无法载入画像','Could not load profile');
  } finally {
    loading.value = false;
  }
}

onMounted(() => loadProfile());
</script>

<template>
  <div class="page-pad">
    <div class="kpi-strip" v-if="profile">
      <div class="kpi-cell"><div class="kpi-label">{{ tx('有效记忆','Active memories') }}</div><div class="kpi-value">{{ profile.totalActive }}</div></div>
      <div class="kpi-cell"><div class="kpi-label">{{ tx('待确认','Pending') }}</div><div class="kpi-value" :class="{ pending:profile.pendingConfirmationCount }">{{ profile.pendingConfirmationCount }}</div></div>
      <div class="kpi-cell"><div class="kpi-label">{{ tx('画像维度','Domains') }}</div><div class="kpi-value">{{ profile.sections.filter(s=>s.total).length }} <small>/ {{ categories.length }}</small></div></div>
    </div>
    <div class="row between">
      <p class="muted">{{ tx('未确认的推断默认隐藏。','Unconfirmed inferences are hidden by default.') }}</p>
      <label class="check"><input type="checkbox" :disabled="loading" v-model="includeInferred" @change="loadProfile()"/>{{ tx('显示模型推断','Include inferences') }}</label>
    </div>
    <div v-if="error" role="alert" class="alert-banner alert-warn">{{ error }} <button class="text-button" @click="loadProfile()">{{ tx('重试','Retry') }}</button></div>
    <div v-if="loading" role="status" class="muted">{{ tx('正在读取画像…','Loading profile…') }}</div>
    <div v-else-if="profile" class="profile-grid">
      <div v-if="!profile.sections.length" class="empty-state panel">{{ tx('还没有画像记录。','No profile memories yet.') }}</div>
      <section v-for="sec in profile.sections" :key="sec.category" class="panel">
        <div class="panel-header">
          <h2 class="panel-title"><component :is="glyphs[sec.category]" :size="18" />{{ category(sec.category) }}</h2>
          <span class="chip chip-neutral mono">{{ sec.items.length }}<template v-if="sec.total > sec.items.length"> / {{ sec.total }}</template></span>
        </div>
        <p v-if="!sec.items.length" class="panel-body muted">{{ sec.total ? tx('请加载更多记忆。','Load more to see these memories.') : tx('暂无相关记忆。','No memories here yet.') }}</p>
        <ul v-else class="dossier-list">
          <li v-for="item in sec.items" :key="item.id" class="dossier-item">
            <form v-if="editing === item.id" class="stack" @submit.prevent="changeItem(item)">
              <textarea v-model="draft" class="input" :aria-label="tx('画像内容','Description')" required />
              <select v-model="draftCategory" class="select" :aria-label="tx('画像分类','Category')">
                <option v-for="c in categories" :key="c" :value="c">{{ category(c) }}</option>
              </select>
              <div class="row">
                <button class="btn btn-primary btn-sm" :disabled="saving || !draft.trim()">{{ tx('保存','Save') }}</button>
                <button type="button" class="btn btn-sm" :disabled="saving" @click="editing = null">{{ tx('取消','Cancel') }}</button>
              </div>
            </form>
            <template v-else>
              <p>{{ item.content }}</p>
              <div class="row between">
                <div class="row">
                  <span class="chip" :class="item.epistemicType === 'objective_fact' ? 'chip-fact' : item.epistemicType === 'user_statement' ? 'chip-stmt' : 'chip-infer'">{{ statusLabel(item.epistemicType) }}</span>
                  <span class="muted">{{ tx('置信度','Confidence') }} {{ item.confidence.toFixed(2) }}</span>
                </div>
                <div class="row">
                  <button class="btn btn-sm btn-ghost" :disabled="saving" :aria-label="tx('编辑','Edit')" :title="tx('编辑','Edit')" @click="editItem(item)"><Pencil :size="15"/></button>
                  <button class="btn btn-sm btn-ghost remove" :disabled="saving" :aria-label="tx('删除','Delete')" :title="tx('删除','Delete')" @click="changeItem(item,true)"><Trash2 :size="15"/></button>
                </div>
              </div>
            </template>
          </li>
        </ul>
      </section>
    </div>
    <button v-if="profile?.nextOffset != null" class="btn" :disabled="loading || saving" @click="loadProfile(true)">
      {{ tx('加载更多记忆','Load more memories') }} · {{ profile.nextOffset }} / {{ profile.totalVisible }}
    </button>
  </div>
</template>

<style scoped>
.profile-grid { columns:2; column-gap:18px }
.profile-grid > section { break-inside:avoid; margin-bottom:18px; display:inline-block; vertical-align:top; width:100% }
.dossier-list { list-style:none; margin:0; padding:0 19px }
.dossier-item { padding:14px 0 }
.dossier-item + .dossier-item { border-top:1px solid var(--border-subtle) }
.dossier-item p { line-height:1.8; margin-bottom:7px }
.dossier-item .row { gap:5px }
.remove:hover:not(:disabled) { background:var(--warn-bg); color:var(--warn-fg) }
.pending { color:var(--infer-fg) }
.kpi-strip { grid-auto-flow:column; grid-template-columns:repeat(3,minmax(0,1fr)) }
.kpi-cell+.kpi-cell { border-left:1px solid var(--border-strong) }
@media (max-width:820px) { .profile-grid { columns:1 } }
</style>
