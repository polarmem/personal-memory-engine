<script setup lang="ts">
import { onMounted, ref } from 'vue';
import type { MemoryCategory } from '@pme/shared';
import { api, type UserProfileResponse } from '../api/client';

const CATEGORY_LABELS: Record<MemoryCategory, string> = {
  preference: '偏好与习惯 · Preferences',
  personality_pattern: '性格与思维模式 · Personality & Patterns',
  skill_knowledge: '技能与知识背景 · Skills & Knowledge',
  long_term_goal: '长期目标 · Long-Term Goals',
  project: '项目与进展 · Projects',
  relationship: '人际关系 · Relationships',
  life_experience: '人生经历 · Life Experience',
  explicit_fact: '明确陈述事实 · Explicit Facts',
};

const includeInferred = ref(false);
const profile = ref<UserProfileResponse | null>(null);
const loading = ref(false);

async function loadProfile() {
  loading.value = true;
  try {
    profile.value = await api.getProfile(includeInferred.value);
  } finally {
    loading.value = false;
  }
}

onMounted(loadProfile);
</script>

<template>
  <div class="page-pad">
    <div class="kpi-strip" v-if="profile">
      <div class="kpi-cell">
        <div class="kpi-label">Active Memories</div>
        <div class="kpi-value">{{ profile.totalActive }}</div>
      </div>
      <div class="kpi-cell">
        <div class="kpi-label">Pending Confirmation</div>
        <div class="kpi-value" :style="profile.pendingConfirmationCount > 0 ? 'color: var(--warn-fg)' : ''">
          {{ profile.pendingConfirmationCount }}
        </div>
      </div>
      <div class="kpi-cell">
        <div class="kpi-label">Profile Domains Populated</div>
        <div class="kpi-value">{{ profile.sections.filter((s) => s.items.length > 0).length }} / 8</div>
      </div>
    </div>

    <div class="panel" style="margin-bottom: 14px">
      <div class="panel-body" style="display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 10px">
        <span style="font-size: 12.5px; color: var(--ink-secondary)">
          个人画像严格区分「客观事实 / 用户自述」与「模型推断」，未确认的敏感推断默认隔离。
        </span>
        <label style="display: inline-flex; align-items: center; gap: 6px; font-size: 12.5px; cursor: pointer">
          <input v-model="includeInferred" type="checkbox" @change="loadProfile" />
          同时显示未确认的模型推断（以琥珀色标签标出）
        </label>
      </div>
    </div>

    <div v-if="loading" class="mono" style="color: var(--ink-muted)">Loading profile…</div>

    <div v-else-if="profile" class="profile-grid">
      <section v-for="sec in profile.sections" :key="sec.category" class="panel">
        <div class="panel-header">
          <h2 class="panel-title">{{ CATEGORY_LABELS[sec.category] }}</h2>
          <span class="chip chip-neutral">{{ sec.items.length }}</span>
        </div>
        <div class="panel-body">
          <div v-if="sec.items.length === 0" style="color: var(--ink-muted); font-size: 12px">
            尚未积累该维度的记忆。
          </div>
          <ul v-else class="dossier-list">
            <li v-for="item in sec.items" :key="item.id" class="dossier-item">
              <div style="flex: 1">{{ item.content }}</div>
              <div style="display: flex; gap: 4px; flex-shrink: 0">
                <span
                  class="chip"
                  :class="
                    item.epistemicType === 'objective_fact'
                      ? 'chip-fact'
                      : item.epistemicType === 'user_statement'
                        ? 'chip-stmt'
                        : 'chip-infer'
                  "
                >
                  {{ item.epistemicType }}
                </span>
                <span class="chip chip-neutral mono">{{ item.confidence.toFixed(2) }}</span>
              </div>
            </li>
          </ul>
        </div>
      </section>
    </div>
  </div>
</template>

<style scoped>
.profile-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 14px;
}

.dossier-list {
  list-style: none;
  margin: 0;
  padding: 0;
}

.dossier-item {
  display: flex;
  justify-content: space-between;
  align-items: flex-start;
  gap: 10px;
  padding: 7px 0;
  border-bottom: 1px solid var(--border-subtle);
  font-size: 13px;
}

.dossier-item:last-child {
  border-bottom: 0;
}

@media (max-width: 860px) {
  .profile-grid {
    grid-template-columns: 1fr;
  }
}
</style>
