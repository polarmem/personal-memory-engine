import type { GraphEdge, GraphEntity } from '@pme/shared';

export interface Point { x: number; y: number }
export interface Vertex extends Point { z: number }
export interface Camera { yaw: number; pitch: number }
export type MapMode = '2d' | '3d';
export interface Glyph extends Vertex {
  id: string; radius: number; name: string; depth: number; rank: number;
}
export interface Curve { d: string; from: Point; control: Point; to: Point }

const focal = 545;
const aspect = 1.48;
const goldenAngle = Math.PI * (3 - Math.sqrt(5));
export const centre = { x: 360, y: 240 };
export const upright = { yaw: 0, pitch: 0 };
export const limit = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value));

/** A deterministic cloud: keep a ring of negative space around the owner and
 * spread outer nodes across both hemispheres, not a stack of concentric rings. */
export function scatter(nodes: GraphEntity[], degree: Record<string, number>): Record<string, Vertex> {
  const sorted = nodes.slice().sort((a,b) => (degree[b.id] ?? 0) - (degree[a.id] ?? 0));
  const hub = sorted.find(e => e.canonicalName === 'Owner') ?? sorted[0];
  const world: Record<string, Vertex> = {};
  if (!hub) return world;
  world[hub.id] = { x:0, y:0, z:0 };
  const rest = sorted.filter(e => e !== hub);
  rest.forEach((e,i) => {
    const count = rest.length;
    const angle = count < 16
      ? i * Math.PI * 2 / count - 1.21 + .075 * Math.sin(i * 3.7)
      : i * goldenAngle - .78;
    const s = count < 16
      ? (count < 8 ? .87 : .8) + (count < 8 ? .08 : .16) * Math.cos(i * 2.64)
      : Math.sqrt(.06 + .88 * (i+1) / (count+1));
    const z = (i % 2 ? -1 : 1) * Math.sqrt(1-s*s) * (144 + 27 * Math.sin(i * 1.92));
    world[e.id] = { x:182 * s * Math.cos(angle), y:182 * s * Math.sin(angle), z };
  });
  return world;
}

/** Rotate in world space (Y then X), then project. Retain camera-space depth
 * for painter order, inverse drag projection, attenuation and apparent size. */
export function project(p: Vertex, mode: MapMode, camera: Camera): Vertex {
  if (mode === '2d') return { x:centre.x + aspect*p.x, y:centre.y+p.y, z:0 };
  const cy = Math.cos(camera.yaw), sy = Math.sin(camera.yaw);
  const cx = Math.cos(camera.pitch), sx = Math.sin(camera.pitch);
  const rotated = p.z * cy - p.x * sy;
  const z = rotated * cx + p.y * sx;
  const scale = focal / Math.max(100, focal - z);
  return {
    x: centre.x + (p.x*cy + p.z*sy) * scale * aspect,
    y: centre.y + (p.y*cx - rotated*sx) * scale,
    z,
  };
}

export function unproject(p: Vertex, mode: MapMode, camera: Camera): Vertex {
  const x = (p.x - centre.x) / aspect, y = p.y - centre.y;
  if (mode === '2d') return { x,y,z:p.z };
  const cy = Math.cos(camera.yaw), sy = Math.sin(camera.yaw);
  const cx = Math.cos(camera.pitch), sx = Math.sin(camera.pitch);
  const scale = (focal - p.z) / focal;
  const vz = p.z * cx - y * scale * sx;
  return { x:x*scale*cy - vz*sy, y:y*scale*cx + p.z*sx, z:vz*cy + x*scale*sy };
}

function pathString(a: Point, b: Point, c: Point) {
  return 'M' + a.x.toFixed(1) + ' ' + a.y.toFixed(1) + ' Q' + b.x.toFixed(1) + ' ' + b.y.toFixed(1) + ' ' + c.x.toFixed(1) + ' ' + c.y.toFixed(1);
}

/** Separate parallel edges, including reverse pairs. Find a bend with some
 * breathing room around intermediate nodes, then trim both tips along
 * the actual curve tangents so arrowheads never land on the endpoint. */
