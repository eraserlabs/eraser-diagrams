import { axisOrthMin, axisStart, midpoint } from '../../rangeUtils.js';
import type { Axis, PositionProps, XYPoint } from '../../types.js';
import { isPointEndpoint } from '../contract.js';
import {
  faceCrossSpan,
  faceNormalAxis,
  facePlane,
  segmentAxis,
  terminalFacePlane,
} from '../geometry.js';
import { terminalDirectionViolation } from '../measure/terminalDirection.js';
import { realizeTopologies, type RealizationOutput } from './realize.js';
import { ORTHOGONAL_EPSILON, type RoutingScene } from './scene.js';
import type {
  FamilyPlan,
  RoutingGraphWorld,
  OrthogonalLabelPlacement,
  OrthogonalRoutingRequest,
  RepairPenalties,
  RouteTopology,
  TopologySearcher,
} from './types.js';

export interface UnifiedRouteCost {
  readonly hardCaps: number;
  readonly scalar: number;
  readonly routeDefectScore: Float64Array;
  readonly defectRegionsByRoute: ReadonlyMap<number, { rect: PositionProps; cost: number }[]>;
  readonly defectSegmentsByRoute: ReadonlyMap<
    number,
    { from: XYPoint; to: XYPoint; cost: number }[]
  >;
}

export interface RepairRunResult {
  readonly topologies: readonly (RouteTopology | undefined)[];
  readonly realization: RealizationOutput;
  readonly passes: number;
  readonly evaluations: number;
  readonly repairMs: number;
}

interface SegRecord {
  readonly routeIndex: number;
  readonly segIndex: number;
  readonly from: XYPoint;
  readonly to: XYPoint;
  readonly axis: Axis;
  readonly track: number;
  readonly lo: number;
  readonly hi: number;
  containerGap: number;
}

function topologySignature(routeIndex: number, topo: RouteTopology): string {
  let s = `${routeIndex}:`;
  for (let i = 0; i < topo.points.length; i += 1) {
    const p = topo.points[i];
    if (i > 0) {
      s += ';';
    }
    s += `${Math.round(p.x)},${Math.round(p.y)}`;
  }
  return s;
}

function lowerBoundSegTrack(sorted: readonly SegRecord[], target: number): number {
  let lo = 0;
  let hi = sorted.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (sorted[mid].track < target) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  return lo;
}

/**
 * Evaluate exact emitted geometry + label placements on a unified quality objective.
 * Hard caps (obstacle cuts, coincident ink, invalid terminal direction) strictly dominate
 * scalar improvements (crossings, clearance, group titles, symmetry, bends, labels).
 */
