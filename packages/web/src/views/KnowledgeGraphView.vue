<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue';
import {
  project, scatter, routeEdges, placeNames, unproject, limit, upright, centre,
  type Glyph, type Vertex, type MapMode,
} from '../utils/graphScene';
import { ArrowRight, UserRound, FolderOpen, BookOpen, Flag, MapPin, CalendarDays, Building2, Rotate3D, Move } from 'lucide-vue-next';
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

const icons = {
  person: UserRound, project: FolderOpen, event: CalendarDays, knowledge: BookOpen,
  goal: Flag, place: MapPin, organization: Building2, time: Clock,
};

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
  { value: 'with_history', label: tx('生效与已结束', 'Active + ended') },
  { value: 'pending_confirmation', label: tx('仅待确认', 'Pending only') },
  { value: 'all', label: tx('全部可见状态', 'All visible states') },
]);

const TYPE_STYLES = {
  person: { ink:'#467471', tag:'人物', enTag:'Person' },
  project: { ink:'#26604c', tag:'项目', enTag:'Project' },
  goal: { ink:'#93612b', tag:'目标', enTag:'Goal' },
  knowledge: { ink:'#695587', tag:'知识', enTag:'Knowledge' },
  event: { ink:'#9c4f3f', tag:'事件', enTag:'Event' },
  place: { ink:'#446685', tag:'地点', enTag:'Place' },
  organization: { ink:'#495367', tag:'组织', enTag:'Org' },
  time: { ink:'#656142', tag:'时间', enTag:'Time' },
};
function entityTypeLabel(type: GraphEntityType) {
  return locale.value === 'en' ? TYPE_STYLES[type].enTag : TYPE_STYLES[type].tag;
}
const graphLoading = ref(false);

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

// The same world drives both the perspective view and its planar projection.
const mode = ref<MapMode>('3d');
const camera = ref({ ...upright });
const world = ref<Record<string, Vertex>>({});
const draggingId = ref<string | null>(null);
const panning = ref(false);
const rotating = ref(false);
const zoom = ref(1);
const pan = ref({ x:0, y:0 });
const svgRef = ref<SVGSVGElement>();
const mapWidth = ref(720);
let graphReqSeq = 0;
let edgeReqSeq = 0;
let observer: ResizeObserver | undefined;
const mobile = computed(() => mapWidth.value < 490);
const dense = computed(() => entities.value.length > 23);
const labelSize = computed(() => limit((mobile.value ? 12 : 14) * 720 / mapWidth.value / zoom.value, 6, 23));
const markerSize = computed(() => {
  const density = limit(Math.sqrt(15 / Math.max(1,entities.value.length)), .36, 1);
  return density * (mobile.value ? 1.14 : 1) / Math.pow(zoom.value,.55);
});
const nodeMap = computed(() => new Map(entities.value.map(n => [n.id,n])));
const focusEdge = computed(() => {
  const id = hoveredEdgeId.value ?? (!hoveredNodeId.value ? selectedEdgeId.value : null);
  return id ? edges.value.find(edge => edge.id === id) : undefined;
});
const focusNode = computed(() => hoveredNodeId.value ? nodeMap.value.get(hoveredNodeId.value) : null);
const glyphs = computed<Glyph[]>(() => {
  const points = entities.value.map(ent => {
    const p = project(world.value[ent.id] ?? { x:0,y:0,z:0 }, mode.value, camera.value);
    const degree = degreeMap.value[ent.id] ?? 0;
    const depth = limit(p.z/180,-1,1);
    const owner = ent.canonicalName === 'Owner';
    const radius = (owner ? 20 : 13 + Math.min(3,Math.sqrt(degree))) * (1+.24*depth) * markerSize.value;
    const rank = (selectedId.value === ent.id ? 10000 : 0) + (owner ? 1000 : 0) + degree + .4*depth;
    return { ...p, id:ent.id, name:ent.canonicalName, depth,radius,rank };
  });
  if (mode.value === '3d') points.sort((a,b) => a.z-b.z);
  return points;
});
const visibleNodes = computed(() => glyphs.value.map(pt => ({ ...pt, ent:nodeMap.value.get(pt.id)! })));
const depths = computed(() => new Map(glyphs.value.map(pt => [pt.id,pt.depth])));
const edgeGeometry = computed(() => routeEdges(edges.value,glyphs.value));
const readableNames = computed(() => {
  const maxNames = (mobile.value ? 10 : dense.value ? 16 : 24) * zoom.value;
  return placeNames(glyphs.value,Object.values(edgeGeometry.value),labelSize.value,Math.round(maxNames),zoom.value);
});
const axis = computed(() => [
  { id:'x', x:18, y:0, z:0 }, { id:'y', x:0, y:-18, z:0 }, { id:'z', x:0,y:0,z:18 },
].map(p => {
  const q = project(p,mode.value,camera.value);
  return { id:p.id, x:(q.x-centre.x)/1.48, y:q.y-centre.y, z:q.z };
}).sort((a,b) => a.z-b.z));
// Scatter a few stationary grains at different depths. No idle animation.
const grains = Array.from({ length:86 }, (_,i) => ({
  x:(i*239.9 + Math.sin(i*9)*31+720)%720,
  y:(i*i*37.1 + Math.cos(i*9)*71+480)%480,
  r: .55 + (i%8)*.095,
}));
function layoutNodes(list: GraphEntity[], forceReset = false) {
  if (!forceReset && list.length === Object.keys(world.value).length && list.every(x => world.value[x.id])) return;
  world.value = scatter(list,degreeMap.value);
  resetViewport();
}
function resetViewport() {
  camera.value = { ...upright };
  zoom.value = 1;
  pan.value = { x:0,y:0 };
}
function changeMode(next: MapMode) {
  if (mode.value === next) return;
  mode.value = next;
  hoveredEdgeId.value = null;
  hoveredNodeId.value = null;
  resetViewport();
}
function autoArrange() {
  layoutNodes(entities.value,true);
}

