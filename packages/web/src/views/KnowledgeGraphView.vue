<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { Check, Clock, Maximize2, Plus, RefreshCw, Sparkles, X, ZoomIn, ZoomOut } from 'lucide-vue-next';
import type {
  EdgeLifecycleState,
  GraphEdge,
  GraphEdgeEvent,
  GraphEntity,
  GraphEntityType,
  MemoryEntityLink,
} from '@pme/shared';
import { api, ApiError, type GraphOverviewState } from '../api/client';
import { formatEpoch, LIFECYCLE_META, tLifecycle, tReviewError } from '../utils/traceLabels';
import { useI18n } from '../utils/i18n';

const { locale, tx } = useI18n();

const ENTITY_TYPES: GraphEntityType[] = [
  'person',
  'project',
  'event',
  'knowledge',
  'goal',
  'place',
  'organization',
  'time',
];

const STATE_OPTIONS = computed<Array<{ value: GraphOverviewState; label: string }>>(() => [
  { value: 'active', label: tx('仅生效中', 'Active only') },
  { value: 'with_history', label: tx('生效 + 已结束历史', 'Active + Ended history') },
  { value: 'pending_confirmation', label: tx('仅待确认', 'Pending confirmation') },
  { value: 'all', label: tx('全部可见状态', 'All visible states') },
]);

const TYPE_STYLES: Record<GraphEntityType, { from: string; to: string; glow: string; tag: string; enTag: string }> = {
  person: { from: '#3b82f6', to: '#1d4ed8', glow: 'rgba(59,130,246,0.45)', tag: '人物', enTag: 'Person' },
  project: { from: '#10b981', to: '#047857', glow: 'rgba(16,185,129,0.45)', tag: '项目', enTag: 'Project' },
  goal: { from: '#f59e0b', to: '#b45309', glow: 'rgba(245,158,11,0.45)', tag: '目标', enTag: 'Goal' },
  knowledge: { from: '#8b5cf6', to: '#5b21b6', glow: 'rgba(139,92,246,0.45)', tag: '知识', enTag: 'Knowledge' },
  event: { from: '#ef4444', to: '#b91c1c', glow: 'rgba(239,68,68,0.45)', tag: '事件', enTag: 'Event' },
  place: { from: '#14b8a6', to: '#0f766e', glow: 'rgba(20,184,166,0.45)', tag: '地点', enTag: 'Place' },
  organization: { from: '#64748b', to: '#334155', glow: 'rgba(100,116,139,0.4)', tag: '组织', enTag: 'Org' },
  time: { from: '#94a3b8', to: '#475569', glow: 'rgba(148,163,184,0.4)', tag: '时间', enTag: 'Time' },
};

const entities = ref<GraphEntity[]>([]);
const edges = ref<GraphEdge[]>([]);
const links = ref<MemoryEntityLink[]>([]);
const memoryTitles = ref<Record<string, string>>({});
const truncated = ref(false);
const typeFilter = ref('');
const stateFilter = ref<GraphOverviewState>('with_history');
const selectedId = ref<string | null>(null);
const selectedEdgeId = ref<string | null>(null);
const hoveredNodeId = ref<string | null>(null);
const hoveredEdgeId = ref<string | null>(null);
const selectedEdgeDetail = ref<GraphEdge | null>(null);
const edgeEvents = ref<GraphEdgeEvent[]>([]);
const edgeNextCursor = ref<string | null>(null);
const edgeMemoryTitles = ref<Record<string, string>>({});
const edgeEntityNames = ref<Record<string, string>>({});
const loadingEdge = ref(false);
const reviewingEdge = ref(false);
const errorMsg = ref('');
const entityQuery = ref('');
const entityEdit = ref<{ id: string; name: string; aliases: string; summary: string; type: GraphEntityType } | null>(null);
const editingEntity = ref(false);

function beginEntityEdit(entity: GraphEntity) {
  entityEdit.value = { id: entity.id, name: entity.canonicalName, aliases: entity.aliases.join(' / '), summary: entity.summary, type: entity.entityType };
}

async function changeEntity(entity: GraphEntity, remove = false) {
  const draft = entityEdit.value;
  if (editingEntity.value || (!remove && draft?.id !== entity.id)) return;
  if (remove && !window.confirm(tx('删除此实体以及它的关系和图谱链接？原始记忆仍保留。', 'Delete this entity, its relationships and graph links? The source memories are kept.'))) return;
  editingEntity.value = true;
  errorMsg.value = '';
  try {
    if (remove) await api.deleteGraphEntity(entity.id);
    else if (draft) await api.updateGraphEntity(entity.id, {
      canonicalName: draft.name.trim(), entityType: draft.type, summary: draft.summary,
      aliases: draft.aliases.split(/[、，,/\n]/u).map(alias => alias.trim()).filter(Boolean),
    });
    entityEdit.value = null;
    await loadGraph();
  } catch (cause) {
    errorMsg.value = cause instanceof ApiError ? cause.message : tx('修改实体失败', 'Could not change entity');
  } finally {
    editingEntity.value = false;
  }
}
const noticeMsg = ref('');

// Quick add entity/edge
const newName = ref('');
const newType = ref<GraphEntityType>('project');
const newSummary = ref('');
const edgeSrc = ref('');
const edgeDst = ref('');
const edgeRel = ref('related_to');

// Draggable node positions + Zoom/Pan viewport
const positions = ref<Record<string, { x: number; y: number }>>({});
const draggingId = ref<string | null>(null);
const panning = ref(false);
const panStart = ref({ x: 0, y: 0, vx: 0, vy: 0 });
const zoom = ref(1);
const pan = ref({ x: 0, y: 0 });
const svgRef = ref<SVGSVGElement | null>(null);
let graphReqSeq = 0;
let edgeReqSeq = 0;