export function routeEdges(edges: GraphEdge[], glyphs: Glyph[]): Record<string,Curve> {
  const byId = new Map(glyphs.map(n => [n.id,n]));
  const bundles = new Map<string,GraphEdge[]>();
  const paths: Record<string,Curve> = {};
  for (const e of edges) {
    const key = JSON.stringify([e.srcEntityId,e.dstEntityId].sort());
    const list = bundles.get(key) ?? [];
    list.push(e);
    bundles.set(key,list);
  }
  for (const list of bundles.values()) {
    const first = list[0]!;
    const a = byId.get(first.srcEntityId), b = byId.get(first.dstEntityId);
    if (!a || !b) continue;
    const dx = b.x-a.x, dy = b.y-a.y, length = Math.hypot(dx,dy);
    const ux = dx/(length || 1), uy = dy/(length || 1);
    const gap = Math.min(34, Math.max(13, length * .16), 154 / list.length);
    const curve = Math.min(34, length*.13) * (dx < 0 ? -1 : 1);
    const obstacles: Array<{ t:number; normal:number; clearance:number }> = [];
    for (const n of glyphs) {
      if (n === a || n === b) continue;
      const t = ((n.x-a.x)*ux + (n.y-a.y)*uy) / (length || 1);
      if (t < .04 || t > .96) continue;
      const normal = (n.y-a.y)*ux - (n.x-a.x)*uy;
      if (Math.abs(normal) < 130) obstacles.push({ t:2*t*(1-t), normal, clearance:n.radius+8 });
    }
    const slots: number[] = [];
    list.forEach((e,i) => {
      if (length < a.radius+b.radius+10) {
        const r = Math.max(a.radius,b.radius), spread = 38 + i*12;
        const from = { x:a.x - r*.8, y:a.y-r*.8 };
        const to = { x:b.x+r*.9, y:b.y-r*.9 };
        const c1 = { x:a.x-spread, y:a.y-spread*1.4 };
        const c2 = { x:b.x+spread, y:b.y-spread*1.4 };
        paths[e.id] = { from, to, control:c1, d:'M'+from.x+' '+from.y+' C'+c1.x+' '+c1.y+' '+c2.x+' '+c2.y+' '+to.x+' '+to.y };
        return;
      }
      const natural = list.length === 1 ? curve : (i-(list.length-1)/2)*gap;
      let bend = natural, best = Infinity;
      for (const shift of [0, -28,28,-56,56,-88,88,-134,134]) {
        const offset = natural + shift;
        const cost = Math.abs(shift)*.1 + Math.abs(offset)*.022;
        if (cost >= best) continue;
        let penalty = 0;
        for (const block of obstacles) {
          const d = Math.abs(block.normal - block.t*offset);
          if (d < block.clearance) penalty += (block.clearance-d)*4;
        }
        for (const taken of slots) penalty += Math.max(0, gap*.9 - Math.abs(taken-offset))*9;
        if (cost + penalty < best) { best = cost+penalty; bend = offset; }
      }
      slots.push(bend);
      const control = { x:(a.x+b.x)/2 - uy*bend, y:(a.y+b.y)/2 + ux*bend };
      function trim(node: Glyph, pad: number) {
        const k = (node.radius + pad) / Math.max(1,Math.hypot(control.x-node.x,control.y-node.y));
        return { x:node.x+(control.x-node.x)*k, y:node.y+(control.y-node.y)*k };
      }
      const from = trim(e.srcEntityId === a.id ? a : b, 3);
      const to = trim(e.dstEntityId === b.id ? b : a, 6);
      paths[e.id] = { from, control, to, d:pathString(from, control, to) };
    });
  }
  return paths;
}

interface Box extends Point { halfWidth: number; halfHeight: number }
interface Caption extends Box { text:string }
function intersects(a: Box, b: Box) {
  return Math.abs(a.x-b.x) < a.halfWidth+b.halfWidth && Math.abs(a.y-b.y) < a.halfHeight+b.halfHeight;
}
function shorten(name: string, fontSize: number, space: number) {
  const chars = [...name];
  let width = 0, text = '';
  for (const c of chars) {
    const unit = /[A-ZMW@#]/.test(c) ? .9 : /[\x00-\xff]/.test(c) ? .63 : 1.02;
    if (width + unit*fontSize > space - fontSize) return { text: text+'…', width:width+fontSize };
    text += c;
    width += unit*fontSize;
  }
  return { text,width };
}

/** Check eight placements per node in priority order. Drop low-priority
 * captions rather than put two names on the same baseline. The full names
 * remain in the focus readout, keyboard controls and node selector. */
export function placeNames(nodes: Glyph[], paths: Curve[], size: number, budget: number, zoom: number) {
  const labels: Record<string,Caption> = {};
  const occupied: Box[] = nodes.map(n => ({ x:n.x, y:n.y, halfWidth:n.radius+4, halfHeight:n.radius+4 }));
  const ranked = nodes.slice().sort((a,b) => b.rank-a.rank);
  const samples: Point[] = [];
  for (const { from, to, control } of paths) {
    for (let i=1; i<12; i++) {
      const t = i / 12, u = 1-t;
      samples.push({ x:u*u*from.x+2*u*t*control.x+t*t*to.x, y:u*u*from.y+2*u*t*control.y+t*t*to.y });
    }
  }
  let shown = 0;
  for (const n of ranked) {
    if (shown >= budget) break;
    const { text, width } = shorten(n.name,size, Math.min(210, size*(nodes.length > 20 ? 7.8 : 9.5)));
    const halfWidth = width/2 + 5, halfHeight = size*.65 + 2;
    const x = n.radius + 6 + halfWidth, y = n.radius + 6 + halfHeight;
    const side = n.x >= centre.x ? 1 : -1;
    const above = n.y >= centre.y ? 1 : -1;
    const offsets = [[0,y],[0,-y],[side*x,0],[-side*x,0],[side*x*.78,above*y],
      [-side*x*.78,above*y],[side*x*.78,-above*y],[-side*x*.78,-above*y]] as const;
    let chosen: Caption | undefined;
    let best = Infinity;
    for (const [i,[dx,dy]] of offsets.entries()) {
      const box = { x:n.x+dx,y:n.y+dy,halfWidth,halfHeight,text };
      if (zoom <= 1 && (box.x-halfWidth < 5 || box.x+halfWidth > 715 || box.y-halfHeight < 5 || box.y+halfHeight > 475)) continue;
      if (occupied.some(other => intersects(box,other))) continue;
      let cost = i*.1;
      for (const p of samples) {
        if (Math.abs(p.x-box.x) < halfWidth && Math.abs(p.y-box.y) < halfHeight) cost += .7;
        if (cost > best) break;
      }
      if (cost < best) { best = cost; chosen = box; }
      if (!cost) break;
    }
    if (chosen) {
      labels[n.id] = chosen;
      occupied.push(chosen);
      shown++;
    }
  }
  return labels;
}