export function evaluateUnifiedQuality(
  scene: RoutingScene,
  requests: readonly OrthogonalRoutingRequest[],
  topologies: readonly (RouteTopology | undefined)[],
  routes: readonly (readonly XYPoint[])[],
  labels: readonly OrthogonalLabelPlacement[],
  families: FamilyPlan,
): UnifiedRouteCost {
  const n = requests.length;
  const routeDefectScore = new Float64Array(n);
  const defectRegionsByRoute = new Map<number, { rect: PositionProps; cost: number }[]>();
  const defectSegmentsByRoute = new Map<number, { from: XYPoint; to: XYPoint; cost: number }[]>();

  const addRegion = (r: number, rect: PositionProps, cost: number): void => {
    const list = defectRegionsByRoute.get(r);
    if (list) {
      list.push({ rect, cost });
    } else {
      defectRegionsByRoute.set(r, [{ rect, cost }]);
    }
  };
  const addSegment = (r: number, from: XYPoint, to: XYPoint, cost: number): void => {
    const list = defectSegmentsByRoute.get(r);
    if (list) {
      list.push({ from, to, cost });
    } else {
      defectSegmentsByRoute.set(r, [{ from, to, cost }]);
    }
  };

  let hardCaps = 0;
  let scalar = 0;
  const segs: SegRecord[] = [];
  const displacedRoutes = new Set<number>();
  for (const l of labels) {
    if (l.displaced) {
      displacedRoutes.add(l.routeIndex);
    }
  }

  for (let r = 0; r < n; r += 1) {
    const pts = routes[r];
    const topo = topologies[r];
    if (!pts || pts.length < 2 || !topo) {
      continue;
    }
    const fromEnt = isPointEndpoint(topo.from) ? -1 : topo.from.entityIndex;
    const toEnt = isPointEndpoint(topo.to) ? -1 : topo.to.entityIndex;
    const isDisplaced = displacedRoutes.has(r);

    // 1) Terminal direction check (hard cap).
    for (const side of ['from', 'to'] as const) {
      const ep = side === 'from' ? topo.from : topo.to;
      if (isPointEndpoint(ep)) {
        continue;
      }
      const opp = side === 'from' ? topo.to : topo.from;
      const inward = scene.isInwardContainerConnection(ep, opp);
      if (!inward) {
        const viol = terminalDirectionViolation(pts, ep.face, side);
        if (viol) {
          hardCaps += 10;
          routeDefectScore[r] += 1000;
        }
      }
    }

    // 2) Per-segment length, bends, detour ratio, wall-touching bends, obstacle cuts, clearance, group titles.
    const rawBends = Math.max(0, pts.length - 2);
    const bends = isDisplaced ? Math.max(0, rawBends - 4) : rawBends;
    const bendCost = bends === 0 ? 0 : 75 + (bends - 1) * 70;
    scalar += bendCost;

    // Explicit interior bend wall-touch check (leaf + container faces, matching touching-cap!).
    for (let bi = 1; bi + 1 < pts.length; bi += 1) {
      if (scene.bendTouchesAnyFace(pts[bi])) {
        hardCaps += 10;
        routeDefectScore[r] += 1000;
        addRegion(r, { x: pts[bi].x - 8, y: pts[bi].y - 8, width: 16, height: 16 }, 300);
      }
    }

    let routeLen = 0;
    let routeClearLoss = 0;
    const directDist =
      Math.abs(pts[pts.length - 1].x - pts[0].x) + Math.abs(pts[pts.length - 1].y - pts[0].y);

    for (let i = 0; i + 1 < pts.length; i += 1) {
      const a = pts[i];
      const b = pts[i + 1];
      const axis = segmentAxis(a, b);
      if (!axis) {
        hardCaps += 5;
        routeDefectScore[r] += 500;
        continue;
      }
      const s0 = axisStart(a, axis);
      const s1 = axisStart(b, axis);
      const lo = Math.min(s0, s1);
      const hi = Math.max(s0, s1);
      const len = hi - lo;
      const track = axisOrthMin(a, axis);
      scalar += len;
      routeLen += len;

      const segRec: SegRecord = {
        routeIndex: r,
        segIndex: i,
        from: a,
        to: b,
        axis,
        track,
        lo,
        hi,
        containerGap: Infinity,
      };
      segs.push(segRec);

      const exclA = i === 0 ? fromEnt : -1;
      const exclB = i === pts.length - 2 ? toEnt : -1;
      if (!scene.segmentClear(a, b, exclA, exclB)) {
        hardCaps += 10;
        routeDefectScore[r] += 1200;
        addSegment(r, a, b, 600);
      }

      // Group title overlap penalty (strong: even 1 title crossing drops pathShape band!).
      const titleHit = scene.groupTitleOverlap(a, b);
      if (titleHit.count > 0) {
        const c = titleHit.count * 500 + titleHit.length * 2;
        scalar += c;
        routeDefectScore[r] += c;
        addSegment(r, a, b, c);
      }

      // Tiny interior kink penalty (segments < 16px between two bends hurt pathShape!).
      if (i > 0 && i < pts.length - 2 && len < 16) {
        const c = 160 * ((16 - len) / 16);
        scalar += c;
        routeDefectScore[r] += c;
      }

      // Wall clearance shortfall on interior segments (use solid obstacle gap for `ideal`,
      // matching consolidated-v1 so avoidable container-padding wall hugs are caught accurately!).
      if (i > 0 && i < pts.length - 2 && len > ORTHOGONAL_EPSILON) {
        const clear = scene.clearTrackBounds(axis, lo, hi, track, -1, -1, true);
        if (clear) {
          segRec.containerGap = clear.containerUpper - clear.containerLower;
          const solidGap = clear.upper - clear.lower;
          const ideal = Math.min(24, solidGap * 0.5);
          const distLow = clear.containerLowIsWall ? track - clear.containerLower : Infinity;
          const distHigh = clear.containerHighIsWall ? clear.containerUpper - track : Infinity;
          const minDist = Math.min(distLow, distHigh);
          if (minDist <= 0.5) {
            hardCaps += 4;
            routeDefectScore[r] += 400;
            addSegment(r, a, b, 200);
          } else if (minDist < ideal - 1) {
            const ratio = (ideal - minDist - 1) / Math.max(1, ideal);
            const segLoss = ratio * ratio * Math.min(3.5, len / 24);
            routeClearLoss += segLoss;
            const c = 155 * segLoss;
            scalar += c;
            routeDefectScore[r] += c;
            if (c > 25) {
              addSegment(r, a, b, c);
            }
          }
        }
      }

      // Short terminal stub penalty.
      if ((i === 0 || i === pts.length - 2) && pts.length > 2) {
        const ep = i === 0 ? topo.from : topo.to;
        const opp = i === 0 ? topo.to : topo.from;
        if (!isPointEndpoint(ep)) {
          const inward = scene.isInwardContainerConnection(ep, opp);
          const plane = inward
            ? facePlane(scene.entities[ep.entityIndex], ep.face)
            : terminalFacePlane(scene.entities[ep.entityIndex], ep.face);
          const avail = scene.rayDistance(
            i === 0 ? a : b,
            ep.face,
            ep.entityIndex,
            isPointEndpoint(opp) ? -1 : opp.entityIndex,
          );
          const ideal = Math.min(24, Math.max(4, avail * 0.5));
          const actual = Math.abs((i === 0 ? s1 : s0) - plane);
          if (actual < ideal - 1) {
            const ratio = (ideal - actual - 1) / Math.max(1, ideal);
            routeClearLoss += ratio * ratio;
            const c = 180 * ratio * ratio;
            scalar += c;
            routeDefectScore[r] += c;
          }
        }
      }
    }
    if (routeClearLoss > 0) {
      // Worst-route peak clearance term (matches consolidated-v1's max-worst clearance axis!).
      scalar += 160 * Math.min(2, routeClearLoss);
    }
    // Penalize excessive detours (both ratio and absolute excess) so repair never wraps wildly
    // around an entire container or row just to avoid a couple crossings.
    if (directDist > 16 && !isDisplaced) {
      const ratio = routeLen / directDist;
      if (ratio > 1.25) {
        const dc = (ratio - 1.25) * 260;
        scalar += dc;
        routeDefectScore[r] += dc;
      }
      const absExcess = routeLen - directDist;
      if (absExcess > 220) {
        const ec = (absExcess - 220) * 1.1;
        scalar += ec;
        routeDefectScore[r] += ec;
      }
      // Strongly penalize wrapping a forward-facing route behind its own source or target entity.
      const wrapSlab = scene.forwardWrapSlab(topo.from, topo.to);
      if (
        wrapSlab &&
        pts.some((p) => {
          const v = wrapSlab.axisNum === 0 ? p.x : p.y;
          return v < wrapSlab.minBack - 1 || v > wrapSlab.maxBack + 1;
        })
      ) {
        scalar += 900;
        routeDefectScore[r] += 900;
      }
    }

    // Penalize redundant container border crossings (topologically excess beyond the minimum:
    // exiting/re-entering an enclosing container >= 2 times, crossing an endpoint's own parent
    // container >= 2 times, or entering an unrelated sibling container more than once >= 3 times).
    if (!isDisplaced && scene.containers.length > 0 && pts.length >= 4) {
      const crossCount = new Map<number, number>();
      for (let i = 0; i + 1 < pts.length; i += 1) {
        const a = pts[i];
        const b = pts[i + 1];
        const isH = Math.abs(a.y - b.y) <= ORTHOGONAL_EPSILON;
        const lo = isH ? Math.min(a.x, b.x) : Math.min(a.y, b.y);
        const hi = isH ? Math.max(a.x, b.x) : Math.max(a.y, b.y);
        const tr = isH ? a.y : a.x;
        for (let ci = 0; ci < scene.containers.length; ci += 1) {
          const cid = scene.containers[ci];
          const c = scene.entities[cid];
          const cLo = isH ? c.x : c.y;
          const cHi = isH ? c.x + c.width : c.y + c.height;
          const crossLo = isH ? c.y : c.x;
          const crossHi = isH ? c.y + c.height : c.x + c.width;
          if (tr <= crossLo + ORTHOGONAL_EPSILON || tr >= crossHi - ORTHOGONAL_EPSILON) {
            continue;
          }
          if (lo < cLo - ORTHOGONAL_EPSILON && hi > cLo + ORTHOGONAL_EPSILON) {
            crossCount.set(cid, (crossCount.get(cid) ?? 0) + 1);
          }
          if (lo < cHi - ORTHOGONAL_EPSILON && hi > cHi + ORTHOGONAL_EPSILON) {
            crossCount.set(cid, (crossCount.get(cid) ?? 0) + 1);
          }
        }
      }
      for (const [cid, count] of crossCount) {
        const fromIn = fromEnt >= 0 && (fromEnt === cid || scene.isAncestor(cid, fromEnt));
        const toIn = toEnt >= 0 && (toEnt === cid || scene.isAncestor(cid, toEnt));
        const allowed = !fromIn && !toIn ? 2 : 1;
        if (count > allowed) {
          const rc = (count - allowed) * 240;
          scalar += rc;
          routeDefectScore[r] += rc;
        }
      }
    }

    // Structural salience guardrails in repair: avoid cramped inside-container margin turns,
    // empty-pocket interior U-hooks, and tiny monotone staircase hitches.
    if (!isDisplaced && pts.length >= 4) {
      const fromParent = fromEnt >= 0 ? scene.parentIndex[fromEnt] : -1;
      const toParent = toEnt >= 0 ? scene.parentIndex[toEnt] : -1;
      const routeSegs = segs.slice(segs.length - (pts.length - 1));
      const dirOf = (seg: SegRecord): 1 | -1 =>
        (seg.axis === 'x' ? seg.to.x - seg.from.x : seg.to.y - seg.from.y) >= 0 ? 1 : -1;

      // Cramped inside-container turn on cross-container routes (preserves arch1-fast's clean exterior turns!).
      if (fromParent !== toParent && scene.containers.length > 0) {
        for (let k = 1; k + 1 < routeSegs.length; k += 1) {
          const prev = routeSegs[k - 1];
          const seg = routeSegs[k];
          const next = routeSegs[k + 1];
          if (seg.hi - seg.lo < 12 || prev.axis !== next.axis || dirOf(prev) !== dirOf(next)) {
            continue;
          }
          if (seg.containerGap < 58) {
            const mx = seg.axis === 'x' ? (seg.lo + seg.hi) * 0.5 : seg.track;
            const my = seg.axis === 'x' ? seg.track : (seg.lo + seg.hi) * 0.5;
            if (scene.deepestContainerAtPoint(mx, my) >= 0) {
              const mc = 115;
              scalar += mc;
              routeDefectScore[r] += mc;
              addSegment(r, seg.from, seg.to, mc);
              break;
            }
          }
        }
      }

      // Empty-pocket interior U-hooks (e.g. routing-curated-05 connection-007).
      for (let k = 0; k + 2 < routeSegs.length; k += 1) {
        const s0 = routeSegs[k];
        const bar = routeSegs[k + 1];
        const s2 = routeSegs[k + 2];
        if (s0.axis !== s2.axis || dirOf(s0) !== -dirOf(s2) || bar.axis === s0.axis) {
          continue;
        }
        const len0 = s0.hi - s0.lo;
        const len2 = s2.hi - s2.lo;
        const depth = Math.min(len0, len2);
        if (depth < 18) {
          continue;
        }
        const canDrop0 = k > 0 && len0 <= len2 + 0.5;
        const canDrop2 = k + 2 < routeSegs.length - 1 && len2 <= len0 + 0.5;
        if (!canDrop0 && !canDrop2) {
          continue;
        }
        const d0 = dirOf(s0);
        const mouth = bar.track - d0 * depth;
        const pLo = Math.min(mouth, bar.track);
        const pHi = Math.max(mouth, bar.track);
        const pocket: PositionProps =
          bar.axis === 'y'
            ? {
                x: pLo + 1,
                y: bar.lo + 1,
                width: Math.max(1, pHi - pLo - 2),
                height: Math.max(1, bar.hi - bar.lo - 2),
              }
            : {
                x: bar.lo + 1,
                y: pLo + 1,
                width: Math.max(1, bar.hi - bar.lo - 2),
                height: Math.max(1, pHi - pLo - 2),
              };
        const clearLo = Math.min(mouth, mouth - d0 * 16);
        const clearHi = Math.max(mouth, mouth - d0 * 16);
        const mouthBand: PositionProps =
          bar.axis === 'y'
            ? {
                x: clearLo,
                y: bar.lo + 1,
                width: Math.max(1, clearHi - clearLo),
                height: Math.max(1, bar.hi - bar.lo - 2),
              }
            : {
                x: bar.lo + 1,
                y: clearLo,
                width: Math.max(1, bar.hi - bar.lo - 2),
                height: Math.max(1, clearHi - clearLo),
              };
        if (
          !scene.hasObstacleInRect(pocket, -1, -1) &&
          !scene.hasObstacleInRect(mouthBand, -1, -1)
        ) {
          const uc = 260;
          scalar += uc;
          routeDefectScore[r] += uc;
          addSegment(r, bar.from, bar.to, uc);
          break;
        }
      }

      // Short monotone staircase hitches (5+ segments where a tiny <= 44px step adds 2 avoidable bends).
      for (let k = 0; k + 4 < routeSegs.length; k += 1) {
        const s0 = routeSegs[k];
        const s1 = routeSegs[k + 1];
        const s2 = routeSegs[k + 2];
        const s3 = routeSegs[k + 3];
        const s4 = routeSegs[k + 4];
        if (
          s0.axis === s2.axis &&
          s0.axis === s4.axis &&
          dirOf(s0) === dirOf(s2) &&
          dirOf(s0) === dirOf(s4) &&
          s1.axis === s3.axis &&
          dirOf(s1) === dirOf(s3) &&
          Math.min(s1.hi - s1.lo, s3.hi - s3.lo) <= 44
        ) {
          const hc = 140;
          scalar += hc;
          routeDefectScore[r] += hc;
          addSegment(r, s2.from, s2.to, hc);
          break;
        }
      }
    }
  }

  // 3) Pairwise crossings, coincident merged ink, & parallel congestion via O(S log S) sorted sweeps!
  const hSegs: SegRecord[] = [];
  const vSegs: SegRecord[] = [];
  for (let i = 0; i < segs.length; i += 1) {
    if (segs[i].axis === 'x') {
      hSegs.push(segs[i]);
    } else {
      vSegs.push(segs[i]);
    }
  }
  hSegs.sort((a, b) => a.track - b.track);
  vSegs.sort((a, b) => a.track - b.track);

  const checkParallelBand = (list: readonly SegRecord[]): void => {
    for (let i = 0; i < list.length; i += 1) {
      const a = list[i];
      for (let j = i + 1; j < list.length; j += 1) {
        const b = list[j];
        const dist = b.track - a.track;
        if (dist >= 14) {
          break;
        }
        if (a.routeIndex === b.routeIndex) {
          continue;
        }
        const ov = Math.min(a.hi, b.hi) - Math.max(a.lo, b.lo);
        if (dist <= 0.5) {
          if (ov > 1) {
            hardCaps += 3;
            const c = 300 + ov * 2;
            scalar += c;
            routeDefectScore[a.routeIndex] += c;
            routeDefectScore[b.routeIndex] += c;
            addSegment(a.routeIndex, a.from, a.to, 250);
            addSegment(b.routeIndex, b.from, b.to, 250);
          }
        } else if (ov > 4) {
          const ratio = (14 - dist) / 14;
          const c = 140 * ratio * ratio * Math.min(1.5, ov / 32);
          scalar += c;
          routeDefectScore[a.routeIndex] += c * 0.5;
          routeDefectScore[b.routeIndex] += c * 0.5;
        }
      }
    }
  };
  checkParallelBand(hSegs);
  checkParallelBand(vSegs);

  const pairCrossCounts = new Map<number, number>();
  for (let hi = 0; hi < hSegs.length; hi += 1) {
    const a = hSegs[hi];
    const startV = lowerBoundSegTrack(vSegs, a.lo + ORTHOGONAL_EPSILON);
    const maxVTrack = a.hi - ORTHOGONAL_EPSILON;
    for (let vi = startV; vi < vSegs.length; vi += 1) {
      const b = vSegs[vi];
      if (b.track >= maxVTrack) {
        break;
      }
      if (a.routeIndex === b.routeIndex) {
        continue;
      }
      if (a.track > b.lo + ORTHOGONAL_EPSILON && a.track < b.hi - ORTHOGONAL_EPSILON) {
        const rLo = a.routeIndex < b.routeIndex ? a.routeIndex : b.routeIndex;
        const rHi = a.routeIndex < b.routeIndex ? b.routeIndex : a.routeIndex;
        const pairKey = rLo * 100_000 + rHi;
        const prevHits = pairCrossCounts.get(pairKey) ?? 0;
        pairCrossCounts.set(pairKey, prevHits + 1);
        const c = prevHits === 0 ? 280 : 520;
        scalar += c;
        routeDefectScore[a.routeIndex] += c;
        routeDefectScore[b.routeIndex] += c;
        const crossRect: PositionProps = {
          x: b.track - 12,
          y: a.track - 12,
          width: 24,
          height: 24,
        };
        addRegion(a.routeIndex, crossRect, prevHits === 0 ? 220 : 380);
        addRegion(b.routeIndex, crossRect, prevHits === 0 ? 220 : 380);
      }
    }
  }

  // 4) Family coherence mismatch penalty.
  for (const pair of families.bendPairs) {
    const ptsA = routes[pair.routeA];
    const ptsB = routes[pair.routeB];
    const topoA = topologies[pair.routeA];
    const topoB = topologies[pair.routeB];
    if (!ptsA || !ptsB || ptsA.length < 3 || ptsB.length < 3 || !topoA || !topoB) {
      continue;
    }
    const epA = pair.sideA === 'from' ? topoA.from : topoA.to;
    const epB = pair.sideB === 'from' ? topoB.from : topoB.to;
    if (isPointEndpoint(epA) || isPointEndpoint(epB)) {
      continue;
    }
    const normA = faceNormalAxis(epA.face);
    const normB = faceNormalAxis(epB.face);
    if (normA !== normB) {
      continue;
    }
    const bendA = pair.sideA === 'from' ? ptsA[1] : ptsA[ptsA.length - 2];
    const bendB = pair.sideB === 'from' ? ptsB[1] : ptsB[ptsB.length - 2];
    const delta = Math.abs(normA === 'x' ? bendA.x - bendB.x : bendA.y - bendB.y);
    if (delta > 2) {
      const c = 160 * pair.confidence * Math.min(1, delta / 32);
      scalar += c;
      routeDefectScore[pair.routeA] += c * 0.5;
      routeDefectScore[pair.routeB] += c * 0.5;
    }
  }

  // 5) Face symmetry penalty.
  const portsByFace = new Map<
    string,
    {
      entityIndex: number;
      face: 'up' | 'down' | 'left' | 'right';
      coords: number[];
      routes: number[];
    }
  >();
  for (let r = 0; r < n; r += 1) {
    const pts = routes[r];
    const topo = topologies[r];
    if (!pts || pts.length < 2 || !topo) {
      continue;
    }
    for (const side of ['from', 'to'] as const) {
      const ep = side === 'from' ? topo.from : topo.to;
      if (isPointEndpoint(ep) || ep.authoredTrack !== undefined || ep.portRange !== undefined) {
        continue;
      }
      const pt = side === 'from' ? pts[0] : pts[pts.length - 1];
      const coord = faceNormalAxis(ep.face) === 'x' ? pt.y : pt.x;
      const key = `${ep.entityIndex}:${ep.face}`;
      let bucket = portsByFace.get(key);
      if (!bucket) {
        bucket = { entityIndex: ep.entityIndex, face: ep.face, coords: [], routes: [] };
        portsByFace.set(key, bucket);
      }
      bucket.coords.push(coord);
      bucket.routes.push(r);
    }
  }
  for (const { entityIndex, face, coords, routes: faceRoutes } of portsByFace.values()) {
    const ent = scene.entities[entityIndex];
    const span = faceCrossSpan(ent, face);
    const faceLen = span[1] - span[0];
    const half = Math.max(1, faceLen * 0.5);
    const center = midpoint(span);
    coords.sort((a, b) => a - b);
    const mid = (coords[0] + coords[coords.length - 1]) * 0.5;
    const midDev = Math.max(0, Math.abs(mid - center) / half - 0.15);
    let mirrorErr = 0;
    for (let i = 0; i < Math.floor(coords.length / 2); i += 1) {
      mirrorErr += Math.abs((coords[i] + coords[coords.length - 1 - i]) * 0.5 - center) / half;
    }
    // Weber scaling: spacing/mirror asymmetry on very wide banners (e.g. 1240px) is much less
    // salient than off-center ports on compact 120-200px boxes.
    const wideScale = Math.max(0.12, Math.min(1.0, 200 / Math.max(200, faceLen)));
    const c = 340 * wideScale * (midDev * midDev + mirrorErr * 0.5);
    if (c > 1) {
      scalar += c;
      for (const r of faceRoutes) {
        routeDefectScore[r] += c / faceRoutes.length;
      }
    }
  }

  // Pass-through spine shear penalty on non-container leaf shapes (1 port on opposite faces).
  for (let ei = 0; ei < scene.entities.length; ei += 1) {
    const ent = scene.entities[ei];
    if (ent.isContainer === true) {
      continue;
    }
    for (const [fA, fB] of [
      ['up', 'down'],
      ['left', 'right'],
    ] as const) {
      const a = portsByFace.get(`${ei}:${fA}`);
      const b = portsByFace.get(`${ei}:${fB}`);
      if (!a || !b || a.coords.length !== 1 || b.coords.length !== 1) {
        continue;
      }
      const span = faceCrossSpan(ent, fA);
      const half = Math.max(12, (span[1] - span[0]) * 0.5);
      const shear = Math.abs(a.coords[0] - b.coords[0]);
      if (shear > 4) {
        const ratio = shear / half;
        const sc = 220 * ratio * ratio;
        scalar += sc;
        routeDefectScore[a.routes[0]] += sc * 0.5;
        routeDefectScore[b.routes[0]] += sc * 0.5;
      }
    }
  }

  // 6) Label defects (first-class in commit repair, balanced so labels never trade away crossings or wall hugs!).
  for (const lab of labels) {
    let c = 0;
    if (lab.state === 'forced-offline') {
      c += 180;
    } else if (lab.state === 'offline') {
      c += 85;
    }
    c += lab.collisions.entity * 150 + lab.collisions.label * 110 + lab.collisions.line * 65;
    if (c > 0) {
      scalar += c;
      routeDefectScore[lab.routeIndex] += c;
      addRegion(lab.routeIndex, lab.rect, c);
    }
  }

  return {
    hardCaps,
    scalar,
    routeDefectScore,
    defectRegionsByRoute,
    defectSegmentsByRoute,
  };
}