function layoutNodes(list: GraphEntity[], forceReset = false) {
  const cx = 360;
  const cy = 240;
  const owner = list.find((e) => e.canonicalName === 'Owner');
  const others = list.filter((e) => e.id !== owner?.id);
  const radius = Math.min(205, Math.max(172, others.length * 42));
  const next: Record<string, { x: number; y: number }> = {};

  if (owner) {
    next[owner.id] = !forceReset && positions.value[owner.id] ? positions.value[owner.id]! : { x: cx, y: cy };
  }
  others.forEach((ent, idx) => {
    const existing = !forceReset ? positions.value[ent.id] : undefined;
    if (existing) {
      next[ent.id] = existing;
    } else {
      const angle = (idx / Math.max(1, others.length)) * Math.PI * 2 - Math.PI / 2;
      next[ent.id] = {
        x: Math.round(cx + Math.cos(angle) * radius),
        y: Math.round(cy + Math.sin(angle) * radius * 0.86),
      };
    }
  });
  positions.value = next;
}

function resetViewport() {
  zoom.value = 1;
  pan.value = { x: 0, y: 0 };
}

function autoArrange() {
  layoutNodes(entities.value, true);
  resetViewport();
}

function adjustZoom(delta: number) {
  zoom.value = Math.max(0.55, Math.min(2.2, Number((zoom.value + delta).toFixed(2))));
}

function onWheel(ev: WheelEvent) {
  ev.preventDefault();
  adjustZoom(ev.deltaY < 0 ? 0.12 : -0.12);
}

async function loadGraph() {
  const reqId = ++graphReqSeq;
  errorMsg.value = '';
  try {
    const res = await api.getGraph({
      entityType: typeFilter.value || undefined,
      state: stateFilter.value,
      query: entityQuery.value.trim() || undefined,
    });
    if (reqId !== graphReqSeq) return;
    entities.value = res.entities;
    edges.value = res.edges;
    links.value = res.links;
    memoryTitles.value = res.memoryTitles;
    truncated.value = Boolean(res.truncated);
    layoutNodes(res.entities);

    if (selectedId.value && !res.entities.some((e) => e.id === selectedId.value)) {
      selectedId.value = null;
    }
    if (!selectedId.value && !selectedEdgeId.value && res.entities.length > 0) {
      selectedId.value = res.entities[0]!.id;
    }
    if (selectedEdgeId.value && !res.edges.some((e) => e.id === selectedEdgeId.value)) {
      clearEdgeSelection();
    }
  } catch (err) {
    if (reqId !== graphReqSeq) return;
    errorMsg.value = err instanceof ApiError ? err.message : '加载知识图谱失败';
  }
}

function clearEdgeSelection() {
  edgeReqSeq++;
  selectedEdgeId.value = null;
  selectedEdgeDetail.value = null;
  edgeEvents.value = [];
  edgeNextCursor.value = null;
  edgeMemoryTitles.value = {};
  edgeEntityNames.value = {};
  loadingEdge.value = false;
}

async function selectEdge(
  edgeId: string,
  cursor?: string,
  options: { preserveMessages?: boolean } = {},
) {
  const reqId = ++edgeReqSeq;
  if (!options.preserveMessages) {
    errorMsg.value = '';
    noticeMsg.value = '';
  }
  if (!cursor) {
    selectedEdgeId.value = edgeId;
    selectedId.value = null;
    selectedEdgeDetail.value = null;
    edgeEvents.value = [];
    edgeNextCursor.value = null;
    edgeMemoryTitles.value = {};
    edgeEntityNames.value = {};
  }
  loadingEdge.value = true;
  try {
    const res = await api.getGraph({ edgeId, eventLimit: 20, cursor });
    if (reqId !== edgeReqSeq || selectedEdgeId.value !== edgeId) return;
    const detailEdge = res.edges.find((e) => e.id === edgeId) ?? res.edges[0] ?? null;
    selectedEdgeDetail.value = detailEdge;
    const names: Record<string, string> = {};
    for (const ent of res.entities) {
      names[ent.id] = ent.canonicalName;
    }
    edgeEntityNames.value = names;
    edgeMemoryTitles.value = { ...edgeMemoryTitles.value, ...res.memoryTitles };
    if (res.timeline) {
      edgeEvents.value = cursor ? [...edgeEvents.value, ...res.timeline.events] : res.timeline.events;
      edgeNextCursor.value = res.timeline.nextCursor;
    }
  } catch (err) {
    if (reqId !== edgeReqSeq) return;
    errorMsg.value =
      err instanceof ApiError
        ? tReviewError(err.message)
        : tx('加载关系证据时间轴失败', 'Failed to load edge evidence timeline');
  } finally {
    if (reqId === edgeReqSeq) {
      loadingEdge.value = false;
    }
  }
}

async function handleReviewEdge(decision: 'confirm' | 'reject') {
  const edge = selectedEdgeDetail.value;
  if (!edge || reviewingEdge.value) return;
  errorMsg.value = '';
  noticeMsg.value = '';
  reviewingEdge.value = true;
  try {
    await api.reviewGraphEdge(edge.id, {
      decision,
      expectedVersion: edge.version,
    });
    const successText = decision === 'confirm' ? '已确认该关系边并纳入有效图谱。' : '已拒绝该候选关系边。';
    await loadGraph();
    noticeMsg.value = successText;
    if (edges.value.some((e) => e.id === edge.id)) {
      await selectEdge(edge.id, undefined, { preserveMessages: true });
    } else {
      clearEdgeSelection();
    }
  } catch (err) {
    if (err instanceof ApiError) {
      const conflictText = tReviewError(err.message);
      if (err.status === 409) {
        await loadGraph();
        errorMsg.value = conflictText;
        if (edges.value.some((e) => e.id === edge.id)) {
          await selectEdge(edge.id, undefined, { preserveMessages: true });
        }
      } else {
        errorMsg.value = conflictText;
      }
    } else {
      errorMsg.value = '提交关系审核失败';
    }
  } finally {
    reviewingEdge.value = false;
  }
}

const selectedEntity = computed(() => entities.value.find((e) => e.id === selectedId.value) ?? null);
const selectedEdges = computed(() =>
  edges.value.filter((ed) => ed.srcEntityId === selectedId.value || ed.dstEntityId === selectedId.value),
);
const selectedMemoryIds = computed(() =>
  links.value.filter((l) => l.entityId === selectedId.value).map((l) => l.memoryId),
);

