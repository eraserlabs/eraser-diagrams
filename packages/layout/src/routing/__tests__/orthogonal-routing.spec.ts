import { describe, expect, it } from 'vitest';
import { LayoutManager } from '../../LayoutManager.js';
import type { LayoutEntity, XYPoint } from '../../types.js';
import { executeOrthogonalRouting } from '../orthogonal/execute.js';
import type { OrthogonalRoutingRequest } from '../orthogonal/types.js';

function makeManager(entities: LayoutEntity[]): LayoutManager {
  return new LayoutManager({ entities, connections: [] });
}

function isOrthogonal(pts: readonly XYPoint[]): boolean {
  if (pts.length < 2) {
    return false;
  }
  for (let i = 0; i + 1 < pts.length; i += 1) {
    const dx = Math.abs(pts[i + 1].x - pts[i].x);
    const dy = Math.abs(pts[i + 1].y - pts[i].y);
    if (dx > 1e-4 && dy > 1e-4) {
      return false;
    }
    if (dx <= 1e-4 && dy <= 1e-4) {
      return false;
    }
  }
  return true;
}

function segmentPiercesBox(a: XYPoint, b: XYPoint, box: LayoutEntity): boolean {
  const eps = 1e-4;
  if (Math.abs(a.x - b.x) <= eps) {
    return (
      a.x > box.x + eps &&
      a.x < box.x + box.width - eps &&
      Math.min(Math.max(a.y, b.y), box.y + box.height) - Math.max(Math.min(a.y, b.y), box.y) > eps
    );
  }
  return (
    a.y > box.y + eps &&
    a.y < box.y + box.height - eps &&
    Math.min(Math.max(a.x, b.x), box.x + box.width) - Math.max(Math.min(a.x, b.x), box.x) > eps
  );
}

function routesAvoidObstacles(
  routes: readonly (readonly XYPoint[])[],
  entities: readonly LayoutEntity[],
  requests: readonly OrthogonalRoutingRequest[],
): boolean {
  for (let r = 0; r < routes.length; r += 1) {
    const pts = routes[r];
    if (!isOrthogonal(pts)) {
      return false;
    }
    const req = requests[r];
    const fromIdx = req.from.kind === 'point' ? -1 : req.from.entityIndex;
    const toIdx = req.to.kind === 'point' ? -1 : req.to.entityIndex;
    for (let i = 0; i + 1 < pts.length; i += 1) {
      for (let e = 0; e < entities.length; e += 1) {
        if (entities[e].isContainer) {
          continue;
        }
        if (i === 0 && e === fromIdx) {
          continue;
        }
        if (i === pts.length - 2 && e === toIdx) {
          continue;
        }
        if (segmentPiercesBox(pts[i], pts[i + 1], entities[e])) {
          return false;
        }
      }
    }
  }
  return true;
}

