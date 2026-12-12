import { describe, expect, it } from 'vitest';
import type { GraphEntity, GraphEdge } from '@pme/shared';
import { scatter, project, unproject, placeNames, routeEdges, upright, type Glyph } from './graphScene';

function node(i: number): GraphEntity {
  return {
    id:'n'+i, canonicalName:i ? 'Independent research / 第'+i+'期读书会' : 'Owner',
    aliases:[], summary:'', entityType:i ? 'event' : 'person', userId:'synthetic', createdAt:0, updatedAt:0,
  };
}
function link(i: number, reverse = false): GraphEdge {
  return {
    id:'edge'+i, srcEntityId:reverse ? 'n1' : 'n0', dstEntityId:reverse ? 'n0' : 'n1',
    relationType:'ancestor_of', status:'active', lifecycleState:'active', weight:1, confidence:1,
    evidenceMemoryId:null, reviewStatus:'confirmed', validFrom:null, validUntil:null, version:1,
    userId:'synthetic', createdAt:0, updatedAt:0,
  };
}

describe('knowledge graph geometry', () => {
  it('inverts a camera rotation and perspective projection at a fixed drag depth', () => {
    const point = { x:-30,y:55,z:170 };
    for (const yaw of [0, .91, -2.6]) {
      const camera = { yaw,pitch:-.93 };
      const result = unproject(project(point,'3d',camera),'3d',camera);
      for (const axis of ['x','y','z'] as const) expect(result[axis]).toBeCloseTo(point[axis],6);
    }
  });

  it('keeps opposite and parallel paths separate, including a flat horizontal pair', () => {
    const glyphs: Glyph[] = [0,1].map(i => ({
      x:150+320*i,y:120,z:0,id:'n'+i,radius:18,name:'test',depth:0,rank:1,
    }));
    const paths = Object.values(routeEdges([link(1),link(2,true),link(3)],glyphs));
    expect(new Set(paths.map(path=>path.control.y)).size).toBe(3);
    expect(paths[1]!.from.x).toBeGreaterThan(paths[1]!.to.x);
  });

  it.each([12,35])('does not stack captions, even with %i long mixed-language names', count => {
    const entities = Array.from({length:count},(_,i)=>node(i));
    const world = scatter(entities,{});
    expect(Object.keys(world)).toHaveLength(count);
    for (const mode of ['2d','3d'] as const) {
      const points: Glyph[] = entities.map(n=>({
        ...project(world[n.id]!,mode,upright), id:n.id, name:n.canonicalName, rank:1, radius:16, depth:0,
      }));
      const paths = Object.values(routeEdges([link(1),link(2,true)],points));
      const labels = Object.values(placeNames(points,paths,14,16,1));
      expect(labels.length).toBeGreaterThan(4);
      labels.forEach((a,i) => {
        for (const b of labels.slice(i+1)) {
          expect(Math.abs(a.x-b.x)>=a.halfWidth+b.halfWidth || Math.abs(a.y-b.y)>=a.halfHeight+b.halfHeight).toBe(true);
        }
      });
    }
  });
});