const degreeMap = computed(() => {
  const map: Record<string, number> = {};
  for (const ed of edges.value) {
    map[ed.srcEntityId] = (map[ed.srcEntityId] ?? 0) + 1;
    map[ed.dstEntityId] = (map[ed.dstEntityId] ?? 0) + 1;
  }
  return map;
});

const activeFocusNode = computed(() => hoveredNodeId.value);
const activeFocusEdge = computed(() => hoveredEdgeId.value);

function isNodeDimmed(nodeId: string): boolean {
  if (activeFocusEdge.value) {
    const ed = edges.value.find((e) => e.id === activeFocusEdge.value);
    return Boolean(ed && ed.srcEntityId !== nodeId && ed.dstEntityId !== nodeId);
  }
  if (!activeFocusNode.value || activeFocusNode.value === nodeId) return false;
  return !edges.value.some(
    (e) =>
      (e.srcEntityId === activeFocusNode.value && e.dstEntityId === nodeId) ||
      (e.dstEntityId === activeFocusNode.value && e.srcEntityId === nodeId),
  );
}

function isEdgeDimmed(ed: GraphEdge): boolean {
  if (activeFocusEdge.value) return activeFocusEdge.value !== ed.id;
  if (!activeFocusNode.value) return false;
  return ed.srcEntityId !== activeFocusNode.value && ed.dstEntityId !== activeFocusNode.value;
}

function nodeRadius(ent: GraphEntity): number {
  const base = ent.canonicalName === 'Owner' ? 23 : 17 + Math.min(6, (degreeMap.value[ent.id] ?? 0) * 1.4);
  return selectedId.value === ent.id ? base + 3 : base;
}

function entityName(id: string) {
  return edgeEntityNames.value[id] ?? entities.value.find((e) => e.id === id)?.canonicalName ?? id;
}

function edgeStroke(state: EdgeLifecycleState, isHighlighted: boolean): string {
  if (isHighlighted) return '#60a5fa';
  if (state === 'pending_confirmation') return '#f59e0b';
  if (state === 'ended') return '#64748b';
  if (state === 'outdated' || state === 'rejected') return '#475569';
  return '#38bdf8';
}

function edgeMarker(state: EdgeLifecycleState, isHighlighted: boolean): string {
  if (isHighlighted) return 'url(#arrow-highlight)';
  if (state === 'pending_confirmation') return 'url(#arrow-pending)';
  if (state === 'ended' || state === 'outdated' || state === 'rejected') return 'url(#arrow-muted)';
  return 'url(#arrow-active)';
}

function edgeDash(state: EdgeLifecycleState): string | undefined {
  if (state === 'ended') return '6 4';
  if (state === 'pending_confirmation') return '4 3';
  if (state === 'outdated' || state === 'rejected') return '2 4';
  return undefined;
}

function edgeText(ed: GraphEdge): string {
  const suffix =
    ed.lifecycleState === 'ended'
      ? tx(' · 已结束', ' · ended')
      : ed.lifecycleState === 'pending_confirmation'
        ? tx(' · 待确认', ' · pending')
        : '';
  return `${ed.relationType}${suffix}`;
}

const edgeGeometry = computed(() => {
  const groups = new Map<string, GraphEdge[]>();
  for (const ed of edges.value) {
    const key = [ed.srcEntityId, ed.dstEntityId].sort().join('::');
    const list = groups.get(key) ?? [];
    list.push(ed);
    groups.set(key, list);
  }
  const map: Record<string, { d: string; labelX: number; labelY: number; pillWidth: number }> = {};
  for (const list of groups.values()) {
    const count = list.length;
    list.forEach((ed, idx) => {
      const p1 = positions.value[ed.srcEntityId];
      const p2 = positions.value[ed.dstEntityId];
      if (!p1 || !p2) return;
      const dx = p2.x - p1.x;
      const dy = p2.y - p1.y;
      const len = Math.hypot(dx, dy) || 1;
      const srcEnt = entities.value.find((e) => e.id === ed.srcEntityId);
      const dstEnt = entities.value.find((e) => e.id === ed.dstEntityId);
      const r1 = (srcEnt ? nodeRadius(srcEnt) : 18) + 4;
      const r2 = (dstEnt ? nodeRadius(dstEnt) : 18) + 9;
      const sx = p1.x + (dx / len) * r1;
      const sy = p1.y + (dy / len) * r1;
      const ex = p2.x - (dx / len) * r2;
      const ey = p2.y - (dy / len) * r2;
      const mx = (sx + ex) / 2;
      const my = (sy + ey) / 2;
      const label = edgeText(ed);
      const pillWidth = Math.max(54, label.length * 6.8 + 16);

      if (count === 1) {
        map[ed.id] = { d: `M ${sx.toFixed(1)} ${sy.toFixed(1)} L ${ex.toFixed(1)} ${ey.toFixed(1)}`, labelX: mx, labelY: my, pillWidth };
        return;
      }
      const sign = ed.srcEntityId < ed.dstEntityId ? 1 : -1;
      const nx = (-dy / len) * sign;
      const ny = (dx / len) * sign;
      const offset = (idx - (count - 1) / 2) * 56;
      const cx = mx + nx * offset;
      const cy = my + ny * offset;
      const lx = 0.25 * sx + 0.5 * cx + 0.25 * ex;
      const ly = 0.25 * sy + 0.5 * cy + 0.25 * ey;
      map[ed.id] = {
        d: `M ${sx.toFixed(1)} ${sy.toFixed(1)} Q ${cx.toFixed(1)} ${cy.toFixed(1)} ${ex.toFixed(1)} ${ey.toFixed(1)}`,
        labelX: lx,
        labelY: ly,
        pillWidth,
      };
    });
  }
  return map;
});

function startPan(ev: PointerEvent) {
  if (draggingId.value) return;
  panning.value = true;
  panStart.value = { x: ev.clientX, y: ev.clientY, vx: pan.value.x, vy: pan.value.y };
}