describe('orthogonal channel-skeleton routing', () => {
  it('solves the blocked-center tall shape counterexample with a straight upper route', () => {
    const entities: LayoutEntity[] = [
      { id: 'A', x: 0, y: 0, width: 60, height: 220 },
      { id: 'B', x: 100, y: 70, width: 60, height: 80 },
      { id: 'C', x: 240, y: 0, width: 60, height: 60 },
    ];
    const requests: OrthogonalRoutingRequest[] = [
      {
        requestIndex: 0,
        from: { entityIndex: 0, face: 'right' },
        to: { entityIndex: 2, face: 'left' },
      },
    ];
    const res = executeOrthogonalRouting(makeManager(entities), requests, { mode: 'commit' });
    expect(res.failedRequestIndexes).toEqual([]);
    expect(routesAvoidObstacles(res.routes, entities, requests)).toBe(true);
    expect(res.routes[0].length).toBe(2);
    expect(res.routes[0][0].y).toBeLessThan(70);
  });

  it('routes cleanly through a narrow 10px physical gap', () => {
    const entities: LayoutEntity[] = [
      { id: 'src', x: 0, y: 50, width: 50, height: 50 },
      { id: 'topWall', x: 100, y: 0, width: 60, height: 70 },
      { id: 'botWall', x: 100, y: 80, width: 60, height: 70 },
      { id: 'dst', x: 220, y: 50, width: 50, height: 50 },
    ];
    const requests: OrthogonalRoutingRequest[] = [
      {
        requestIndex: 0,
        from: { entityIndex: 0, face: 'right' },
        to: { entityIndex: 3, face: 'left' },
      },
    ];
    const res = executeOrthogonalRouting(makeManager(entities), requests, { mode: 'commit' });
    expect(res.failedRequestIndexes).toEqual([]);
    expect(routesAvoidObstacles(res.routes, entities, requests)).toBe(true);
    expect(res.routes[0][0].y).toBeGreaterThan(70);
    expect(res.routes[0][0].y).toBeLessThan(80);
  });

  it('produces a mirrored, bend-aligned 3-way fan without crossings', () => {
    const entities: LayoutEntity[] = [
      { id: 'root', x: 160, y: 0, width: 80, height: 50 },
      { id: 'left', x: 0, y: 160, width: 80, height: 50 },
      { id: 'mid', x: 160, y: 160, width: 80, height: 50 },
      { id: 'right', x: 320, y: 160, width: 80, height: 50 },
    ];
    const requests: OrthogonalRoutingRequest[] = [
      {
        requestIndex: 0,
        from: { entityIndex: 0, face: 'down' },
        to: { entityIndex: 1, face: 'up' },
      },
      {
        requestIndex: 1,
        from: { entityIndex: 0, face: 'down' },
        to: { entityIndex: 2, face: 'up' },
      },
      {
        requestIndex: 2,
        from: { entityIndex: 0, face: 'down' },
        to: { entityIndex: 3, face: 'up' },
      },
    ];
    const res = executeOrthogonalRouting(makeManager(entities), requests, { mode: 'fast' });
    expect(res.failedRequestIndexes).toEqual([]);
    expect(routesAvoidObstacles(res.routes, entities, requests)).toBe(true);

    const px0 = res.routes[0][0].x;
    const px1 = res.routes[1][0].x;
    const px2 = res.routes[2][0].x;
    expect(px0).toBeLessThan(px1);
    expect(px1).toBeLessThan(px2);
    expect(Math.abs((px0 + px2) / 2 - 200)).toBeLessThanOrEqual(2);
    expect(Math.abs(px1 - 200)).toBeLessThanOrEqual(2);

    expect(res.routes[0].length).toBe(4);
    expect(res.routes[2].length).toBe(4);
    expect(Math.abs(res.routes[0][1].y - res.routes[2][1].y)).toBeLessThanOrEqual(2);
  });

  it('separates parallel labeled lines cleanly and places labels on-line', () => {
    const entities: LayoutEntity[] = [
      { id: 'A', x: 0, y: 0, width: 80, height: 120 },
      { id: 'B', x: 260, y: 0, width: 80, height: 120 },
    ];
    const requests: OrthogonalRoutingRequest[] = [
      {
        requestIndex: 0,
        from: { entityIndex: 0, face: 'right' },
        to: { entityIndex: 1, face: 'left' },
        labelSize: { width: 50, height: 18 },
      },
      {
        requestIndex: 1,
        from: { entityIndex: 0, face: 'right' },
        to: { entityIndex: 1, face: 'left' },
        labelSize: { width: 50, height: 18 },
      },
    ];
    const res = executeOrthogonalRouting(makeManager(entities), requests, { mode: 'commit' });
    expect(res.failedRequestIndexes).toEqual([]);
    expect(Math.abs(res.routes[0][0].y - res.routes[1][0].y)).toBeGreaterThanOrEqual(8);
    expect(res.labels.length).toBe(2);
    expect(res.labels.every((l) => l.state === 'on-line')).toBe(true);
    expect(res.labels.every((l) => l.collisions.label === 0 && l.collisions.entity === 0)).toBe(
      true,
    );
  });

  it('preserves adoptedPoints incumbents verbatim during live drag', () => {
    const entities: LayoutEntity[] = [
      { id: 'A', x: 0, y: 0, width: 60, height: 60 },
      { id: 'B', x: 200, y: 0, width: 60, height: 60 },
      { id: 'C', x: 0, y: 100, width: 60, height: 60 },
      { id: 'D', x: 200, y: 100, width: 60, height: 60 },
    ];
    const adopted: [number, number][] = [
      [60, 30],
      [200, 30],
    ];
    const requests: OrthogonalRoutingRequest[] = [
      {
        requestIndex: 0,
        from: { entityIndex: 0, face: 'right' },
        to: { entityIndex: 1, face: 'left' },
        adoptedPoints: adopted,
      },
      {
        requestIndex: 1,
        from: { entityIndex: 2, face: 'right' },
        to: { entityIndex: 3, face: 'left' },
      },
    ];
    const res = executeOrthogonalRouting(makeManager(entities), requests, { mode: 'fast' });
    expect(res.failedRequestIndexes).toEqual([]);
    expect(res.routes[0]).toEqual([
      { x: 60, y: 30 },
      { x: 200, y: 30 },
    ]);
    expect(routesAvoidObstacles(res.routes, entities, requests)).toBe(true);
  });

  it('keeps authored tracks exact when opposite faces are offset by 1px', () => {
    const entities: LayoutEntity[] = [
      { id: 'A', x: 19, y: 0, width: 60, height: 50 },
      { id: 'B', x: 20, y: 120, width: 60, height: 50 },
    ];
    const requests: OrthogonalRoutingRequest[] = [
      {
        requestIndex: 0,
        from: { entityIndex: 0, face: 'down', authoredTrack: 49 },
        to: { entityIndex: 1, face: 'up', authoredTrack: 50 },
      },
    ];
    const res = executeOrthogonalRouting(makeManager(entities), requests, { mode: 'commit' });
    expect(res.failedRequestIndexes).toEqual([]);
    expect(routesAvoidObstacles(res.routes, entities, requests)).toBe(true);
    expect(res.routes[0][0].x).toBe(49);
    expect(res.routes[0][res.routes[0].length - 1].x).toBe(50);
  });

  it('orders antiparallel Z-pairs with consistent chirality and zero crossings', () => {
    const entities: LayoutEntity[] = [
      { id: 'A', x: 0, y: 0, width: 80, height: 80 },
      { id: 'B', x: 260, y: 140, width: 80, height: 80 },
    ];
    const requests: OrthogonalRoutingRequest[] = [
      {
        requestIndex: 0,
        from: { entityIndex: 0, face: 'right' },
        to: { entityIndex: 1, face: 'left' },
      },
      {
        requestIndex: 1,
        from: { entityIndex: 1, face: 'left' },
        to: { entityIndex: 0, face: 'right' },
      },
    ];
    const res = executeOrthogonalRouting(makeManager(entities), requests, { mode: 'fast' });
    expect(res.failedRequestIndexes).toEqual([]);
    expect(routesAvoidObstacles(res.routes, entities, requests)).toBe(true);
    expect(countProperCrossings(res.routes[0], res.routes[1])).toBe(0);
  });

  it('keeps interior bends strictly off container borders (zero touching-cap)', () => {
    const entities: LayoutEntity[] = [
      { id: 'G1', x: 0, y: 0, width: 200, height: 180, isContainer: true },
      { id: 'A', x: 20, y: 60, width: 60, height: 60, containerId: 'G1' },
      { id: 'Blocker', x: 120, y: 60, width: 60, height: 60, containerId: 'G1' },
      { id: 'G2', x: 280, y: 0, width: 160, height: 180, isContainer: true },
      { id: 'B', x: 310, y: 60, width: 100, height: 60, containerId: 'G2' },
    ];
    const requests: OrthogonalRoutingRequest[] = [
      {
        requestIndex: 0,
        from: { entityIndex: 1, face: 'right' },
        to: { entityIndex: 4, face: 'left' },
      },
    ];
    const res = executeOrthogonalRouting(makeManager(entities), requests, { mode: 'commit' });
    expect(res.failedRequestIndexes).toEqual([]);
    expect(routesAvoidObstacles(res.routes, entities, requests)).toBe(true);
    const pts = res.routes[0];
    for (let i = 1; i + 1 < pts.length; i += 1) {
      const p = pts[i];
      for (const c of entities.filter((e) => e.isContainer)) {
        const onVerticalWall =
          (Math.abs(p.x - c.x) < 0.5 || Math.abs(p.x - (c.x + c.width)) < 0.5) &&
          p.y >= c.y - 2 &&
          p.y <= c.y + c.height + 2;
        const onHorizontalWall =
          (Math.abs(p.y - c.y) < 0.5 || Math.abs(p.y - (c.y + c.height)) < 0.5) &&
          p.x >= c.x - 2 &&
          p.x <= c.x + c.width + 2;
        expect(onVerticalWall || onHorizontalWall).toBe(false);
      }
    }
  });

  it('keeps narrow child ports centered when connecting to a wide container face', () => {
    const entities: LayoutEntity[] = [
      { id: 'WideGroup', x: 0, y: 0, width: 600, height: 120, isContainer: true },
      { id: 'Inner', x: 40, y: 30, width: 80, height: 60, containerId: 'WideGroup' },
      { id: 'Child', x: 460, y: 220, width: 80, height: 60 },
    ];
    const requests: OrthogonalRoutingRequest[] = [
      {
        requestIndex: 0,
        from: { entityIndex: 0, face: 'down' },
        to: { entityIndex: 2, face: 'up' },
      },
    ];
    const res = executeOrthogonalRouting(makeManager(entities), requests, { mode: 'fast' });
    expect(res.failedRequestIndexes).toEqual([]);
    expect(routesAvoidObstacles(res.routes, entities, requests)).toBe(true);
    const endPt = res.routes[0][res.routes[0].length - 1];
    expect(Math.abs(endPt.x - 500)).toBeLessThanOrEqual(6);
  });

  it('avoids container group titles when routing around an obstacle', () => {
    const entities: LayoutEntity[] = [
      {
        id: 'G',
        x: 0,
        y: 0,
        width: 360,
        height: 220,
        isContainer: true,
        textPlacement: { relativeX: 20, relativeY: 8, width: 160, height: 24 },
      },
      { id: 'A', x: 20, y: 80, width: 60, height: 60, containerId: 'G' },
      { id: 'Mid', x: 150, y: 60, width: 60, height: 90, containerId: 'G' },
      { id: 'B', x: 280, y: 80, width: 60, height: 60, containerId: 'G' },
    ];
    const requests: OrthogonalRoutingRequest[] = [
      {
        requestIndex: 0,
        from: { entityIndex: 1, face: 'right' },
        to: { entityIndex: 3, face: 'left' },
      },
    ];
    const res = executeOrthogonalRouting(makeManager(entities), requests, { mode: 'commit' });
    expect(res.failedRequestIndexes).toEqual([]);
    expect(routesAvoidObstacles(res.routes, entities, requests)).toBe(true);
    const titleBox: LayoutEntity = { id: 'title', x: 20, y: 8, width: 160, height: 24 };
    const pts = res.routes[0];
    for (let i = 0; i + 1 < pts.length; i += 1) {
      expect(segmentPiercesBox(pts[i], pts[i + 1], titleBox)).toBe(false);
    }
  });

  it('keeps a forced-crossing multi-bend shared trunk to at most 1 crossing (no braiding)', () => {
    const entities: LayoutEntity[] = [
      { id: 'S1', x: 300, y: 0, width: 60, height: 50 },
      { id: 'S2', x: 220, y: 0, width: 60, height: 50 },
      { id: 'Wall', x: 100, y: 110, width: 120, height: 80 },
      { id: 'T1', x: 0, y: 260, width: 60, height: 50 },
      { id: 'T2', x: 80, y: 260, width: 60, height: 50 },
    ];
    const requests: OrthogonalRoutingRequest[] = [
      {
        requestIndex: 0,
        from: { entityIndex: 0, face: 'down' },
        to: { entityIndex: 3, face: 'up' },
      },
      {
        requestIndex: 1,
        from: { entityIndex: 1, face: 'down' },
        to: { entityIndex: 4, face: 'up' },
      },
    ];
    const res = executeOrthogonalRouting(makeManager(entities), requests, { mode: 'commit' });
    expect(res.failedRequestIndexes).toEqual([]);
    expect(routesAvoidObstacles(res.routes, entities, requests)).toBe(true);
    expect(countProperCrossings(res.routes[0], res.routes[1])).toBeLessThanOrEqual(1);
  });

  it('routes staggered opposing faces across a 30px gap with a clean 2-bend Z-jog (no U-hook)', () => {
    const entities: LayoutEntity[] = [
      { id: 'G', x: 0, y: 0, width: 420, height: 260, isContainer: true },
      { id: 'A', x: 60, y: 140, width: 50, height: 50, containerId: 'G' },
      { id: 'B', x: 210, y: 60, width: 50, height: 50, containerId: 'G' },
    ];
    const requests: OrthogonalRoutingRequest[] = [
      {
        requestIndex: 0,
        from: { entityIndex: 1, face: 'up' },
        to: { entityIndex: 2, face: 'down' },
      },
    ];
    const res = executeOrthogonalRouting(makeManager(entities), requests, { mode: 'commit' });
    expect(res.failedRequestIndexes).toEqual([]);
    expect(routesAvoidObstacles(res.routes, entities, requests)).toBe(true);
    expect(res.routes[0].length).toBe(4);
    expect(res.routes[0][1].y).toBeGreaterThan(110);
    expect(res.routes[0][1].y).toBeLessThan(140);
  });

  it('quantizes tight 1px gaps and fractional parallel label sizes to exact integer pixels', () => {
    const entities: LayoutEntity[] = [
      { id: 'A', x: 0, y: 0, width: 80, height: 120 },
      { id: 'B', x: 260, y: 0, width: 80, height: 120 },
      { id: 'Top', x: 100, y: 0, width: 60, height: 59 },
      { id: 'Bot', x: 100, y: 60, width: 60, height: 60 },
    ];
    const requests: OrthogonalRoutingRequest[] = [
      {
        requestIndex: 0,
        from: { entityIndex: 0, face: 'right' },
        to: { entityIndex: 1, face: 'left' },
        labelSize: { width: 48.5, height: 15.4 },
      },
      {
        requestIndex: 1,
        from: { entityIndex: 0, face: 'right' },
        to: { entityIndex: 1, face: 'left' },
        labelSize: { width: 48.5, height: 15.4 },
      },
    ];
    const res = executeOrthogonalRouting(makeManager(entities), requests, { mode: 'commit' });
    expect(res.failedRequestIndexes).toEqual([]);
    for (const pts of res.routes) {
      for (const p of pts) {
        expect(Number.isInteger(p.x)).toBe(true);
        expect(Number.isInteger(p.y)).toBe(true);
      }
    }
    for (const label of res.labels) {
      expect(Number.isInteger(label.rect.x)).toBe(true);
      expect(Number.isInteger(label.rect.y)).toBe(true);
    }
  });

  it('fails fast with zero A* expansions when a dragged point endpoint sits inside an obstacle', () => {
    const entities: LayoutEntity[] = [
      { id: 'A', x: 0, y: 0, width: 60, height: 60 },
      { id: 'Box', x: 160, y: 0, width: 80, height: 80 },
    ];
    const requests: OrthogonalRoutingRequest[] = [
      {
        requestIndex: 0,
        from: { entityIndex: 0, face: 'right' },
        to: { kind: 'point', x: 200, y: 40 },
      },
    ];
    const res = executeOrthogonalRouting(makeManager(entities), requests, { mode: 'fast' });
    expect(res.failedRequestIndexes).toEqual([0]);
    expect(res.diagnostics.expandedStates).toBe(0);
  });

  it('does not attach a single unpinned leaf port to a 3px corner overhang sliver when the face center has headroom', () => {
    // Mirrors pp-spanning-footer: `c_llm` overhangs `c_iface` above it by 3px (`1523` vs `1520`)
    // with a 20px vertical gap above `c_llm`. The route from `c_orch.left -> c_llm.up` must not
    // jam into the 3px corner sliver at x=1522; it should enter near the center of `c_llm.up`.
    const entities: LayoutEntity[] = [
      { id: 'c_iface', x: 1250, y: 180, width: 270, height: 150 },
      { id: 'c_orch', x: 1550, y: 180, width: 270, height: 150 },
      { id: 'c_llm', x: 1250, y: 350, width: 273, height: 150 },
    ];
    const requests: OrthogonalRoutingRequest[] = [
      {
        requestIndex: 0,
        from: { entityIndex: 1, face: 'left' },
        to: { entityIndex: 2, face: 'up' },
      },
    ];
    const res = executeOrthogonalRouting(makeManager(entities), requests, { mode: 'commit' });
    expect(res.failedRequestIndexes).toEqual([]);
    expect(routesAvoidObstacles(res.routes, entities, requests)).toBe(true);
    const endPt = res.routes[0][res.routes[0].length - 1];
    expect(endPt.y).toBe(350);
    // Must stay comfortably inside c_llm.up [1250, 1523] near center (~1386), never hugging 1522.
    expect(endPt.x).toBeGreaterThanOrEqual(1300);
    expect(endPt.x).toBeLessThanOrEqual(1470);
  });

  it('keeps narrow pass-through child nodes centered and skip-level banner routes hitch-free beneath a wide spanning bar', () => {
    // Mirrors org-structure-c-suite: 1240px C-suite banner over 160px 2nd-tier VP boxes with
    // pass-through up+down spines and skip-level connections from nested leads back up to C-suite.
    const entities: LayoutEntity[] = [
      { id: 'c-suite', x: 25, y: 15, width: 1240, height: 60 },
      { id: 'vp-product', x: 85, y: 175, width: 160, height: 60 },
      { id: 'vp-eng', x: 325, y: 175, width: 160, height: 60 },
      { id: 'vp-design', x: 565, y: 175, width: 160, height: 60 },
      { id: 'vp-infra', x: 805, y: 175, width: 160, height: 60 },
      { id: 'grp-product', x: 25, y: 315, width: 280, height: 200, isContainer: true },
      { id: 'lead-product', x: 45, y: 375, width: 120, height: 50 },
      { id: 'grp-eng', x: 345, y: 315, width: 280, height: 200, isContainer: true },
      { id: 'lead-eng', x: 365, y: 375, width: 120, height: 50 },
      { id: 'grp-design', x: 665, y: 315, width: 280, height: 200, isContainer: true },
      { id: 'lead-design', x: 685, y: 375, width: 120, height: 50 },
      { id: 'grp-infra', x: 985, y: 315, width: 280, height: 200, isContainer: true },
      { id: 'lead-infra', x: 1005, y: 375, width: 120, height: 50 },
    ];
    const requests: OrthogonalRoutingRequest[] = [
      { requestIndex: 0, from: { entityIndex: 0, face: 'down' }, to: { entityIndex: 1, face: 'up' } },
      { requestIndex: 1, from: { entityIndex: 0, face: 'down' }, to: { entityIndex: 2, face: 'up' } },
      { requestIndex: 2, from: { entityIndex: 0, face: 'down' }, to: { entityIndex: 3, face: 'up' } },
      { requestIndex: 3, from: { entityIndex: 0, face: 'down' }, to: { entityIndex: 4, face: 'up' } },
      { requestIndex: 4, from: { entityIndex: 1, face: 'down' }, to: { entityIndex: 5, face: 'up' } },
      { requestIndex: 5, from: { entityIndex: 2, face: 'down' }, to: { entityIndex: 7, face: 'up' } },
      { requestIndex: 6, from: { entityIndex: 3, face: 'down' }, to: { entityIndex: 9, face: 'up' } },
      { requestIndex: 7, from: { entityIndex: 4, face: 'down' }, to: { entityIndex: 11, face: 'up' } },
      { requestIndex: 8, from: { entityIndex: 6, face: 'up' }, to: { entityIndex: 0, face: 'down' } },
      { requestIndex: 9, from: { entityIndex: 8, face: 'up' }, to: { entityIndex: 0, face: 'down' } },
      { requestIndex: 10, from: { entityIndex: 10, face: 'up' }, to: { entityIndex: 0, face: 'down' } },
      { requestIndex: 11, from: { entityIndex: 12, face: 'up' }, to: { entityIndex: 0, face: 'down' } },
    ];
    const res = executeOrthogonalRouting(makeManager(entities), requests, { mode: 'commit' });
    expect(res.failedRequestIndexes).toEqual([]);
    expect(routesAvoidObstacles(res.routes, entities, requests)).toBe(true);

    // Every 2nd-tier VP box stays centered and preserves a collinear up/down pass-through spine.
    for (let i = 0; i < 4; i += 1) {
      const vp = entities[i + 1];
      const cx = vp.x + vp.width / 2;
      const inRoute = res.routes[i];
      const outRoute = res.routes[i + 4];
      const inX = inRoute[inRoute.length - 1].x;
      const outX = outRoute[0].x;
      expect(inRoute.length).toBe(2);
      expect(Math.abs(inX - cx)).toBeLessThanOrEqual(4);
      expect(Math.abs(inX - outX)).toBeLessThanOrEqual(2);
    }

    // Skip-level routes through the gaps around vp-product and between vp-eng/vp-design must
    // enter c-suite cleanly with 2 bends (4 points) and zero micro-hitches.
    expect(res.routes[8].length).toBe(4);
    expect(res.routes[9].length).toBe(4);
  });

  it('passes container-to-container routes straight across transparent container walls with safe leaf clearance and avoids diving under enclosing containers', () => {
    // Mirrors pp-shionogi-bottom-span-fit: stacked wide containers where a straight cross-tier
    // container link must pass cleanly through an intermediate container without hitching on its
    // border port or grazing an internal leaf, and commit repair must not dive under g_enterprise.
    const entities: LayoutEntity[] = [
      { id: 'g_workspace', x: 15, y: 425, width: 1240, height: 160, isContainer: true },
      { id: 'claudec', x: 725, y: 490, width: 50, height: 50 },
      { id: 'g_bedrock', x: 15, y: 605, width: 1240, height: 160, isContainer: true },
      { id: 'sonnet', x: 175, y: 670, width: 50, height: 50 },
      { id: 'opus', x: 525, y: 670, width: 50, height: 50 },
      { id: 'nova', x: 875, y: 670, width: 50, height: 50 },
      { id: 'g_data', x: 15, y: 785, width: 1240, height: 160, isContainer: true },
      { id: 'opensearch', x: 845, y: 850, width: 50, height: 50 },
      { id: 'kb', x: 1045, y: 850, width: 50, height: 50 },
      { id: 'g_enterprise', x: 15, y: 965, width: 1240, height: 150, isContainer: true },
      { id: 'sp', x: 65, y: 1030, width: 50, height: 50 },
      { id: 'veeva', x: 265, y: 1030, width: 50, height: 50 },
      { id: 'fda', x: 465, y: 1030, width: 50, height: 50 },
      { id: 'cdl', x: 655, y: 1030, width: 50, height: 50 },
      { id: 'pubs', x: 845, y: 1030, width: 50, height: 50 },
    ];
    const requests: OrthogonalRoutingRequest[] = [
      { requestIndex: 0, from: { entityIndex: 1, face: 'down' }, to: { entityIndex: 3, face: 'up' } },
      { requestIndex: 1, from: { entityIndex: 0, face: 'down' }, to: { entityIndex: 2, face: 'up' } },
      { requestIndex: 2, from: { entityIndex: 0, face: 'down' }, to: { entityIndex: 6, face: 'up' } },
      { requestIndex: 3, from: { entityIndex: 2, face: 'down' }, to: { entityIndex: 6, face: 'up' } },
      { requestIndex: 4, from: { entityIndex: 10, face: 'up' }, to: { entityIndex: 8, face: 'down' } },
      { requestIndex: 5, from: { entityIndex: 11, face: 'up' }, to: { entityIndex: 8, face: 'down' } },
      { requestIndex: 6, from: { entityIndex: 12, face: 'up' }, to: { entityIndex: 7, face: 'down' } },
      { requestIndex: 7, from: { entityIndex: 13, face: 'up' }, to: { entityIndex: 7, face: 'down' } },
      { requestIndex: 8, from: { entityIndex: 14, face: 'up' }, to: { entityIndex: 8, face: 'down' } },
    ];
    const res = executeOrthogonalRouting(makeManager(entities), requests, { mode: 'commit' });
    expect(res.failedRequestIndexes).toEqual([]);
    expect(routesAvoidObstacles(res.routes, entities, requests)).toBe(true);

    // claudec -> sonnet must take a crisp 2-bend route without hitching around container ports.
    expect(res.routes[0].length).toBe(4);
    // g_workspace -> g_data passes straight through g_bedrock (0 bends) with >= 16px clearance off nova.
    expect(res.routes[2].length).toBe(2);
    const r5x = res.routes[2][0].x;
    const nova = entities[5];
    expect(Math.min(Math.abs(r5x - nova.x), Math.abs(r5x - (nova.x + nova.width)))).toBeGreaterThanOrEqual(
      16,
    );
    // sp -> kb stays cleanly above g_enterprise's bottom border (never diving underneath).
    const gEnterpriseBottom = entities[9].y + entities[9].height;
    for (const pt of res.routes[4]) {
      expect(pt.y).toBeLessThan(gEnterpriseBottom);
    }
  });

  it('orders up-then-left departures past a recessed table without crossing', () => {
    // Ported from PR #39: `users` sits 6px recessed behind `countries`; a route rising through
    // the gutter and peeling left into `users` must take the left track so it does not cross a
    // route rising past `users` into `countries`.
    const entities: LayoutEntity[] = [
      { id: 'countries', x: 0, y: 540, width: 214, height: 154 },
      { id: 'users', x: 7, y: 737, width: 201, height: 230 },
      { id: 'sellers', x: 358, y: 676, width: 230, height: 230 },
      { id: 'carts', x: 777, y: 1106, width: 201, height: 154 },
    ];
    const requests: OrthogonalRoutingRequest[] = [
      {
        requestIndex: 0,
        from: { entityIndex: 2, face: 'left', authoredTrack: 811 },
        to: { entityIndex: 0, face: 'right', authoredTrack: 602 },
      },
      {
        requestIndex: 1,
        from: { entityIndex: 3, face: 'left', authoredTrack: 1203 },
        to: { entityIndex: 1, face: 'right', authoredTrack: 796 },
      },
    ];
    for (const mode of ['fast', 'commit'] as const) {
      const res = executeOrthogonalRouting(makeManager(entities), requests, { mode });
      expect(res.failedRequestIndexes).toEqual([]);
      expect(routesAvoidObstacles(res.routes, entities, requests)).toBe(true);
      expect(countProperCrossings(res.routes[0], res.routes[1])).toBe(0);
      const sellersX = res.routes[0][1].x;
      const cartsX = res.routes[1][res.routes[1].length - 2].x;
      expect(cartsX).toBeGreaterThan(214);
      expect(cartsX).toBeLessThan(sellersX);
    }
  });

  it('routes a sparse contending chain past a recessed table without crossings', () => {
    // Ported from PR #39: acyclic contention chain 2 < 0 < 1 where routes 2 and 1 never overlap.
    const entities: LayoutEntity[] = [
      { id: 'countries', x: 0, y: 540, width: 214, height: 154 },
      { id: 'users', x: 7, y: 737, width: 201, height: 230 },
      { id: 'sellers', x: 358, y: 676, width: 230, height: 230 },
      { id: 'warehouses', x: 763, y: 528, width: 230, height: 192 },
      { id: 'reviews', x: 777, y: 886, width: 201, height: 268 },
    ];
    const requests: OrthogonalRoutingRequest[] = [
      {
        requestIndex: 0,
        from: { entityIndex: 2, face: 'left', authoredTrack: 811 },
        to: { entityIndex: 0, face: 'right', authoredTrack: 602 },
      },
      {
        requestIndex: 1,
        from: { entityIndex: 3, face: 'left', authoredTrack: 656 },
        to: { entityIndex: 0, face: 'right', authoredTrack: 602 },
      },
      {
        requestIndex: 2,
        from: { entityIndex: 4, face: 'left', authoredTrack: 926 },
        to: { entityIndex: 1, face: 'right', authoredTrack: 796 },
      },
    ];
    for (const mode of ['fast', 'commit'] as const) {
      const res = executeOrthogonalRouting(makeManager(entities), requests, { mode });
      expect(res.failedRequestIndexes).toEqual([]);
      expect(routesAvoidObstacles(res.routes, entities, requests)).toBe(true);
      let crossings = 0;
      for (let i = 0; i < res.routes.length; i += 1) {
        for (let j = i + 1; j < res.routes.length; j += 1) {
          crossings += countProperCrossings(res.routes[i], res.routes[j]);
        }
      }
      expect(crossings).toBe(0);
      const sellersX = res.routes[0][1].x;
      const warehousesX = res.routes[1][1].x;
      const reviewsX = res.routes[2][1].x;
      expect(reviewsX).toBeGreaterThan(214);
      expect(reviewsX).toBeLessThan(sellersX);
      expect(sellersX).toBeLessThan(warehousesX);
    }
  });

  it('keeps an interior vertical run cleared off an endpoint entity own wall', () => {
    // Ported from PR #39: `carts.left@300 -> users.right@40` must not hug `users`'s own right
    // wall (x = 100) when turning in the open 200px gutter between `users` and `carts`.
    const entities: LayoutEntity[] = [
      { id: 'users', x: 0, y: 0, width: 100, height: 200 },
      { id: 'carts', x: 300, y: 260, width: 100, height: 80 },
    ];
    const requests: OrthogonalRoutingRequest[] = [
      {
        requestIndex: 0,
        from: { entityIndex: 1, face: 'left', authoredTrack: 300 },
        to: { entityIndex: 0, face: 'right', authoredTrack: 40 },
      },
    ];
    for (const mode of ['fast', 'commit'] as const) {
      const res = executeOrthogonalRouting(makeManager(entities), requests, { mode });
      expect(res.failedRequestIndexes).toEqual([]);
      expect(routesAvoidObstacles(res.routes, entities, requests)).toBe(true);
      const pts = res.routes[0];
      expect(pts.length).toBe(4);
      const turnX = pts[1].x;
      expect(turnX).toBeGreaterThanOrEqual(120);
      expect(turnX).toBeLessThanOrEqual(280);
    }
  });

  it('staggers labels longitudinally on tightly-packed parallel straight wires without adding bends or pushing labels offline', () => {
    const entities: LayoutEntity[] = [
      { id: 'c', x: 10, y: 180, width: 20, height: 20 },
      { id: 'd', x: 270, y: 180, width: 20, height: 20 },
    ];
    const requests: OrthogonalRoutingRequest[] = [
      {
        requestIndex: 0,
        from: { entityIndex: 0, face: 'right' },
        to: { entityIndex: 1, face: 'left' },
        labelSize: { width: 80, height: 10 },
      },
      {
        requestIndex: 1,
        from: { entityIndex: 0, face: 'right' },
        to: { entityIndex: 1, face: 'left' },
        labelSize: { width: 80, height: 10 },
      },
    ];
    const res = executeOrthogonalRouting(makeManager(entities), requests, { mode: 'commit' });
    expect(res.failedRequestIndexes).toEqual([]);
    expect(res.routes[0].length).toBe(2);
    expect(res.routes[1].length).toBe(2);
    expect(res.labels).toHaveLength(2);
    for (const label of res.labels) {
      expect(label.state).toBe('on-line');
      expect(label.collisions).toEqual({ entity: 0, line: 0, label: 0 });
    }
    const [a, b] = res.labels.map((l) => l.rect);
    expect(a.x + a.width < b.x || b.x + b.width < a.x).toBe(true);
  });

  it('prevents head-on collinear overlap between opposing pinned row stubs on side-by-side ported entities', () => {
    const entities: LayoutEntity[] = [
      { id: 'topLeft', x: 100, y: 40, width: 200, height: 140 },
      { id: 'topRight', x: 660, y: 200, width: 200, height: 140 },
      { id: 'botLeft', x: 100, y: 300, width: 200, height: 160 },
      { id: 'botRight', x: 364, y: 300, width: 200, height: 160 },
    ];
    const requests: OrthogonalRoutingRequest[] = [
      {
        requestIndex: 0,
        from: { entityIndex: 3, face: 'left', authoredTrack: 340, portGroup: 0 },
        to: { entityIndex: 0, face: 'right', authoredTrack: 100, portGroup: 1 },
      },
      {
        requestIndex: 1,
        from: { entityIndex: 2, face: 'right', authoredTrack: 340, portGroup: 2 },
        to: { entityIndex: 1, face: 'left', authoredTrack: 260, portGroup: 3 },
      },
    ];
    for (const mode of ['fast', 'commit'] as const) {
      const res = executeOrthogonalRouting(makeManager(entities), requests, { mode });
      expect(res.failedRequestIndexes).toEqual([]);
      expect(routesAvoidObstacles(res.routes, entities, requests)).toBe(true);
      const fromRightTurnX = res.routes[0][1].x; // leaves botRight.left (364) heading left
      const fromLeftTurnX = res.routes[1][1].x; // leaves botLeft.right (300) heading right
      // Stubs at y=340 must stay strictly disjoint: [300..fromLeftTurnX] < [fromRightTurnX..364].
      expect(fromLeftTurnX).toBeLessThan(fromRightTurnX);
    }
  });

  it('collapses skeleton micro-jogs caused by slight width differences across stacked ERD tables', () => {
    const entities: LayoutEntity[] = [
      { id: 'academic_records', x: 200, y: 40, width: 242, height: 270 },
      { id: 'program_history', x: 205, y: 358, width: 232, height: 270 },
      { id: 'prospectus_grades', x: 620, y: 40, width: 256, height: 270 },
      { id: 'documents', x: 620, y: 358, width: 256, height: 270 },
    ];
    const requests: OrthogonalRoutingRequest[] = [
      {
        requestIndex: 0,
        from: { entityIndex: 3, face: 'left', authoredTrack: 520, portGroup: 0 },
        to: { entityIndex: 0, face: 'right', authoredTrack: 101, portGroup: 1 },
      },
    ];
    for (const mode of ['fast', 'commit'] as const) {
      const res = executeOrthogonalRouting(makeManager(entities), requests, { mode });
      expect(res.failedRequestIndexes).toEqual([]);
      expect(routesAvoidObstacles(res.routes, entities, requests)).toBe(true);
      // Clean Z-route (4 points = 2 bends), no 3px staircase micro-jog between stacked tables.
      expect(res.routes[0].length).toBe(4);
    }
  });

  it('keeps a centered straight spine between wide stacked nodes centered despite an off-center child below', () => {
    const entities: LayoutEntity[] = [
      { id: 'top', x: 40, y: 40, width: 400, height: 80 },
      { id: 'middle', x: 40, y: 220, width: 400, height: 80 },
      { id: 'bottomRight', x: 250, y: 400, width: 190, height: 80 },
    ];
    const requests: OrthogonalRoutingRequest[] = [
      {
        requestIndex: 0,
        from: { entityIndex: 1, face: 'up' },
        to: { entityIndex: 0, face: 'down' },
      },
      {
        requestIndex: 1,
        from: { entityIndex: 1, face: 'down' },
        to: { entityIndex: 2, face: 'up' },
      },
    ];
    for (const mode of ['fast', 'commit'] as const) {
      const res = executeOrthogonalRouting(makeManager(entities), requests, { mode });
      expect(res.failedRequestIndexes).toEqual([]);
      expect(res.routes[0]).toHaveLength(2);
      expect(res.routes[1]).toHaveLength(2);
      // top <-> middle stays dead center at x = 240 instead of being pulled toward bottomRight.
      expect(Math.abs(res.routes[0][0].x - 240)).toBeLessThanOrEqual(1);
      // middle <-> bottomRight stays near bottomRight's center (345) rather than collapsing left.
      expect(res.routes[1][0].x).toBeGreaterThanOrEqual(315);
    }
  });

  it('attaches an incremental wire to a leaf face without crossing an adopted incumbent wire', () => {
    const entities: LayoutEntity[] = [
      { id: 'top', x: 40, y: 40, width: 400, height: 80 },
      { id: 'middle', x: 40, y: 220, width: 400, height: 80 },
      { id: 'bottom', x: 40, y: 420, width: 400, height: 80 },
    ];
    const adoptedSpine: readonly [number, number][] = [
      [270, 220],
      [270, 120],
    ];
    const requests: OrthogonalRoutingRequest[] = [
      {
        requestIndex: 0,
        from: { entityIndex: 1, face: 'up' },
        to: { entityIndex: 0, face: 'down' },
        adoptedPoints: adoptedSpine,
      },
      {
        requestIndex: 1,
        from: { entityIndex: 2, face: 'up' },
        to: { entityIndex: 0, face: 'down' },
      },
    ];
    for (const mode of ['fast', 'commit'] as const) {
      const res = executeOrthogonalRouting(makeManager(entities), requests, { mode });
      expect(res.failedRequestIndexes).toEqual([]);
      expect(routesAvoidObstacles(res.routes, entities, requests)).toBe(true);
      expect(countProperCrossings(res.routes[0], res.routes[1])).toBe(0);
    }
  });

  it('centers a bent single-port entry onto a column container instead of chasing a corner overhang sliver', () => {
    const entities: LayoutEntity[] = [
      { id: 'start', x: 294, y: 24, width: 138, height: 72 },
      { id: 'leftGroup', x: 113, y: 174, width: 198, height: 220, isContainer: true },
      { id: 'leftNode', x: 143, y: 236, width: 138, height: 72, containerId: 'leftGroup' },
      { id: 'rightGroup', x: 415, y: 174, width: 198, height: 220, isContainer: true },
    ];
    const requests: OrthogonalRoutingRequest[] = [
      {
        requestIndex: 0,
        from: { entityIndex: 0, face: 'down' },
        to: { entityIndex: 2, face: 'up' },
      },
      {
        requestIndex: 1,
        from: { entityIndex: 0, face: 'down' },
        to: { entityIndex: 3, face: 'up' },
      },
    ];
    for (const mode of ['fast', 'commit'] as const) {
      const res = executeOrthogonalRouting(makeManager(entities), requests, { mode });
      expect(res.failedRequestIndexes).toEqual([]);
      expect(routesAvoidObstacles(res.routes, entities, requests)).toBe(true);
      const leftEndX = res.routes[0][res.routes[0].length - 1].x;
      const rightEndX = res.routes[1][res.routes[1].length - 1].x;
      // Both branches land centered on their respective targets (212 and 514), not on the 17px overhang sliver [415..432].
      expect(Math.abs(leftEndX - 212)).toBeLessThanOrEqual(2);
      expect(Math.abs(rightEndX - 514)).toBeLessThanOrEqual(2);
    }
  });

  it('centers a bent single-port entry onto a wide horizontal container despite a 50px corner overhang', () => {
    const entities: LayoutEntity[] = [
      { id: 'start', x: 200, y: 24, width: 138, height: 72 },
      { id: 'overhang', x: 365, y: 24, width: 100, height: 72 },
      { id: 'wideGroup', x: 415, y: 174, width: 404, height: 164, isContainer: true },
    ];
    const requests: OrthogonalRoutingRequest[] = [
      {
        requestIndex: 0,
        from: { entityIndex: 0, face: 'down' },
        to: { entityIndex: 2, face: 'up' },
      },
    ];
    for (const mode of ['fast', 'commit'] as const) {
      const res = executeOrthogonalRouting(makeManager(entities), requests, { mode });
      expect(res.failedRequestIndexes).toEqual([]);
      expect(routesAvoidObstacles(res.routes, entities, requests)).toBe(true);
      const endX = res.routes[0][res.routes[0].length - 1].x;
      // Lands near wideGroup center (617), not trapped under the 50px overhang [415..465].
      expect(Math.abs(endX - 617)).toBeLessThanOrEqual(16);
    }
  });

  it('prefers symmetric Z-bends over an off-center straight drop on a 2-branch fan to preserve a downstream spine', () => {
    const entities: LayoutEntity[] = [
      { id: 'start', x: 200, y: 24, width: 138, height: 72 },
      { id: 'note', x: 365, y: 24, width: 100, height: 72 },
      { id: 'a', x: 143, y: 236, width: 138, height: 72 },
      { id: 'b', x: 143, y: 367, width: 138, height: 72 },
      { id: 'rightGroup', x: 415, y: 174, width: 404, height: 164, isContainer: true },
    ];
    const requests: OrthogonalRoutingRequest[] = [
      { requestIndex: 0, from: { entityIndex: 0, face: 'down' }, to: { entityIndex: 2, face: 'up' } },
      { requestIndex: 1, from: { entityIndex: 2, face: 'down' }, to: { entityIndex: 3, face: 'up' } },
      { requestIndex: 2, from: { entityIndex: 0, face: 'down' }, to: { entityIndex: 4, face: 'up' } },
    ];
    for (const mode of ['fast', 'commit'] as const) {
      const res = executeOrthogonalRouting(makeManager(entities), requests, { mode });
      expect(res.failedRequestIndexes).toEqual([]);
      expect(routesAvoidObstacles(res.routes, entities, requests)).toBe(true);
      // Both branches from start:down Z-bend symmetrically instead of a crooked straight drop breaking a -> b.
      expect(res.routes[0]).toHaveLength(4);
      expect(res.routes[2]).toHaveLength(4);
      const startToAEndX = res.routes[0][res.routes[0].length - 1].x;
      const aToBStartX = res.routes[1][0].x;
      // Unbroken straight run through a -> b at x = 212.
      expect(Math.abs(startToAEndX - aToBStartX)).toBeLessThanOrEqual(1);
      expect(Math.abs(startToAEndX - 212)).toBeLessThanOrEqual(1);
    }
  });

  it('avoids open-space S-bend kinks and backwards over-the-top wraps across bundles', () => {
    const entities: LayoutEntity[] = [
      { id: 'group', x: 220, y: 240, width: 360, height: 340, isContainer: true },
      { id: 'top0', x: 0, y: 0, width: 136, height: 72 },
      { id: 'top1', x: 168, y: 0, width: 136, height: 72 },
      { id: 'top2', x: 336, y: 0, width: 136, height: 72 },
      { id: 'top3', x: 504, y: 0, width: 136, height: 72 },
      { id: 'b00', x: 244, y: 292, width: 136, height: 72, containerId: 'group' },
      { id: 'b01', x: 412, y: 292, width: 136, height: 72, containerId: 'group' },
      { id: 'b10', x: 244, y: 392, width: 136, height: 72, containerId: 'group' },
      { id: 'b11', x: 412, y: 392, width: 136, height: 72, containerId: 'group' },
      { id: 'b20', x: 244, y: 492, width: 136, height: 72, containerId: 'group' },
    ];
    const requests: OrthogonalRoutingRequest[] = [
      { requestIndex: 0, from: { entityIndex: 1, face: 'down' }, to: { entityIndex: 5, face: 'up' } },
      { requestIndex: 1, from: { entityIndex: 1, face: 'down' }, to: { entityIndex: 6, face: 'up' } },
      { requestIndex: 2, from: { entityIndex: 2, face: 'down' }, to: { entityIndex: 7, face: 'up' } },
      { requestIndex: 3, from: { entityIndex: 2, face: 'down' }, to: { entityIndex: 9, face: 'up' } },
      { requestIndex: 4, from: { entityIndex: 3, face: 'down' }, to: { entityIndex: 7, face: 'up' } },
      { requestIndex: 5, from: { entityIndex: 3, face: 'down' }, to: { entityIndex: 8, face: 'up' } },
      { requestIndex: 6, from: { entityIndex: 4, face: 'down' }, to: { entityIndex: 6, face: 'up' } },
    ];
    for (const mode of ['fast', 'commit'] as const) {
      const res = executeOrthogonalRouting(makeManager(entities), requests, { mode });
      expect(res.failedRequestIndexes).toEqual([]);
      expect(routesAvoidObstacles(res.routes, entities, requests)).toBe(true);
      expect(res.routes[0]).toHaveLength(4);
      expect(res.routes[1]).toHaveLength(4);
      for (const route of res.routes) {
        // Forward-facing down->up routes must not wrap backwards above the top row (y < 0).
        expect(route.every((p) => p.y >= 0)).toBe(true);
        if (route.length >= 6) {
          for (let i = 1; i < route.length - 2; i += 1) {
            const len = Math.abs(route[i + 1].x - route[i].x) + Math.abs(route[i + 1].y - route[i].y);
            expect(len).toBeGreaterThanOrEqual(16);
          }
        }
      }
    }
  });

  it('collapses residual post-QP micro-jogs on multi-port overhang routes', () => {
    const entities: LayoutEntity[] = [
      { id: 'group', x: 90, y: 280, width: 520, height: 360, isContainer: true },
      { id: 'srcLeft', x: 40, y: 0, width: 140, height: 72 },
      { id: 'srcRight', x: 560, y: 0, width: 148, height: 72 },
      { id: 'r1c1', x: 120, y: 324, width: 136, height: 72, containerId: 'group' },
      { id: 'r1c2', x: 284, y: 324, width: 136, height: 72, containerId: 'group' },
      { id: 'r2c1', x: 120, y: 424, width: 136, height: 72, containerId: 'group' },
      { id: 'r2c3', x: 452, y: 424, width: 136, height: 72, containerId: 'group' },
      { id: 'r3c2', x: 284, y: 524, width: 136, height: 72, containerId: 'group' },
      { id: 'r3c3', x: 452, y: 524, width: 136, height: 72, containerId: 'group' },
    ];
    const requests: OrthogonalRoutingRequest[] = [
      { requestIndex: 0, from: { entityIndex: 1, face: 'down' }, to: { entityIndex: 3, face: 'up' } },
      { requestIndex: 1, from: { entityIndex: 1, face: 'down' }, to: { entityIndex: 4, face: 'up' } },
      { requestIndex: 2, from: { entityIndex: 1, face: 'down' }, to: { entityIndex: 5, face: 'up' } },
      { requestIndex: 3, from: { entityIndex: 1, face: 'down' }, to: { entityIndex: 7, face: 'up' } },
      { requestIndex: 4, from: { entityIndex: 2, face: 'down' }, to: { entityIndex: 6, face: 'up' } },
      { requestIndex: 5, from: { entityIndex: 2, face: 'down' }, to: { entityIndex: 7, face: 'up' } },
      { requestIndex: 6, from: { entityIndex: 2, face: 'down' }, to: { entityIndex: 8, face: 'up' } },
    ];
    for (const mode of ['fast', 'commit'] as const) {
      const res = executeOrthogonalRouting(makeManager(entities), requests, { mode });
      expect(res.failedRequestIndexes).toEqual([]);
      expect(routesAvoidObstacles(res.routes, entities, requests)).toBe(true);
      expect(res.routes[3]).toHaveLength(4);
      expect(res.routes[6]).toHaveLength(4);
      for (const route of res.routes) {
        if (route.length >= 6) {
          for (let i = 1; i < route.length - 2; i += 1) {
            const len = Math.abs(route[i + 1].x - route[i].x) + Math.abs(route[i + 1].y - route[i].y);
            expect(len).toBeGreaterThanOrEqual(16);
          }
        }
      }
    }
  });

  it('prevents head-on overlap between opposite-going authored-pin stubs on the same track', () => {
    const entities: LayoutEntity[] = [
      { id: 'leftSrc', x: 0, y: 200, width: 150, height: 90 },
      { id: 'topDst', x: 400, y: 0, width: 140, height: 90 },
      { id: 'rightSrc', x: 700, y: 25, width: 220, height: 50 },
      { id: 'botDst', x: 400, y: 400, width: 140, height: 90 },
    ];
    // Both routes enter opposing vertical faces pinned at x = 470 (topDst:down y=90, botDst:up y=400).
    // Route 0 also has a pinned horizontal leg at y = 268 (> midpoint 245); QP must keep Route 1's
    // horizontal leg below y = 268 rather than pulling it up to the gap midpoint into head-on overlap.
    const requests: OrthogonalRoutingRequest[] = [
      {
        requestIndex: 0,
        from: { entityIndex: 0, face: 'right', authoredTrack: 268 },
        to: { entityIndex: 1, face: 'down', authoredTrack: 470 },
      },
      {
        requestIndex: 1,
        from: { entityIndex: 2, face: 'right', authoredTrack: 58 },
        to: { entityIndex: 3, face: 'up', authoredTrack: 470 },
      },
    ];
    for (const mode of ['fast', 'commit'] as const) {
      const res = executeOrthogonalRouting(makeManager(entities), requests, { mode });
      expect(res.failedRequestIndexes).toEqual([]);
      expect(routesAvoidObstacles(res.routes, entities, requests)).toBe(true);
      const r0 = res.routes[0];
      const r1 = res.routes[1];
      const r0YAt470 = r0[r0.length - 2].y;
      const r1YAt470 = r1[r1.length - 2].y;
      expect(r0YAt470).toBeLessThanOrEqual(r1YAt470 - 4);
    }
  });
});

function countProperCrossings(a: readonly XYPoint[], b: readonly XYPoint[]): number {
  let count = 0;
  for (let i = 0; i + 1 < a.length; i += 1) {
    const a1 = a[i];
    const a2 = a[i + 1];
    const aHoriz = Math.abs(a1.y - a2.y) <= 1e-4;
    for (let j = 0; j + 1 < b.length; j += 1) {
      const b1 = b[j];
      const b2 = b[j + 1];
      const bHoriz = Math.abs(b1.y - b2.y) <= 1e-4;
      if (aHoriz === bHoriz) {
        continue;
      }
      const h1 = aHoriz ? a1 : b1;
      const h2 = aHoriz ? a2 : b2;
      const v1 = aHoriz ? b1 : a1;
      const v2 = aHoriz ? b2 : a2;
      if (
        v1.x > Math.min(h1.x, h2.x) + 1e-4 &&
        v1.x < Math.max(h1.x, h2.x) - 1e-4 &&
        h1.y > Math.min(v1.y, v2.y) + 1e-4 &&
        h1.y < Math.max(v1.y, v2.y) - 1e-4
      ) {
        count += 1;
      }
    }
  }
  return count;
}