function isStrictlyBetter(cand: UnifiedRouteCost, base: UnifiedRouteCost): boolean {
  if (cand.hardCaps !== base.hardCaps) {
    return cand.hardCaps < base.hardCaps;
  }
  return cand.scalar < base.scalar - 1;
}

/**
 * Cooperative unified commit repair: uses the active `TopologySearcher.rerouteSubset`
 * to propose alternative paths for top defect-attributed routes (crossings, merged ink,
 * tight clearance, group titles, and colliding/offline labels), realizing each candidate
 * with the shared QP + label co-optimizer and keeping strict improvements.
 */
export function runUnifiedRepair<W extends RoutingGraphWorld>(
  frontend: TopologySearcher<W>,
  world: W,
  scene: RoutingScene,
  requests: readonly OrthogonalRoutingRequest[],
  families: FamilyPlan,
  initialTopologies: readonly (RouteTopology | undefined)[],
  initialRealization: RealizationOutput,
  options: {
    readonly timeBudgetMs: number;
    readonly allowFaceFlexibility: boolean;
  },
): RepairRunResult {
  const startedAt = performance.now();
  const deadline = startedAt + Math.max(0, options.timeBudgetMs);

  let topologies = [...initialTopologies];
  let realization = initialRealization;
  let currentCost = evaluateUnifiedQuality(
    scene,
    requests,
    topologies,
    realization.routes,
    realization.labels,
    families,
  );

  let passes = 0;
  let evaluations = 0;
  const maxPasses = 10;
  const maxCandidatesPerPass = 8;
  const hasLabels = requests.some((r) => r.labelSize !== undefined);

  // Pre-seed attemptedSignatures with every incumbent route's signature so no-op reroutes
  // immediately skip redundant full-scene QP realization & evaluation!
  const attemptedSignatures = new Set<string>();
  for (let r = 0; r < topologies.length; r += 1) {
    const t = topologies[r];
    if (t) {
      attemptedSignatures.add(topologySignature(r, t));
    }
  }

  while (passes < maxPasses && performance.now() < deadline) {
    // Track which routes currently have a label defect so label-defect repairs run full breathing directly.
    const labelDefectRoutes = new Uint8Array(requests.length);
    for (let i = 0; i < realization.labels.length; i += 1) {
      const lab = realization.labels[i];
      if (
        lab.state !== 'on-line' ||
        lab.collisions.entity > 0 ||
        lab.collisions.label > 0 ||
        lab.collisions.line > 0
      ) {
        labelDefectRoutes[lab.routeIndex] = 1;
      }
    }
    const hadStepBreathing = realization.baseRoutes !== undefined;

    // Rank non-adopted routes with non-trivial defect cost.
    const candidates: number[] = [];
    for (let r = 0; r < requests.length; r += 1) {
      if (requests[r].adoptedPoints || !topologies[r]) {
        continue;
      }
      if (currentCost.routeDefectScore[r] >= 35) {
        candidates.push(r);
      }
    }
    if (candidates.length === 0) {
      break;
    }
    candidates.sort(
      (a, b) => currentCost.routeDefectScore[b] - currentCost.routeDefectScore[a] || a - b,
    );

    let acceptedInPass = false;
    const shortlist = candidates.slice(0, maxCandidatesPerPass);

    for (const routeIndex of shortlist) {
      if (performance.now() >= deadline) {
        break;
      }
      const penalties: RepairPenalties = {
        regionPenalties: currentCost.defectRegionsByRoute.get(routeIndex) ?? [],
        avoidedSegments: currentCost.defectSegmentsByRoute.get(routeIndex),
        allowAltFaces: options.allowFaceFlexibility,
      };
      const rerouted = frontend.rerouteSubset(
        world,
        scene,
        requests,
        families,
        topologies,
        [routeIndex],
        penalties,
      );
      const nextTopo = rerouted.topologies[routeIndex];
      if (!nextTopo) {
        continue;
      }
      const sig = topologySignature(routeIndex, nextTopo);
      if (attemptedSignatures.has(sig)) {
        continue;
      }
      attemptedSignatures.add(sig);

      const candTopos = [...topologies];
      candTopos[routeIndex] = nextTopo;
      evaluations += 1;

      // Two-stage candidate realization on labeled scenes: screen non-label candidates quickly
      // without Pass-2 QP label breathing, and only run full Pass-2 breathing when competitive!
      const useFastScreen = hasLabels && labelDefectRoutes[routeIndex] === 0 && !hadStepBreathing;
      let candReal = realizeTopologies(scene, requests, candTopos, families, {
        labelBreathing: !useFastScreen,
        skipStepBreathing: useFastScreen,
      });
      let candCost = evaluateUnifiedQuality(
        scene,
        requests,
        candTopos,
        candReal.routes,
        candReal.labels,
        families,
      );

      if (useFastScreen) {
        const clearlyWorse =
          candCost.hardCaps > currentCost.hardCaps ||
          (candCost.hardCaps === currentCost.hardCaps &&
            candCost.scalar > currentCost.scalar + 140);
        if (clearlyWorse || performance.now() >= deadline) {
          continue;
        }
        candReal = realizeTopologies(scene, requests, candTopos, families, {
          labelBreathing: true,
        });
        candCost = evaluateUnifiedQuality(
          scene,
          requests,
          candTopos,
          candReal.routes,
          candReal.labels,
          families,
        );
      }

      if (isStrictlyBetter(candCost, currentCost)) {
        topologies = candTopos;
        realization = candReal;
        currentCost = candCost;
        acceptedInPass = true;
        passes += 1;
        break;
      }
    }

    if (!acceptedInPass) {
      break;
    }
  }

  return {
    topologies,
    realization,
    passes,
    evaluations,
    repairMs: performance.now() - startedAt,
  };
}