function onPointerMove(ev: PointerEvent) {
  if (!svgRef.value) return;
  const rect = svgRef.value.getBoundingClientRect();
  if (rect.width === 0 || rect.height === 0) return;

  if (draggingId.value) {
    const rawX = ((ev.clientX - rect.left) / rect.width) * 720;
    const rawY = ((ev.clientY - rect.top) / rect.height) * 480;
    const x = (rawX - 360 - pan.value.x) / zoom.value + 360;
    const y = (rawY - 240 - pan.value.y) / zoom.value + 240;
    positions.value[draggingId.value] = {
      x: Math.max(-180, Math.min(900, Math.round(x))),
      y: Math.max(-120, Math.min(600, Math.round(y))),
    };
    return;
  }

  if (panning.value) {
    const dx = ((ev.clientX - panStart.value.x) / rect.width) * 720;
    const dy = ((ev.clientY - panStart.value.y) / rect.height) * 480;
    pan.value = {
      x: Math.round(panStart.value.vx + dx),
      y: Math.round(panStart.value.vy + dy),
    };
  }
}

function stopDrag() {
  draggingId.value = null;
  panning.value = false;
}

async function handleAddEntity() {
  if (!newName.value.trim()) return;
  try {
    const res = await api.createGraphEntity({
      entityType: newType.value,
      canonicalName: newName.value.trim(),
      summary: newSummary.value.trim(),
    });
    newName.value = '';
    newSummary.value = '';
    clearEdgeSelection();
    selectedId.value = res.entity.id;
    await loadGraph();
  } catch (err) {
    errorMsg.value = err instanceof ApiError ? err.message : '添加实体失败';
  }
}

async function handleAddEdge() {
  if (!edgeSrc.value || !edgeDst.value || !edgeRel.value.trim()) return;
  try {
    await api.createGraphEdge({
      srcEntityId: edgeSrc.value,
      dstEntityId: edgeDst.value,
      relationType: edgeRel.value.trim(),
    });
    await loadGraph();
  } catch (err) {
    errorMsg.value = err instanceof ApiError ? err.message : '添加关系失败';
  }
}

onMounted(loadGraph);
</script>