function adjustZoom(delta: number) {
  zoom.value = Math.max(0.55, Math.min(4.5, Number((zoom.value + delta).toFixed(2))));
}

function onWheel(ev: WheelEvent) {
  ev.preventDefault();
  adjustZoom(ev.deltaY < 0 ? 0.12 : -0.12);
}

async function loadGraph() {
  const reqId = ++graphReqSeq;
  graphLoading.value = true;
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
    hoveredNodeId.value = null;
    hoveredEdgeId.value = null;
    layoutNodes(res.entities);

    if (selectedId.value && !res.entities.some((e) => e.id === selectedId.value)) {
      selectedId.value = null;
    }
    if (!selectedId.value && !selectedEdgeId.value && res.entities.length > 0) {
      selectedId.value = (res.entities.find(e => e.canonicalName === 'Owner') ?? res.entities[0]!).id;
    }
    if (selectedEdgeId.value && !res.edges.some((e) => e.id === selectedEdgeId.value)) {
      clearEdgeSelection();
    }
  } catch (err) {
    if (reqId !== graphReqSeq) return;
    errorMsg.value = err instanceof ApiError ? err.message : tx('加载知识图谱失败','Could not load graph');
  } finally {
    if (reqId === graphReqSeq) graphLoading.value = false;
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

const adjacent = computed(() => {
  const id = hoveredNodeId.value ?? selectedId.value;
  const result = new Set([id]);
  for (const ed of edges.value) {
    if (ed.srcEntityId === id) result.add(ed.dstEntityId);
    if (ed.dstEntityId === id) result.add(ed.srcEntityId);
  }
  return result;
});
function nodeOpacity(g:Glyph) {
  const ed = focusEdge.value;
  if (ed) return g.id === ed.srcEntityId || g.id === ed.dstEntityId ? 1 : .33;
  if (hoveredNodeId.value && !adjacent.value.has(g.id)) return .34;
  if (selectedId.value === g.id || hoveredNodeId.value === g.id) return 1;
  return (selectedId.value && !adjacent.value.has(g.id) ? .8 : 1) * (1 + .24 * Math.min(g.depth,0));
}
function edgeOpacity(ed:GraphEdge) {
  if (focusEdge.value) return focusEdge.value.id === ed.id ? 1 : .13;
  const focus = hoveredNodeId.value ?? selectedId.value;
  const related = ed.srcEntityId === focus || ed.dstEntityId === focus;
  if (hoveredNodeId.value) return related ? .94 : .12;
  const depth = ((depths.value.get(ed.srcEntityId) ?? 0)+(depths.value.get(ed.dstEntityId) ?? 0))/2;
  return (ed.lifecycleState === 'active' ? .67 : .59) * (related || !focus ? 1 : .65) * (1 + depth*.31);
}

function entityName(id: string) {
  return edgeEntityNames.value[id] ?? nodeMap.value.get(id)?.canonicalName ?? id;
}

function edgeStroke(state: EdgeLifecycleState, isHighlighted: boolean): string {
  if (isHighlighted) return 'var(--accent)';
  if (state === 'pending_confirmation') return 'var(--infer-fg)';
  if (state === 'active') return 'var(--link-ink)';
  return 'var(--ink-muted)';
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

function relationLabel(ed:GraphEdge) {
  return entityName(ed.srcEntityId)+' → '+entityName(ed.dstEntityId)+' · '+ed.relationType+' · '+tLifecycle(ed.lifecycleState);
}
function otherEndpoint(ed:GraphEdge) {
  return ed.srcEntityId === selectedId.value ? ed.dstEntityId : ed.srcEntityId;
}

let origin = { x:0, y:0, pan:pan.value, angle:camera.value, z:0 };
function startPan(ev: PointerEvent, id?: string) {
  if (!ev.isPrimary || ev.button !== 0) return;
  if (id) {
    clearEdgeSelection();
    selectedId.value = id;
    draggingId.value = id;
  } else {
    rotating.value = mode.value === '3d' && !ev.shiftKey;
    panning.value = !rotating.value;
  }
  origin = {
    x:ev.clientX, y:ev.clientY, pan:pan.value, angle:camera.value,
    z:glyphs.value.find(g => g.id === id)?.z ?? 0,
  };
  svgRef.value?.setPointerCapture?.(ev.pointerId);
}
let frame = 0;
let lastMovement: PointerEvent | undefined;
function onPointerMove(ev: PointerEvent) {
  if (!svgRef.value || !(draggingId.value || rotating.value || panning.value)) return;
  lastMovement = ev;
  if (frame) return;
  frame = requestAnimationFrame(flushMovement);
}
function flushMovement() {
    frame = 0;
    const ev = lastMovement;
    lastMovement = undefined;
    if (!ev || !svgRef.value) return;
    const rect = svgRef.value.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const dx = (ev.clientX-origin.x) * 720/rect.width;
    const dy = (ev.clientY-origin.y) * 480/rect.height;
    const id = draggingId.value;
    if (id) {
      const x = centre.x + ((ev.clientX-rect.left) * 720/rect.width - centre.x - pan.value.x) / zoom.value;
      const y = centre.y + ((ev.clientY-rect.top) * 480/rect.height - centre.y - pan.value.y) / zoom.value;
      const p = unproject({ x:limit(x,-150,870), y:limit(y,-100,580), z:origin.z }, mode.value, camera.value);
      if (mode.value === '2d') p.z = world.value[id]?.z ?? 0;
      world.value[id] = p;
    } else if (rotating.value) {
      camera.value = { yaw:origin.angle.yaw+dx*.0075, pitch:origin.angle.pitch-dy*.0075 };
    } else if (panning.value) {
      pan.value = { x:origin.pan.x+dx, y:origin.pan.y+dy };
    }
}
function stopDrag() {
  // Finish short flicks even when the pointer is released before the next frame.
  if (frame) cancelAnimationFrame(frame);
  flushMovement();
  draggingId.value = null;
  rotating.value = false;
  panning.value = false;
}
function onMapKey(ev:KeyboardEvent) {
  if (ev.ctrlKey || ev.metaKey || ev.altKey) return;
  const dx = Number(ev.key === 'ArrowRight')-Number(ev.key === 'ArrowLeft');
  const dy = Number(ev.key === 'ArrowDown')-Number(ev.key === 'ArrowUp');
  if (dx || dy) {
    if (mode.value === '3d' && !ev.shiftKey) {
      camera.value = { yaw:camera.value.yaw + dx*.16, pitch:camera.value.pitch - dy*.16 };
    } else pan.value = { x:pan.value.x+dx*30, y:pan.value.y+dy*30 };
  } else if (ev.key === 'Home') resetViewport();
  else if (ev.key === '=' || ev.key === '+') adjustZoom(.18);
  else if (ev.key === '-') adjustZoom(-.18);
  else return;
  ev.preventDefault();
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

onMounted(() => {
  observer = new ResizeObserver(([entry]) => {
    if (entry?.contentRect.width) mapWidth.value = entry.contentRect.width;
  });
  if (svgRef.value) observer.observe(svgRef.value);
  void loadGraph();
});
onUnmounted(() => {
  observer?.disconnect();
  cancelAnimationFrame(frame);
});
</script>

<template>
  <div class="page-pad atlas">
    <div class="graph-tools">
      <div class="row">
        <select v-model="stateFilter" class="select graph-status" :aria-label="tx('关系状态','Relationship status')" @change="loadGraph">
          <option v-for="opt in STATE_OPTIONS" :key="opt.value" :value="opt.value">{{ opt.label }}</option>
        </select>
        <select v-model="typeFilter" class="select" :aria-label="tx('实体类型','Entity type')" @change="loadGraph">
          <option value="">{{ tx('全部实体类型', 'All entity types') }}</option>
          <option v-for="t in ENTITY_TYPES" :key="t" :value="t">{{ entityTypeLabel(t) }}</option>
        </select>
        <form class="toolbar find-form" @submit.prevent="loadGraph">
          <input v-model="entityQuery" class="input" maxlength="128" :aria-label="tx('实体名称或别名', 'Entity name or alias')" :placeholder="tx('搜索实体或别名', 'Search entities or aliases')" />
          <button class="btn">{{ tx('查找', 'Find') }}</button>
        </form>
        <button class="btn" @click="loadGraph"><RefreshCw :size="13" /> {{ tx('刷新图谱', 'Refresh') }}</button>
        <button class="btn" @click="autoArrange"><Sparkles :size="13" /> {{ tx('重新排布', 'Auto Layout') }}</button>
        <span class="mono" style="margin-left: auto; font-size: 12px; color: var(--ink-secondary)">
          {{ entities.length }} {{ tx('节点','nodes') }} · {{ edges.length }} {{ tx('关系','edges') }} · {{ links.length }} {{ tx('链接','links') }}
        </span>
      </div>
    </div>

    <div v-if="truncated" class="alert-banner" style="margin-bottom: 12px; font-size: 12px">
      {{ tx('当前子图已达展示上限，部分节点或边未全部绘制；可通过实体类型或状态筛选缩小范围。', 'Subgraph reached display cap. Filter by entity type or state to narrow the view.') }}
    </div>
    <div v-if="noticeMsg" class="alert-banner alert-ok" style="margin-bottom: 12px">{{ noticeMsg }}</div>
    <div v-if="errorMsg" class="alert-banner alert-warn" role="alert" style="margin-bottom: 12px">{{ errorMsg }}</div>

    <div class="graph-layout">
      <!-- Interactive Neural Constellation Canvas -->
      <div class="panel canvas-panel">
        <div class="panel-header canvas-header">
          <div class="graph-mode" role="group" :aria-label="tx('投影模式','Projection')">
            <button v-for="m in (['3d', '2d'] as const)" :key="m" :data-mode="m" :aria-pressed="mode === m" @click="changeMode(m)">
              <Rotate3D v-if="m === '3d'" :size="15"/><Move v-else :size="14"/>{{ m.toUpperCase() }}
            </button>
          </div>
          <div class="canvas-controls">
            <button type="button" class="ctrl-btn" :title="tx('缩小','Zoom out')" :aria-label="tx('缩小','Zoom out')" @click="adjustZoom(-0.18)"><ZoomOut :size="16" /></button>
            <span class="ctrl-zoom mono">{{ Math.round(zoom * 100) }}%</span>
            <button type="button" class="ctrl-btn" :title="tx('放大','Zoom in')" :aria-label="tx('放大','Zoom in')" @click="adjustZoom(0.18)"><ZoomIn :size="16" /></button>
            <button type="button" class="ctrl-btn ctrl-reset" :title="tx('复位视角','Reset view')" :aria-label="tx('复位视角','Reset zoom')" @click="resetViewport"><Maximize2 :size="16" /></button>
          </div>
        </div>
        <div class="svg-wrap" :class="{ perspective: mode === '3d' }">
          <svg
            ref="svgRef"
            viewBox="0 0 720 480"
            class="graph-svg"
            :class="{ 'is-panning': panning || rotating }"
            :data-mode="mode" tabindex="0" role="group"
            :aria-label="mode === '3d' ? tx('三维关系图。方向键旋转，Shift 加方向键平移，Home 复位。','3D map. Arrows rotate, Shift + arrows pan. Home resets.') : tx('平面关系图。方向键平移，Home 复位。','2D map. Arrows pan. Home resets.')"
            @keydown="onMapKey"
            @wheel="onWheel"
            @pointerdown="startPan($event)"
            @pointermove="onPointerMove"
            @pointerup="stopDrag"
            @pointercancel="stopDrag"
            @lostpointercapture="stopDrag"
          >
            <defs>
              <pattern id="kg-dot-grid" width="24" height="24" patternUnits="userSpaceOnUse">
                <circle cx="12" cy="12" r=".8" fill="var(--border-strong)" opacity=".55"/>
              </pattern>
              <radialGradient id="node-light" cx=".32" cy=".22" r=".8">
                <stop offset="0" stop-color="white" stop-opacity=".24"/>
                <stop offset=".61" stop-color="white" stop-opacity=".04"/>
                <stop offset="1" stop-color="#102826" stop-opacity=".16"/>
              </radialGradient>
              <!-- Directional arrowheads -->
              <marker id="arrow-active" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
                <path d="M 1 1.5 L 9 5 L 1 8.5 z" fill="var(--link-ink)" />
              </marker>
              <marker id="arrow-highlight" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6.5" markerHeight="6.5" orient="auto-start-reverse">
                <path d="M 1 1.5 L 9 5 L 1 8.5 z" fill="var(--accent)" />
              </marker>
              <marker id="arrow-pending" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
                <path d="M 1 1.5 L 9 5 L 1 8.5 z" fill="var(--infer-fg)" />
              </marker>
              <marker id="arrow-muted" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
                <path d="M 1 1.5 L 9 5 L 1 8.5 z" fill="var(--ink-muted)" />
              </marker>
            </defs>

            <rect v-if="mode==='2d'" width="720" height="480" fill="url(#kg-dot-grid)" />
            <g v-else class="grains" aria-hidden="true">
              <circle v-for="(g,i) in grains" :key="i" :cx="g.x" :cy="g.y" :r="g.r"/>
            </g>
            <g :transform="`translate(${360+pan.x}, ${240+pan.y}) scale(${zoom}) translate(-360, -240)`">
              <!-- Edges -->
              <g
                v-for="ed in edges"
                :key="ed.id"
                class="edge-group" role="button" tabindex="0"
                :data-id="ed.id" :aria-pressed="selectedEdgeId === ed.id"
                :aria-label="relationLabel(ed)"
                @keydown.enter.prevent="selectEdge(ed.id)" @keydown.space.prevent="selectEdge(ed.id)"
                @focus="hoveredEdgeId=ed.id" @blur="hoveredEdgeId=null"
                :opacity="edgeOpacity(ed)"
                @pointerenter="hoveredEdgeId = ed.id"
                @pointerleave="hoveredEdgeId = null"
                @pointerdown.stop
                @click.stop="selectEdge(ed.id)"
              >
                <template v-if="edgeGeometry[ed.id]">
                  <path :d="edgeGeometry[ed.id]!.d" fill="none" stroke="transparent" stroke-width="14" vector-effect="non-scaling-stroke" />
                  <path v-if="focusEdge?.id === ed.id" :d="edgeGeometry[ed.id]!.d" fill="none" stroke="var(--focus-ring)" stroke-width="7" stroke-linecap="round" vector-effect="non-scaling-stroke" />
                  <path :d="edgeGeometry[ed.id]!.d" fill="none"
                    :stroke="edgeStroke(ed.lifecycleState, focusEdge?.id === ed.id)"
                    :stroke-dasharray="edgeDash(ed.lifecycleState)"
                    :stroke-width="focusEdge?.id === ed.id ? 2.1 : dense ? 1.05 : 1.3"
                    :marker-end="edgeMarker(ed.lifecycleState, focusEdge?.id === ed.id)"
                    vector-effect="non-scaling-stroke" stroke-linecap="round" />
                </template>
              </g>

              <!-- Back to front, without changing the semantic node IDs. -->
              <g v-for="p in visibleNodes" :key="p.id"
                :transform="`translate(${p.x}, ${p.y})`" :data-id="p.id"
                class="node-group" tabindex="0" role="button" :aria-pressed="selectedId === p.id"
                :style="{ '--tone':TYPE_STYLES[p.ent.entityType].ink }"
                :class="{ chosen:selectedId === p.id, lit:hoveredNodeId === p.id || focusEdge?.srcEntityId === p.id || focusEdge?.dstEntityId === p.id }"
                :opacity="nodeOpacity(p)"
                :aria-label="p.name + ', ' + entityTypeLabel(p.ent.entityType)"
                @keydown.enter.prevent="clearEdgeSelection(); selectedId = p.id"
                @keydown.space.prevent="clearEdgeSelection(); selectedId = p.id"
                @focus="hoveredNodeId=p.id" @blur="hoveredNodeId=null"
                @pointerenter="hoveredNodeId=p.id"
                @pointerleave="hoveredNodeId=null"
                @pointerdown.stop="startPan($event,p.id)"
                @click.stop="clearEdgeSelection(); selectedId=p.id"
              >
                <circle :r="Math.max(p.radius+4, (mobile ? 22 : 13)/zoom)" fill="transparent"/>
                <circle class="node-halo" :r="p.radius + 4/Math.sqrt(zoom)" />
                <circle class="node-core" :r="p.radius" />
                <circle v-if="mode === '3d'" :r="p.radius" fill="url(#node-light)" />
                <component v-if="p.radius*zoom >= 11" :is="icons[p.ent.entityType]" class="node-icon"
                  :size="p.radius*1.08" :x="-p.radius*.54" :y="-p.radius*.54" />
                <circle v-else :r="p.radius*.43" class="node-dot" />
                <text v-if="readableNames[p.id]" text-anchor="middle" class="node-label"
                  :x="readableNames[p.id]!.x - p.x" :y="readableNames[p.id]!.y - p.y + labelSize*.35"
                  :font-size="labelSize" :stroke-width="labelSize*.35">
                  {{ readableNames[p.id]!.text }}
                </text>
              </g>
            </g>
            <g v-if="mode==='3d'" transform="translate(34 447)" aria-hidden="true" class="axis">
              <g v-for="a in axis" :key="a.id" :opacity=".68+a.z*.014">
                <line x1="0" y1="0" :x2="a.x" :y2="a.y" :stroke="a.id === 'z' ? 'var(--copper)' : 'var(--accent)'" stroke-width="1.35"/>
                <circle :cx="a.x" :cy="a.y" r="2.5" :fill="a.id === 'z' ? 'var(--copper)' : 'var(--accent)'"/>
              </g>
              <circle cx="0" cy="0" r="3.2" fill="var(--ink-secondary)"/>
            </g>
            <text
              v-if="entities.length === 0"
              x="360"
              y="240"
              text-anchor="middle"
              fill="var(--ink-muted)"
              font-size="17"
            >
              {{ graphLoading ? tx('正在载入…','Loading…') : tx('暂无节点，请调整筛选或添加实体。','No nodes. Try a filter or add an entity.') }}
            </text>
          </svg>
        </div>
        <div class="canvas-caption">
          <div class="relation-readout" aria-live="polite" aria-atomic="true">
            <template v-if="focusEdge">
              <div class="row"><b>{{ focusEdge.relationType }}</b><span class="chip" :class="LIFECYCLE_META[focusEdge.lifecycleState].chipClass">{{ tLifecycle(focusEdge.lifecycleState) }}</span></div>
              <div class="direction" :title="relationLabel(focusEdge)">
                <span>{{ entityName(focusEdge.srcEntityId) }}</span>
                <ArrowRight :size="14"/><span>{{ entityName(focusEdge.dstEntityId) }}</span>
              </div>
            </template>
            <template v-else-if="focusNode">
              <div class="row"><b>{{ focusNode.canonicalName }}</b></div>
              <div>{{ entityTypeLabel(focusNode.entityType) }} · {{ degreeMap[focusNode.id] ?? 0 }} {{ tx('条关系','links') }}</div>
            </template>
            <template v-else>
              <div class="legend-strip">
                <span>{{ tx('生效', 'Active') }}</span><span>{{ tx('已结束', 'Ended') }}</span><span>{{ tx('待确认', 'Pending') }}</span>
              </div>
              <span>{{ mode === '3d'
                ? (mobile ? tx('拖动旋转，点连线查看证据','Drag to orbit. Tap a link for evidence.') : tx('拖动旋转 · Shift + 拖动平移 · 选择连线查看证据','Drag to orbit · Shift + drag to pan · Select a link for evidence'))
                : tx('拖动平移或移动节点，选择连线查看证据','Drag to pan or move nodes. Select a link to see evidence.') }}</span>
            </template>
          </div>
          <select v-if="entities.length" class="select" :value="selectedEntity?.id || ''"
            :aria-label="tx('定位节点','Inspect node')" @change="clearEdgeSelection(); selectedId = ($event.target as HTMLSelectElement).value || null">
            <option value="">{{ tx('选择节点','Select node') }}</option>
            <option v-for="e in entities" :value="e.id" :key="e.id">{{ e.canonicalName }}</option>
          </select>
        </div>
      </div>

      <!-- Right Inspector: Edge Evidence Timeline OR Node Detail + Quick Add -->
      <div style="display: flex; flex-direction: column; gap: 14px">
        <!-- Edge Detail & Evidence Timeline -->
        <div v-if="selectedEdgeId" class="panel">
          <div class="panel-header" style="display: flex; justify-content: space-between; align-items: center">
            <span class="panel-title">{{ tx('关系证据', 'Relationship evidence') }}</span>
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

              <div>
                <strong>{{ entityName(selectedEdgeDetail.srcEntityId) }} → {{ entityName(selectedEdgeDetail.dstEntityId) }}</strong>
                <p class="muted">{{ selectedEdgeDetail.relationType }}</p>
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
          <div class="panel-header"><span class="panel-title">{{ tx('节点详情', 'Node details') }}</span></div>
          <div class="panel-body">
            <div v-if="!selectedEntity" style="color: var(--ink-muted); font-size: 12px">
              {{ tx('选择节点或连线查看详情与原话证据。', 'Click any node or edge on the canvas to inspect provenance.') }}
            </div>
            <div v-else style="display: flex; flex-direction: column; gap: 10px">
              <div>
                <span class="chip chip-stmt">{{ entityTypeLabel(selectedEntity.entityType) }}</span>
                <h3 class="entity-title">{{ selectedEntity.canonicalName }}</h3>
                <div v-if="selectedEntity.aliases?.length" class="muted">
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
                <div class="sub-label">{{ tx('相连关系','Relationships') }} · {{ selectedEdges.length }}</div>
                <button v-for="ed in selectedEdges" :key="ed.id" type="button" class="edge-list-btn"
                  :aria-label="relationLabel(ed)" @pointerenter="hoveredEdgeId = ed.id" @pointerleave="hoveredEdgeId = null"
                  @focus="hoveredEdgeId = ed.id" @blur="hoveredEdgeId = null" @click="hoveredEdgeId=null; selectEdge(ed.id)">
                  <ArrowRight :size="16" :class="{ inbound: ed.dstEntityId === selectedId }" />
                  <span class="grow">
                    <b>{{ entityName(otherEndpoint(ed)) }}</b>
                    <small>{{ ed.relationType }}</small>
                  </span>
                  <span class="chip" :class="LIFECYCLE_META[ed.lifecycleState].chipClass">{{ tLifecycle(ed.lifecycleState) }}</span>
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
        <details class="panel" :open="!entities.length">
          <summary class="add-summary">{{ tx('添加实体与关系', 'Add entity or relation') }}</summary>
          <div class="panel-body" style="display: flex; flex-direction: column; gap: 8px">
            <div style="display: flex; gap: 6px">
              <select v-model="newType" :aria-label="tx('实体类型','Entity type')" class="select" style="width: 120px">
                <option v-for="t in ENTITY_TYPES" :key="t" :value="t">{{ entityTypeLabel(t) }}</option>
              </select>
              <input v-model="newName" :aria-label="tx('实体名称','Entity name')" class="input" :placeholder="tx('实体名（如 星桥）', 'Entity name (e.g. Starbridge)')" />
            </div>
            <input v-model="newSummary" :aria-label="tx('实体说明','Summary')" class="input" :placeholder="tx('简短说明（可选）', 'Short description (optional)')" />
            <button class="btn btn-sm" :disabled="!newName.trim()" @click="handleAddEntity"><Plus :size="12" /> {{ tx('添加节点', 'Add Node') }}</button>

            <hr style="border: 0; border-top: 1px solid var(--border-subtle); width: 100%; margin: 4px 0" />

            <select v-model="edgeSrc" :aria-label="tx('起点实体','Source')" class="select">
              <option value="">{{ tx('起点实体…', 'Source entity…') }}</option>
              <option v-for="e in entities" :key="e.id" :value="e.id">{{ e.canonicalName }} ({{ e.entityType }})</option>
            </select>
            <input v-model="edgeRel" :aria-label="tx('关系名','Relation')" class="input mono" :placeholder="tx('关系名（如 member_of）', 'Relation type (e.g. member_of)')" />
            <select v-model="edgeDst" :aria-label="tx('终点实体','Destination')" class="select">
              <option value="">{{ tx('终点实体…', 'Target entity…') }}</option>
              <option v-for="e in entities" :key="e.id" :value="e.id">{{ e.canonicalName }} ({{ e.entityType }})</option>
            </select>
            <button class="btn btn-sm btn-primary" :disabled="!edgeSrc || !edgeDst || !edgeRel.trim()" @click="handleAddEdge"><Plus :size="12" /> {{ tx('建立关系边', 'Create Edge') }}</button>
          </div>
        </details>
      </div>
    </div>
  </div>
</template>

<style scoped>
.atlas { --link-ink:color-mix(in srgb,var(--accent) 75%,var(--ink-muted)) }
.graph-tools .select { width:auto; max-width:100% }
.find-form { flex:1 1 240px; max-width:430px }
.find-form .btn { flex:none }
.graph-layout { display:grid; grid-template-columns:minmax(0,1.9fr) minmax(320px,1fr); gap:18px; align-items:start }
.graph-layout > div { min-width:0 }
.canvas-panel { overflow:hidden; position:sticky; top:16px }
.svg-wrap { position:relative; width:100%; background:var(--bg-canvas) }
.canvas-header { padding:12px 16px }
.canvas-controls,.graph-mode { display:flex; align-items:center; gap:3px }
.graph-mode { padding:3px; background:var(--bg-recessed); border-radius:10px }
.graph-mode button,.ctrl-btn {
  display:inline-flex; align-items:center; justify-content:center; gap:6px; padding:0 10px;
  min-height:32px; border:0; background:transparent; color:var(--ink-secondary);
  font-size:13px; line-height:1; border-radius:7px;
}
.graph-mode button[aria-pressed=true] { background:var(--bg-surface); color:var(--accent); font-weight:650; box-shadow:0 1px 3px #0e2c2024 }
.ctrl-btn { width:34px; padding:0 }
.ctrl-btn:hover,.graph-mode button:hover { background:var(--bg-hover); color:var(--accent) }
.ctrl-zoom { font-size:12px; width:38px; text-align:center; color:var(--ink-secondary) }
.canvas-caption { padding:13px 18px; border-top:1px solid var(--border-subtle); display:flex; align-items:center; gap:14px; flex-wrap:wrap }
.canvas-caption .select { width:auto; max-width:min(100%,166px); margin-left:auto }
.relation-readout { flex:1 1 245px; min-width:0; font-size:12px; color:var(--ink-secondary); min-height:47px; display:flex; flex-direction:column; gap:4px; justify-content:center }
.relation-readout b { color:var(--ink-primary); font-size:13.5px; font-weight:600 }
.direction { display:flex; align-items:center; gap:6px }
.direction span { white-space:nowrap; text-overflow:ellipsis; overflow:hidden }
.legend-strip { display:flex; align-items:center; gap:15px; color:var(--ink-primary) }
.legend-strip > span { display:inline-flex; align-items:center; gap:6px }
.legend-strip > span::before { content:''; width:16px; border-top:2px solid var(--link-ink) }
.legend-strip > span:nth-child(2)::before { border-top:2px dashed var(--ink-muted) }
.legend-strip > span:nth-child(3)::before { border-top:2px dotted var(--infer-fg) }
.add-summary { font-size:14px; font-weight:600; padding:16px 20px; color:var(--accent) }
.add-summary + div { padding-top:0 }
.svg-wrap { --map-bg:color-mix(in srgb,var(--bg-canvas) 60%,var(--bg-surface)) }
.perspective {
  background:radial-gradient(ellipse at 47% 45%,color-mix(in srgb,var(--accent-soft) 50%,var(--map-bg)),transparent 69%),
    radial-gradient(ellipse at 95% 89%,color-mix(in srgb,var(--copper) 7%,var(--map-bg)),transparent 55%),var(--map-bg);
}
.grains { fill:var(--ink-muted); opacity:.23 }
.axis,.grains,.node-icon { pointer-events:none }
.graph-svg { width:100%; height:auto; display:block; user-select:none; touch-action:none; cursor:grab }
.graph-svg:focus-visible { outline-offset:-3px }
.graph-svg.is-panning { cursor:grabbing }
.node-group,.edge-group { cursor:pointer; transition:opacity .16s }
.node-group:focus-visible,.edge-group:focus-visible { outline:none }
.node-group { --shade:color-mix(in srgb,var(--tone) 72%,var(--ink-primary)) }
.node-halo { fill:transparent; stroke:transparent; pointer-events:none }
.node-core { fill:var(--shade); stroke:var(--map-bg); stroke-width:1.5 }
.node-dot,.node-icon { color:white; fill:currentColor }
.node-icon { fill:none }
.node-label { font-weight:530; fill:var(--ink-primary); paint-order:stroke; stroke:var(--map-bg); stroke-linejoin:round }
.node-group:is(.lit,.chosen,:focus-visible) .node-halo { fill:var(--accent-soft); stroke:var(--accent); stroke-width:1.2; vector-effect:non-scaling-stroke }
.node-group:is(.lit,.chosen,:focus-visible) .node-label { font-weight:700; fill:var(--accent-hover) }
.node-group:focus-visible .node-halo { stroke-width:2; stroke-dasharray:3 3 }
.entity-title { font-size:18px; line-height:1.45; margin:8px 0 4px }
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
  display:flex; align-items:center; gap:12px; width:100%; text-align:left; background:transparent;
  border:none; border-top:1px solid var(--border-subtle); padding:10px 4px; color:var(--ink-primary); cursor:pointer;
}
.edge-list-btn b { font-size:13.5px; line-height:1.5; font-weight:550 }
.edge-list-btn small { display:block; line-height:1.45; margin-top:1px; font-size:12px; color:var(--ink-muted) }
.edge-list-btn svg { color:var(--accent) }
.edge-list-btn .inbound { transform:rotate(180deg) }
.edge-list-btn:hover { background:var(--bg-recessed) }
@media (max-width: 1080px) {
  .graph-layout { grid-template-columns:minmax(0,1fr) }
  .canvas-panel { position:static }
}
@media (max-width:600px) {
  .graph-tools .select { flex:1 1 42% }
  .find-form { flex:1 0 100% }
  .canvas-header { padding:10px; gap:4px }
  .ctrl-btn { width:30px; height:36px }
  .canvas-controls { gap:0 }
  .graph-mode button { padding:0 8px; min-height:34px }
  .canvas-caption { padding:12px 14px; gap:10px }
  .canvas-caption .select { margin:0; width:100%; max-width:100% }
}
@media(max-width:365px) {
  .graph-mode svg { display:none }
}
</style>