<template>
  <div class="page-pad">
    <div class="panel" style="margin-bottom: 14px">
      <div class="panel-body" style="display: flex; flex-wrap: wrap; gap: 8px; align-items: center">
        <select v-model="stateFilter" class="select" style="width: 170px" @change="loadGraph">
          <option v-for="opt in STATE_OPTIONS" :key="opt.value" :value="opt.value">{{ opt.label }}</option>
        </select>
        <select v-model="typeFilter" class="select" style="width: 155px" @change="loadGraph">
          <option value="">{{ tx('全部实体类型', 'All entity types') }}</option>
          <option v-for="t in ENTITY_TYPES" :key="t" :value="t">{{ locale === 'en' ? TYPE_STYLES[t].enTag : `${t} · ${TYPE_STYLES[t].tag}` }}</option>
        </select>
        <form style="display: flex; gap: 6px" @submit.prevent="loadGraph">
          <input v-model="entityQuery" class="input" maxlength="128" :aria-label="tx('实体名称或别名', 'Entity name or alias')" :placeholder="tx('搜索实体或别名', 'Search entities or aliases')" />
          <button class="btn">{{ tx('查找', 'Find') }}</button>
        </form>
        <button class="btn" @click="loadGraph"><RefreshCw :size="13" /> {{ tx('刷新图谱', 'Refresh') }}</button>
        <button class="btn" @click="autoArrange"><Sparkles :size="13" /> {{ tx('重新排布', 'Auto Layout') }}</button>
        <span class="mono" style="margin-left: auto; font-size: 12px; color: var(--ink-secondary)">
          {{ entities.length }} nodes · {{ edges.length }} edges · {{ links.length }} links
        </span>
      </div>
    </div>

    <div v-if="truncated" class="alert-banner" style="margin-bottom: 12px; font-size: 12px">
      {{ tx('当前子图已达展示上限，部分节点或边未全部绘制；可通过实体类型或状态筛选缩小范围。', 'Subgraph reached display cap. Filter by entity type or state to narrow the view.') }}
    </div>
    <div v-if="noticeMsg" class="alert-banner alert-ok" style="margin-bottom: 12px">{{ noticeMsg }}</div>
    <div v-if="errorMsg" class="alert-banner alert-warn" style="margin-bottom: 12px">{{ errorMsg }}</div>

    <div class="graph-layout">
      <!-- Interactive Neural Constellation Canvas -->
      <div class="panel canvas-panel">
        <div class="panel-header canvas-header">
          <span class="panel-title">{{ tx('个人记忆星图画布（滚轮缩放 · 拖拽平移/节点 · 点击连线看证据）', 'Neural Memory Constellation (Scroll to zoom · Drag to pan · Click edge for evidence)') }}</span>
          <span class="legend-strip mono">
            <span style="color: #38bdf8">━━ {{ tx('生效', 'Active') }}</span>
            <span style="color: #94a3b8">╌╌ {{ tx('已结束', 'Ended') }}</span>
            <span style="color: #f59e0b">╌╌ {{ tx('待确认', 'Pending') }}</span>
          </span>
        </div>
        <div class="svg-wrap">
          <!-- Floating glass zoom controls -->
          <div class="canvas-controls">
            <button type="button" class="ctrl-btn" title="放大" @click="adjustZoom(0.18)">
              <ZoomIn :size="14" />
            </button>
            <button type="button" class="ctrl-btn" title="缩小" @click="adjustZoom(-0.18)">
              <ZoomOut :size="14" />
            </button>
            <button type="button" class="ctrl-btn" title="复位视角" @click="resetViewport">
              <Maximize2 :size="14" />
            </button>
            <span class="ctrl-zoom mono">{{ Math.round(zoom * 100) }}%</span>
          </div>

          <svg
            ref="svgRef"
            viewBox="0 0 720 480"
            class="graph-svg"
            :class="{ 'is-panning': panning }"
            @wheel="onWheel"
            @pointerdown="startPan"
            @pointermove="onPointerMove"
            @pointerup="stopDrag"
            @pointercancel="stopDrag"
            @pointerleave="stopDrag"
          >
            <defs>
              <!-- Subtle starfield dot grid -->
              <pattern id="kg-dot-grid" width="24" height="24" patternUnits="userSpaceOnUse">
                <circle cx="12" cy="12" r="0.9" fill="rgba(148, 163, 184, 0.18)" />
              </pattern>

              <!-- Ambient nebula glow -->
              <radialGradient id="kg-nebula" cx="50%" cy="48%" r="58%">
                <stop offset="0%" stop-color="rgba(56, 189, 248, 0.14)" />
                <stop offset="55%" stop-color="rgba(99, 102, 241, 0.06)" />
                <stop offset="100%" stop-color="rgba(15, 23, 42, 0)" />
              </radialGradient>

              <!-- Node glow filter -->
              <filter id="node-glow" x="-50%" y="-50%" width="200%" height="200%">
                <feGaussianBlur stdDeviation="4.5" result="blur" />
                <feMerge>
                  <feMergeNode in="blur" />
                  <feMergeNode in="SourceGraphic" />
                </feMerge>
              </filter>

              <!-- Entity radial gradients -->
              <radialGradient
                v-for="t in ENTITY_TYPES"
                :id="`grad-${t}`"
                :key="t"
                cx="35%"
                cy="30%"
                r="70%"
              >
                <stop offset="0%" :stop-color="TYPE_STYLES[t].from" />
                <stop offset="100%" :stop-color="TYPE_STYLES[t].to" />
              </radialGradient>

              <!-- Directional arrowheads -->
              <marker id="arrow-active" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
                <path d="M 1 1.5 L 9 5 L 1 8.5 z" fill="#38bdf8" />
              </marker>
              <marker id="arrow-highlight" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6.5" markerHeight="6.5" orient="auto-start-reverse">
                <path d="M 1 1.5 L 9 5 L 1 8.5 z" fill="#60a5fa" />
              </marker>
              <marker id="arrow-pending" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
                <path d="M 1 1.5 L 9 5 L 1 8.5 z" fill="#f59e0b" />
              </marker>
              <marker id="arrow-muted" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
                <path d="M 1 1.5 L 9 5 L 1 8.5 z" fill="#64748b" />
              </marker>
            </defs>

            <!-- Background layers -->
            <rect width="720" height="480" fill="url(#kg-dot-grid)" />
            <rect width="720" height="480" fill="url(#kg-nebula)" />

            <!-- Subtle orbital guide rings -->
            <g :transform="`translate(${360 + pan.x}, ${240 + pan.y}) scale(${zoom}) translate(-360, -240)`">
              <circle cx="360" cy="240" r="135" fill="none" stroke="rgba(148,163,184,0.09)" stroke-dasharray="3 6" />
              <circle cx="360" cy="240" r="215" fill="none" stroke="rgba(148,163,184,0.06)" stroke-dasharray="2 8" />

              <!-- Edges -->
              <g
                v-for="ed in edges"
                :key="ed.id"
                class="edge-group"
                :class="{ 'is-dimmed': isEdgeDimmed(ed) }"
                @pointerenter="hoveredEdgeId = ed.id"
                @pointerleave="hoveredEdgeId = null"
                @pointerdown.stop
                @click.stop="selectEdge(ed.id)"
              >
                <template v-if="edgeGeometry[ed.id]">
                  <!-- Wide transparent hit area -->
                  <path
                    :d="edgeGeometry[ed.id]!.d"
                    fill="none"
                    stroke="transparent"
                    stroke-width="18"
                  />
                  <!-- Soft halo for selected/hovered edge -->
                  <path
                    v-if="selectedEdgeId === ed.id || hoveredEdgeId === ed.id"
                    :d="edgeGeometry[ed.id]!.d"
                    fill="none"
                    stroke="rgba(96, 165, 250, 0.35)"
                    stroke-width="7"
                    stroke-linecap="round"
                  />
                  <!-- Main edge path -->
                  <path
                    :d="edgeGeometry[ed.id]!.d"
                    fill="none"
                    :stroke="edgeStroke(ed.lifecycleState, selectedEdgeId === ed.id || hoveredEdgeId === ed.id)"
                    :stroke-dasharray="edgeDash(ed.lifecycleState)"
                    :stroke-width="selectedEdgeId === ed.id || hoveredEdgeId === ed.id ? 2.4 : 1.5"
                    :marker-end="edgeMarker(ed.lifecycleState, selectedEdgeId === ed.id || hoveredEdgeId === ed.id)"
                    stroke-linecap="round"
                    :class="{ 'edge-flow': ed.lifecycleState === 'active' && (selectedEdgeId === ed.id || hoveredEdgeId === ed.id || selectedId === ed.srcEntityId || selectedId === ed.dstEntityId) }"
                  />
                  <!-- Frosted pill badge for edge label -->
                  <g :transform="`translate(${edgeGeometry[ed.id]!.labelX}, ${edgeGeometry[ed.id]!.labelY})`">
                    <rect
                      :x="-edgeGeometry[ed.id]!.pillWidth / 2"
                      y="-10"
                      :width="edgeGeometry[ed.id]!.pillWidth"
                      height="18"
                      rx="9"
                      class="edge-pill"
                      :class="{ 'edge-pill-active': selectedEdgeId === ed.id || hoveredEdgeId === ed.id }"
                    />
                    <text
                      y="2.5"
                      text-anchor="middle"
                      class="edge-label"
                      :class="{ 'edge-label-active': selectedEdgeId === ed.id || hoveredEdgeId === ed.id }"
                    >
                      {{ edgeText(ed) }}
                    </text>
                  </g>
                </template>
              </g>

              <!-- Nodes -->
              <g
                v-for="ent in entities"
                :key="ent.id"
                :transform="`translate(${positions[ent.id]?.x ?? 360}, ${positions[ent.id]?.y ?? 240})`"
                class="node-group"
                :class="{ 'is-dimmed': isNodeDimmed(ent.id) }"
                @pointerenter="hoveredNodeId = ent.id"
                @pointerleave="hoveredNodeId = null"
                @pointerdown.stop="draggingId = ent.id; clearEdgeSelection(); selectedId = ent.id"
                @click.stop="clearEdgeSelection(); selectedId = ent.id"
              >
                <!-- Animated pulse halo on selected or Owner hub -->
                <circle
                  v-if="selectedId === ent.id || ent.canonicalName === 'Owner'"
                  :r="nodeRadius(ent) + 7"
                  fill="none"
                  :stroke="TYPE_STYLES[ent.entityType].from"
                  stroke-opacity="0.45"
                  stroke-width="1.5"
                  :class="{ 'pulse-ring': selectedId === ent.id }"
                />
                <!-- Ambient glow backdrop -->
                <circle
                  :r="nodeRadius(ent) + 2"
                  :fill="TYPE_STYLES[ent.entityType].glow"
                  opacity="0.45"
                />
                <!-- Core sphere -->
                <circle
                  :r="nodeRadius(ent)"
                  :fill="`url(#grad-${ent.entityType})`"
                  :stroke="selectedId === ent.id || hoveredNodeId === ent.id ? '#f8fafc' : 'rgba(255,255,255,0.45)'"
                  :stroke-width="selectedId === ent.id ? 2.4 : 1.4"
                  :filter="selectedId === ent.id || hoveredNodeId === ent.id ? 'url(#node-glow)' : undefined"
                />
                <text y="3.5" text-anchor="middle" class="node-type-abbr">
                  {{ ent.entityType.slice(0, 3).toUpperCase() }}
                </text>
                <!-- Crisp label below node -->
                <text :y="nodeRadius(ent) + 17" text-anchor="middle" class="node-label">
                  {{ ent.canonicalName }}
                </text>
              </g>
            </g>

            <text
              v-if="entities.length === 0"
              x="360"
              y="240"
              text-anchor="middle"
              fill="#94a3b8"
              font-size="13"
            >
              对话提取人物、地点、项目或目标后，记忆星图将自动生长。
            </text>
          </svg>
        </div>
      </div>

      <!-- Right Inspector: Edge Evidence Timeline OR Node Detail + Quick Add -->
      <div style="display: flex; flex-direction: column; gap: 14px">
        <!-- Edge Detail & Evidence Timeline -->
        <div v-if="selectedEdgeId" class="panel">
          <div class="panel-header" style="display: flex; justify-content: space-between; align-items: center">
            <span class="panel-title">{{ tx('关系详情与证据时间轴', 'Edge Detail & Evidence Timeline') }}</span>
            <button class="btn btn-sm" @click="clearEdgeSelection">{{ tx('关闭', 'Close') }}</button>
          </div>
          <div class="panel-body">
            <div v-if="loadingEdge && !selectedEdgeDetail" style="color: var(--ink-muted); font-size: 12px">
              {{ tx('正在加载关系证据时间轴…', 'Loading evidence timeline…') }}
            </div>
            <div v-else-if="selectedEdgeDetail" style="display: flex; flex-direction: column; gap: 10px">
              <div style="display: flex; flex-wrap: wrap; gap: 6px; align-items: center">
                <span class="chip" :class="LIFECYCLE_META[selectedEdgeDetail.lifecycleState].chipClass">
                  {{ tLifecycle(selectedEdgeDetail.lifecycleState) }}
                </span>
                <span class="chip chip-neutral mono">v{{ selectedEdgeDetail.version }}</span>
                <span class="chip chip-neutral mono">conf {{ selectedEdgeDetail.confidence.toFixed(2) }}</span>
              </div>

              <div class="mono" style="font-size: 13px; font-weight: 600">
                {{ entityName(selectedEdgeDetail.srcEntityId) }} —[{{ selectedEdgeDetail.relationType }}]→ {{ entityName(selectedEdgeDetail.dstEntityId) }}
              </div>

              <div class="meta-grid mono">
                <div><Clock :size="11" /> {{ tx('生效时间：', 'Valid From: ') }}{{ formatEpoch(selectedEdgeDetail.validFrom) }}</div>
                <div><Clock :size="11" /> {{ tx('结束时间：', 'Valid Until: ') }}{{ selectedEdgeDetail.validUntil ? formatEpoch(selectedEdgeDetail.validUntil) : tx('至今 / 未知', 'Present / Open') }}</div>
              </div>

              <!-- Pending confirmation actions -->
              <div
                v-if="selectedEdgeDetail.lifecycleState === 'pending_confirmation'"
                style="display: flex; gap: 8px; padding-top: 2px"
              >
                <button
                  class="btn btn-sm btn-primary"
                  :disabled="reviewingEdge"
                  @click="handleReviewEdge('confirm')"
                >
                  <Check :size="12" /> {{ tx('确认关系', 'Confirm') }}
                </button>
                <button
                  class="btn btn-sm btn-danger"
                  :disabled="reviewingEdge"
                  @click="handleReviewEdge('reject')"
                >
                  <X :size="12" /> {{ tx('拒绝候选', 'Reject') }}
                </button>
              </div>

              <!-- Evidence Events Timeline -->
              <div>
                <div class="sub-label">{{ tx('原话证据时间轴', 'VERBATIM EVIDENCE TIMELINE') }} ({{ edgeEvents.length }})</div>
                <div v-if="edgeEvents.length === 0" style="font-size: 12px; color: var(--ink-muted)">
                  {{ tx('该关系边暂无逐字原话事件（可能是早期手工建边或旧版迁移数据）。', 'No verbatim evidence events recorded (manual edge or legacy migration).') }}
                </div>
                <div v-for="evt in edgeEvents" :key="evt.id" class="event-card">
                  <div style="display: flex; justify-content: space-between; align-items: center; gap: 6px">
                    <span class="chip" :class="evt.eventType === 'end' ? 'chip-warn' : 'chip-fact'">
                      {{ evt.eventType === 'end' ? tx('结束关系 (end)', 'Ended (end)') : tx('确立/佐证 (assert)', 'Asserted (assert)') }}
                    </span>
                    <span class="mono" style="font-size: 11px; color: var(--ink-muted)">
                      {{ formatEpoch(evt.createdAt) }}
                    </span>
                  </div>
                  <blockquote class="event-quote">“{{ evt.quote }}”</blockquote>
                  <div class="mono" style="font-size: 11px; color: var(--ink-secondary)">
                    {{ tx('来源记忆：', 'Memory: ') }}{{ edgeMemoryTitles[evt.memoryId] ?? evt.memoryId }} (v{{ evt.memoryVersion }})
                  </div>
                </div>
                <button
                  v-if="edgeNextCursor"
                  class="btn btn-sm"
                  style="margin-top: 8px; width: 100%"
                  :disabled="loadingEdge"
                  @click="selectEdge(selectedEdgeDetail.id, edgeNextCursor)"
                >
                  {{ loadingEdge ? tx('加载中…', 'Loading…') : tx('加载更多证据事件', 'Load more events') }}
                </button>
              </div>
            </div>
          </div>
        </div>

        <!-- Node Detail -->
        <div v-else class="panel">
          <div class="panel-header"><span class="panel-title">{{ tx('节点详情与多跳关联', 'Node Detail & Multi-Hop Links') }}</span></div>
          <div class="panel-body">
            <div v-if="!selectedEntity" style="color: var(--ink-muted); font-size: 12px">
              {{ tx('点击左侧节点或连线查看详情与原话证据。', 'Click any node or edge on the canvas to inspect provenance.') }}
            </div>
            <div v-else style="display: flex; flex-direction: column; gap: 10px">
              <div>
                <span class="chip chip-stmt">{{ selectedEntity.entityType }} · {{ locale === 'en' ? TYPE_STYLES[selectedEntity.entityType].enTag : TYPE_STYLES[selectedEntity.entityType].tag }}</span>
                <h3 style="margin: 6px 0 2px; font-size: 15px">{{ selectedEntity.canonicalName }}</h3>
                <div v-if="selectedEntity.aliases?.length" class="mono" style="font-size: 11px; color: var(--ink-muted); margin-bottom: 4px">
                  {{ tx('别名：', 'Aliases: ') }}{{ selectedEntity.aliases.join(' / ') }}
                </div>
                <div style="font-size: 12px; color: var(--ink-secondary)">
                  {{ selectedEntity.summary || tx('暂无摘要', 'No summary yet') }}
                </div>
              </div>

              <div>
                <form v-if="entityEdit?.id === selectedEntity.id" style="display: grid; gap: 6px" @submit.prevent="changeEntity(selectedEntity)">
                  <label>{{ tx('名称', 'Name') }} <input v-model="entityEdit.name" class="input" required maxlength="256" /></label>
                  <label>{{ tx('类型', 'Type') }}
                    <select v-model="entityEdit.type" class="select">
                      <option v-for="type in ENTITY_TYPES" :key="type" :value="type">{{ type }}</option>
                    </select>
                  </label>
                  <label>{{ tx('别名，用逗号分隔', 'Aliases, comma separated') }} <input v-model="entityEdit.aliases" class="input" /></label>
                  <label>{{ tx('摘要', 'Summary') }} <textarea v-model="entityEdit.summary" class="input" maxlength="4000" /></label>
                  <div style="display: flex; gap: 6px">
                    <button class="btn btn-primary btn-sm" :disabled="editingEntity || !entityEdit.name.trim()">{{ tx('保存', 'Save') }}</button>
                    <button type="button" class="btn btn-sm" :disabled="editingEntity" @click="entityEdit = null">{{ tx('取消', 'Cancel') }}</button>
                  </div>
                </form>
                <div v-else-if="selectedEntity.entityType !== 'person' || selectedEntity.canonicalName !== 'Owner'" style="display: flex; gap: 6px">
                  <button class="btn btn-sm" :disabled="editingEntity" @click="beginEntityEdit(selectedEntity)">{{ tx('编辑实体', 'Edit entity') }}</button>
                  <button class="btn btn-danger btn-sm" :disabled="editingEntity" @click="changeEntity(selectedEntity, true)">{{ tx('删除实体', 'Delete entity') }}</button>
                </div>
              </div>

              <div>
                <div class="sub-label">{{ tx(`关联边 (${selectedEdges.length} · 点击查看证据)`, `CONNECTED EDGES (${selectedEdges.length} · CLICK FOR EVIDENCE)`) }}</div>
                <button
                  v-for="ed in selectedEdges"
                  :key="ed.id"
                  type="button"
                  class="edge-list-btn mono"
                  @click="selectEdge(ed.id)"
                >
                  <span>{{ entityName(ed.srcEntityId) }} —[{{ ed.relationType }}]→ {{ entityName(ed.dstEntityId) }}</span>
                  <span class="chip" :class="LIFECYCLE_META[ed.lifecycleState].chipClass" style="font-size: 10px">
                    {{ tLifecycle(ed.lifecycleState) }}
                  </span>
                </button>
              </div>

              <div>
                <div class="sub-label">{{ tx('关联语义记忆', 'LINKED MEMORIES') }} ({{ selectedMemoryIds.length }})</div>
                <div v-for="mid in selectedMemoryIds" :key="mid" style="font-size: 12px; padding: 4px 0; border-bottom: 1px solid var(--border-subtle)">
                  {{ memoryTitles[mid] ?? mid }}
                </div>
              </div>
            </div>
          </div>
        </div>

        <!-- Quick Add -->
        <div class="panel">
          <div class="panel-header"><span class="panel-title">{{ tx('手动补充实体与关系', 'Add Entity or Relation') }}</span></div>
          <div class="panel-body" style="display: flex; flex-direction: column; gap: 8px">
            <div style="display: flex; gap: 6px">
              <select v-model="newType" class="select" style="width: 120px">
                <option v-for="t in ENTITY_TYPES" :key="t" :value="t">{{ locale === 'en' ? TYPE_STYLES[t].enTag : `${t} · ${TYPE_STYLES[t].tag}` }}</option>
              </select>
              <input v-model="newName" class="input" :placeholder="tx('实体名（如 星桥）', 'Entity name (e.g. Starbridge)')" />
            </div>
            <input v-model="newSummary" class="input" :placeholder="tx('简短说明（可选）', 'Short description (optional)')" />
            <button class="btn btn-sm" @click="handleAddEntity"><Plus :size="12" /> {{ tx('添加节点', 'Add Node') }}</button>

            <hr style="border: 0; border-top: 1px solid var(--border-subtle); width: 100%; margin: 4px 0" />

            <select v-model="edgeSrc" class="select">
              <option value="">{{ tx('起点实体…', 'Source entity…') }}</option>
              <option v-for="e in entities" :key="e.id" :value="e.id">{{ e.canonicalName }} ({{ e.entityType }})</option>
            </select>
            <input v-model="edgeRel" class="input mono" :placeholder="tx('关系名（如 member_of）', 'Relation type (e.g. member_of)')" />
            <select v-model="edgeDst" class="select">
              <option value="">{{ tx('终点实体…', 'Target entity…') }}</option>
              <option v-for="e in entities" :key="e.id" :value="e.id">{{ e.canonicalName }} ({{ e.entityType }})</option>
            </select>
            <button class="btn btn-sm btn-primary" @click="handleAddEdge"><Plus :size="12" /> {{ tx('建立关系边', 'Create Edge') }}</button>
          </div>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.graph-layout {
  display: grid;
  grid-template-columns: minmax(0, 1.65fr) minmax(300px, 1fr);
  gap: 14px;
  align-items: start;
}

.canvas-panel {
  overflow: hidden;
}

.canvas-header {
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  align-items: center;
  gap: 6px;
}

.svg-wrap {
  position: relative;
  width: 100%;
  background: radial-gradient(circle at 50% 45%, #111c33 0%, #090f1d 68%, #050811 100%);
  overflow: hidden;
}

.canvas-controls {
  position: absolute;
  top: 12px;
  right: 12px;
  z-index: 2;
  display: flex;
  align-items: center;
  gap: 4px;
  padding: 4px 6px;
  border-radius: 999px;
  background: rgba(15, 23, 42, 0.72);
  border: 1px solid rgba(148, 163, 184, 0.24);
  backdrop-filter: blur(8px);
}

.ctrl-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 26px;
  height: 26px;
  border: 0;
  border-radius: 50%;
  background: transparent;
  color: #cbd5e1;
  cursor: pointer;
  transition: background 0.15s ease, color 0.15s ease;
}

.ctrl-btn:hover {
  background: rgba(56, 189, 248, 0.18);
  color: #ffffff;
}

.ctrl-zoom {
  font-size: 11px;
  color: #94a3b8;
  padding: 0 4px;
}

.graph-svg {
  width: 100%;
  height: auto;
  display: block;
  user-select: none;
  touch-action: none;
  cursor: grab;
}

.graph-svg.is-panning {
  cursor: grabbing;
}

.node-group {
  cursor: pointer;
  transition: opacity 0.2s ease;
}

.edge-group {
  cursor: pointer;
  transition: opacity 0.2s ease;
}

.is-dimmed {
  opacity: 0.22;
}

.node-label {
  font-size: 12px;
  font-weight: 600;
  fill: #e2e8f0;
  paint-order: stroke;
  stroke: rgba(9, 15, 29, 0.85);
  stroke-width: 3px;
  stroke-linejoin: round;
}

.node-type-abbr {
  font-family: var(--font-mono);
  font-size: 8.5px;
  fill: #ffffff;
  font-weight: 700;
  letter-spacing: 0.04em;
}

.edge-pill {
  fill: rgba(15, 23, 42, 0.84);
  stroke: rgba(148, 163, 184, 0.28);
  stroke-width: 1;
}

.edge-pill-active {
  fill: rgba(30, 58, 138, 0.92);
  stroke: #60a5fa;
  stroke-width: 1.2;
}

.edge-label {
  font-family: var(--font-mono);
  font-size: 9.5px;
  fill: #cbd5e1;
}

.edge-label-active {
  fill: #ffffff;
  font-weight: 700;
}

.edge-flow {
  stroke-dasharray: 7 4;
  animation: dash-flow 1.4s linear infinite;
}

.pulse-ring {
  transform-box: fill-box;
  transform-origin: center;
  animation: ring-pulse 2.4s ease-in-out infinite;
}

@keyframes dash-flow {
  from {
    stroke-dashoffset: 22;
  }
  to {
    stroke-dashoffset: 0;
  }
}

@keyframes ring-pulse {
  0%, 100% {
    opacity: 0.6;
    transform: scale(1);
  }
  50% {
    opacity: 0.15;
    transform: scale(1.16);
  }
}

.legend-strip {
  display: flex;
  gap: 10px;
  font-size: 11px;
}

.sub-label {
  font-size: 11px;
  text-transform: uppercase;
  letter-spacing: 0.05em;
  color: var(--ink-muted);
  font-weight: 600;
  margin-bottom: 6px;
}

.meta-grid {
  display: flex;
  flex-direction: column;
  gap: 4px;
  font-size: 11.5px;
  color: var(--ink-secondary);
  background: var(--bg-recessed);
  padding: 8px 10px;
  border-radius: var(--radius-sm);
}

.event-card {
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-sm);
  padding: 8px 10px;
  margin-bottom: 8px;
  background: var(--bg-surface);
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.event-quote {
  margin: 0;
  padding-left: 8px;
  border-left: 2px solid var(--accent);
  font-size: 12.5px;
  color: var(--ink-primary);
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}

.edge-list-btn {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 6px;
  width: 100%;
  text-align: left;
  background: transparent;
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-sm);
  padding: 6px 8px;
  margin-bottom: 6px;
  font-size: 11.5px;
  color: var(--ink-primary);
  cursor: pointer;
}

.edge-list-btn:hover {
  border-color: var(--accent);
  background: var(--bg-recessed);
}

@media (max-width: 960px) {
  .graph-layout {
    grid-template-columns: 1fr;
  }
}
</style>
