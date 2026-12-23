import { axisOrthMin, axisStart, midpoint } from '../../rangeUtils.js';
import type { Axis, XYPoint } from '../../types.js';
import { isPointEndpoint, portRangeUsableSpan, type RouteEndpoint } from '../contract.js';
import { faceCrossSpan, segmentAxis } from '../geometry.js';
import { ORTHOGONAL_EPSILON, type RoutingScene } from './scene.js';
import type { OrthogonalRoutingRequest, RouteTopology } from './types.js';

export const MIN_RUN_GAP_PX = 8;

export interface RouteRun {
  readonly id: number;
  readonly routeIndex: number;
  /** Index of this run within its route's run list. */
  readonly runIndexInRoute: number;
  readonly axis: Axis;
  /** Initial geometry endpoints from topology search. */
  readonly from: XYPoint;
  readonly to: XYPoint;
  /** Initial cross-axis coordinate (y for x-runs, x for y-runs). */
  readonly initialTrack: number;
  /** Current cross-axis coordinate (updated across alternating QP passes). */
  track: number;
  /** Travel direction (+1 or -1) from `from` to `to`. */
  readonly dir: 1 | -1;
  /** Current travel span endpoints (updated from perpendicular neighbor tracks). */
  travelLow: number;
  travelHigh: number;
  /** Adjacent run IDs in the same route (-1 if terminal). */
  readonly prevRun: number;
  readonly nextRun: number;
  readonly isFromTerminal: boolean;
  readonly isToTerminal: boolean;
  readonly adopted: boolean;
  /** Face visibility interval when this run is a terminal on an entity face. */
  readonly fromInterval?: readonly [number, number];
  readonly toInterval?: readonly [number, number];
  /** Assigned cluster rank among initially coincident runs on the same track. */
  clusterRank: number;
}

export interface VisibilityEdge {
  readonly before: number;
  readonly after: number;
  readonly gap: number;
  readonly priority: number;
}

export interface OrderingPlan {
  readonly runs: readonly RouteRun[];
  readonly routeRunIds: readonly (readonly number[])[];
  readonly forcedCrossings: number;
  /** Maps each run ID to a canonical variable index (merges shared `portGroup` terminals). */
  readonly varOfRun: Int32Array;
  readonly varCount: number;
  readonly runsOfVar: readonly (readonly number[])[];
}

/** Collapse collinear consecutive segments so every run alternates X/Y strictly. */
export function simplifyOrthogonalPoints(points: readonly XYPoint[]): XYPoint[] {
  const out: XYPoint[] = [];
  for (const pt of points) {
    if (!Number.isFinite(pt.x) || !Number.isFinite(pt.y)) {
      continue;
    }
    const prev = out[out.length - 1];
    if (
      prev &&
      Math.abs(prev.x - pt.x) <= ORTHOGONAL_EPSILON &&
      Math.abs(prev.y - pt.y) <= ORTHOGONAL_EPSILON
    ) {
      continue;
    }
    const prev2 = out[out.length - 2];
    if (prev2 && prev) {
      const sameX =
        Math.abs(prev2.x - prev.x) <= ORTHOGONAL_EPSILON &&
        Math.abs(prev.x - pt.x) <= ORTHOGONAL_EPSILON;
      const sameY =
        Math.abs(prev2.y - prev.y) <= ORTHOGONAL_EPSILON &&
        Math.abs(prev.y - pt.y) <= ORTHOGONAL_EPSILON;
      if (sameX || sameY) {
        const d1 = sameX ? prev.y - prev2.y : prev.x - prev2.x;
        const d2 = sameX ? pt.y - prev.y : pt.x - prev.x;
        if (d1 * d2 >= -ORTHOGONAL_EPSILON) {
          out[out.length - 1] = { x: pt.x, y: pt.y };
          continue;
        }
      }
    }
    out.push({ x: pt.x, y: pt.y });
  }
  return out;
}

/**
 * Extract maximal alternating runs from all topologies, merge `portGroup` terminal variables,
 * and establish globally consistent multi-bend chirality ranks for coincident runs.
 */
export function buildOrderingPlan(
  requests: readonly OrthogonalRoutingRequest[],
  topologies: readonly (RouteTopology | undefined)[],
): OrderingPlan {
  const runs: RouteRun[] = [];
  const routeRunIds: number[][] = requests.map(() => []);

  for (let routeIndex = 0; routeIndex < topologies.length; routeIndex += 1) {
    const topo = topologies[routeIndex];
    if (!topo) {
      continue;
    }
    const pts = simplifyOrthogonalPoints(topo.points);
    if (pts.length < 2) {
      continue;
    }
    const localIds: number[] = [];
    for (let i = 0; i + 1 < pts.length; i += 1) {
      const from = pts[i];
      const to = pts[i + 1];
      const axis = segmentAxis(from, to);
      if (!axis) {
        continue;
      }
      const start = axisStart(from, axis);
      const end = axisStart(to, axis);
      if (Math.abs(end - start) <= ORTHOGONAL_EPSILON) {
        continue;
      }
      const track = axisOrthMin(from, axis);
      const id = runs.length;
      const prevRun = localIds.length > 0 ? localIds[localIds.length - 1] : -1;
      const run: RouteRun = {
        id,
        routeIndex,
        runIndexInRoute: localIds.length,
        axis,
        from,
        to,
        initialTrack: track,
        track,
        dir: end > start ? 1 : -1,
        travelLow: Math.min(start, end),
        travelHigh: Math.max(start, end),
        prevRun,
        nextRun: -1,
        isFromTerminal: false,
        isToTerminal: false,
        adopted: topo.adopted === true,
        clusterRank: 0,
      };
      if (prevRun >= 0) {
        (runs[prevRun] as { nextRun: number }).nextRun = id;
      }
      localIds.push(id);
      runs.push(run);
    }

    if (localIds.length > 0) {
      const first = runs[localIds[0]] as {
        isFromTerminal: boolean;
        fromInterval?: readonly [number, number];
      };
      const last = runs[localIds[localIds.length - 1]] as {
        isToTerminal: boolean;
        toInterval?: readonly [number, number];
      };
      first.isFromTerminal = true;
      first.fromInterval = topo.fromInterval;
      last.isToTerminal = true;
      last.toInterval = topo.toInterval;
    }
    routeRunIds[routeIndex] = localIds;
  }

  // Assign variable IDs, merging terminal runs that share an explicit `portGroup` on the same face.
  const varOfRun = new Int32Array(runs.length).fill(-1);
  const runsOfVar: number[][] = [];
  const portGroupVar = new Map<string, number>();

  for (const run of runs) {
    const topo = topologies[run.routeIndex];
    let sharedKey: string | undefined;
    if (
      topo &&
      run.isFromTerminal &&
      !isPointEndpoint(topo.from) &&
      topo.from.portGroup !== undefined
    ) {
      sharedKey = `${run.axis}:${topo.from.entityIndex}:${topo.from.face}:pg:${topo.from.portGroup}`;
    } else if (
      topo &&
      run.isToTerminal &&
      !isPointEndpoint(topo.to) &&
      topo.to.portGroup !== undefined
    ) {
      sharedKey = `${run.axis}:${topo.to.entityIndex}:${topo.to.face}:pg:${topo.to.portGroup}`;
    }
    if (sharedKey !== undefined) {
      const existing = portGroupVar.get(sharedKey);
      if (existing !== undefined) {
        varOfRun[run.id] = existing;
        runsOfVar[existing].push(run.id);
        continue;
      }
      const vid = runsOfVar.length;
      portGroupVar.set(sharedKey, vid);
      varOfRun[run.id] = vid;
      runsOfVar.push([run.id]);
    } else {
      const vid = runsOfVar.length;
      varOfRun[run.id] = vid;
      runsOfVar.push([run.id]);
    }
  }

  // Assign deterministic multi-bend chirality cluster ranks to coincident runs on each axis.
  let forcedCrossings = 0;
  for (const axis of ['x', 'y'] as const) {
    forcedCrossings += assignCoincidentClusterRanks(runs, topologies, varOfRun, axis, true);
  }

  return {
    runs,
    routeRunIds,
    forcedCrossings,
    varOfRun,
    varCount: runsOfVar.length,
    runsOfVar,
  };
}

/**
 * Re-rank coincident runs on `axis` using their current tracks & travel spans whenever alternating
 * QP passes move perpendicular neighbors so two previously-disjoint runs on the same track now
 * overlap (preventing arbitrary `id` tie-breaks from inverting planar chirality!).
 */
export function refreshAxisCoincidentRanks(
  plan: OrderingPlan,
  topologies: readonly (RouteTopology | undefined)[],
  axis: Axis,
): void {
  assignCoincidentClusterRanks(plan.runs, topologies, plan.varOfRun, axis, false);
}

function assignCoincidentClusterRanks(
  runs: readonly RouteRun[],
  topologies: readonly (RouteTopology | undefined)[],
  varOfRun: Int32Array,
  axis: Axis,
  useInitialTrack: boolean,
): number {
  let forcedCrossings = 0;
  const byTrack = new Map<number, RouteRun[]>();
  for (const run of runs) {
    if (run.axis !== axis) {
      continue;
    }
    const key = Math.round((useInitialTrack ? run.initialTrack : run.track) * 100);
    const bucket = byTrack.get(key);
    if (bucket) {
      bucket.push(run);
    } else {
      byTrack.set(key, [run]);
    }
  }

  for (const bucket of byTrack.values()) {
    if (bucket.length <= 1) {
      continue;
    }
    const { ordered, forced } = rankCoincidentBucket(bucket, runs, topologies, varOfRun);
    forcedCrossings += forced;
    for (let rank = 0; rank < ordered.length; rank += 1) {
      ordered[rank].clusterRank = rank;
    }
  }
  return forcedCrossings;
}

/**
 * Multi-bend chirality walk comparing two coincident runs `a` and `b` along their
 * shared parallel/bent trunk in both directions (`+1` and `-1` along `a.axis`).
 * Returns `-1` if `a < b`, `+1` if `a > b`, `0` if identical/unresolvable.
 */
function compareCoincidentRuns(
  a: RouteRun,
  b: RouteRun,
  runs: readonly RouteRun[],
  topologies: readonly (RouteTopology | undefined)[],
): { order: -1 | 0 | 1; forced: boolean } {
  if (a.routeIndex === b.routeIndex) {
    return { order: a.id < b.id ? -1 : 1, forced: false };
  }
  const voteNeg = walkSharedTrunk(a, b, -1, runs);
  const votePos = walkSharedTrunk(a, b, 1, runs);

  if (voteNeg !== 0 && votePos !== 0) {
    if (voteNeg === votePos) {
      return { order: voteNeg, forced: false };
    }
    // Opposite departures mean a forced crossing exists along this shared trunk.
    // Never force a head-on collinear overlap between two opposite-going pinned stubs
    // that share the exact same fixed track (e.g. side-by-side ERD/ClassBox rows)!
    const negPinnedHeadOn = hasPinnedOpposingSplit(a, b, -1, runs, topologies);
    const posPinnedHeadOn = hasPinnedOpposingSplit(a, b, 1, runs, topologies);
    if (negPinnedHeadOn && !posPinnedHeadOn) {
      return { order: voteNeg, forced: true };
    }
    if (posPinnedHeadOn && !negPinnedHeadOn) {
      return { order: votePos, forced: true };
    }
    // Anchor consistently to the canonical lower routeIndex's forward direction so multi-bend
    // shared trunks cross AT MOST ONCE instead of braiding back and forth around corners!
    const loDir = a.routeIndex < b.routeIndex ? a.dir : b.dir;
    return { order: loDir > 0 ? votePos : voteNeg, forced: true };
  }
  if (voteNeg !== 0) {
    return { order: voteNeg, forced: false };
  }
  if (votePos !== 0) {
    return { order: votePos, forced: false };
  }

  // Exact parallel or antiparallel multi-edges (never diverge along their shared trunk):
  // propagate canonical chirality from the first shared run around every corner so parallel
  // and antiparallel multi-edges stay strictly nested with ZERO crossings!
  const tieSign = canonicalPairSignAtRun(a, b, runs);
  return { order: tieSign, forced: false };
}

/** True when a run's cross-axis track is hard-pinned (adopted, point endpoint, or authoredTrack). */
function isRunTrackPinned(run: RouteRun, topo: RouteTopology | undefined): boolean {
  if (run.adopted) {
    return true;
  }
  if (!topo) {
    return false;
  }
  if (
    run.isFromTerminal &&
    (isPointEndpoint(topo.from) || topo.from.authoredTrack !== undefined)
  ) {
    return true;
  }
  if (run.isToTerminal && (isPointEndpoint(topo.to) || topo.to.authoredTrack !== undefined)) {
    return true;
  }
  return false;
}

/**
 * True when `a` and `b` terminate at the exact same travel coordinate in `walkDir` and diverge
 * in opposite directions onto two pinned perpendicular runs — inverting their order would force
 * those two opposite-going pinned stubs to collide head-on along their shared fixed track!
 */
function hasPinnedOpposingSplit(
  a: RouteRun,
  b: RouteRun,
  walkDir: -1 | 1,
  runs: readonly RouteRun[],
  topologies: readonly (RouteTopology | undefined)[],
): boolean {
  const endA = walkDir > 0 ? a.travelHigh : a.travelLow;
  const endB = walkDir > 0 ? b.travelHigh : b.travelLow;
  if (Math.abs(endA - endB) > ORTHOGONAL_EPSILON) {
    return false;
  }
  const nextIdA = a.dir === walkDir ? a.nextRun : a.prevRun;
  const nextIdB = b.dir === walkDir ? b.nextRun : b.prevRun;
  if (nextIdA < 0 || nextIdB < 0) {
    return false;
  }
  const nextA = runs[nextIdA];
  const nextB = runs[nextIdB];
  if (
    !isRunTrackPinned(nextA, topologies[nextA.routeIndex]) ||
    !isRunTrackPinned(nextB, topologies[nextB.routeIndex])
  ) {
    return false;
  }
  const turnA = turnCrossDirection(a, nextA);
  const turnB = turnCrossDirection(b, nextB);
  return turnA !== 0 && turnA === -turnB;
}

/**
 * Walk outward from coincident runs `(startA, startB)` in travel direction `walkDir ∈ {-1, +1}`
 * tracking frame chirality `sign *= -(w * d)` through shared corners until the two routes split.
 */
function walkSharedTrunk(
  startA: RouteRun,
  startB: RouteRun,
  walkDir: -1 | 1,
  runs: readonly RouteRun[],
): -1 | 0 | 1 {
  let curA = startA;
  let curB = startB;
  let w: -1 | 1 = walkDir;
  let sign: -1 | 1 = 1;
  let guard = 0;

  while (guard < 32) {
    guard += 1;
    const endA = w > 0 ? curA.travelHigh : curA.travelLow;
    const endB = w > 0 ? curB.travelHigh : curB.travelLow;
    const nextIdA = curA.dir === w ? curA.nextRun : curA.prevRun;
    const nextIdB = curB.dir === w ? curB.nextRun : curB.prevRun;
    const nextA = nextIdA >= 0 ? runs[nextIdA] : undefined;
    const nextB = nextIdB >= 0 ? runs[nextIdB] : undefined;

    const deltaEnd = (endA - endB) * w;
    if (deltaEnd < -ORTHOGONAL_EPSILON) {
      // A ends/turns strictly before B while B continues straight past A's turn!
      if (!nextA) {
        return 0;
      }
      const turnDirA = turnCrossDirection(curA, nextA);
      if (turnDirA !== 0) {
        // A turns toward `turnDirA` across B's straight line, so A must sit on the `turnDirA` side of B.
        return (turnDirA * sign) as -1 | 1;
      }
      return 0;
    }
    if (deltaEnd > ORTHOGONAL_EPSILON) {
      // B ends/turns strictly before A while A continues straight!
      if (!nextB) {
        return 0;
      }
      const turnDirB = turnCrossDirection(curB, nextB);
      if (turnDirB !== 0) {
        // B must sit on the `turnDirB` side of A => A is on the `-turnDirB` side of B.
        return (-turnDirB * sign) as -1 | 1;
      }
      return 0;
    }

    // Both end at the exact same travel coordinate!
    const turnDirA = nextA ? turnCrossDirection(curA, nextA) : 0;
    const turnDirB = nextB ? turnCrossDirection(curB, nextB) : 0;
    if (turnDirA === 0 && turnDirB === 0) {
      return 0;
    }
    if (turnDirA !== turnDirB) {
      // Turning opposite ways (or one terminates while the other turns).
      const raw = turnDirA > turnDirB ? 1 : -1;
      return (raw * sign) as -1 | 1;
    }

    // Both turn in the EXACT same direction `d = turnDirA`: shared corner!
    if (!nextA || !nextB) {
      return 0;
    }
    const d = turnDirA as -1 | 1;
    // Verified planar corner chirality: sign *= -(w * d)
    sign = (sign * -(w * d)) as -1 | 1;
    w = d;
    curA = nextA;
    curB = nextB;
  }
  return 0;
}

/** Sign (+1 or -1) of `nextRun`'s excursion relative to `curRun`'s cross coordinate. */
function turnCrossDirection(curRun: RouteRun, nextRun: RouteRun): -1 | 0 | 1 {
  const awayEnd =
    nextRun.prevRun === curRun.id
      ? axisStart(nextRun.to, nextRun.axis)
      : axisStart(nextRun.from, nextRun.axis);
  const diff = awayEnd - curRun.initialTrack;
  if (diff > ORTHOGONAL_EPSILON) {
    return 1;
  }
  if (diff < -ORTHOGONAL_EPSILON) {
    return -1;
  }
  return 0;
}

/**
 * Compute skew-symmetric, consistent chirality sign for two parallel or antiparallel
 * multi-edge routes relative to the canonical lower `routeIndex` at the start of their
 * shared trunk. Guarantees zero crossings around any number of shared bends!
 */
function canonicalPairSignAtRun(a: RouteRun, b: RouteRun, runs: readonly RouteRun[]): -1 | 1 {
  const swapped = a.routeIndex > b.routeIndex;
  const lo = swapped ? b : a;
  const hi = swapped ? a : b;
  // Walk backward toward runIndex 0 of `lo` while coincident with `hi` to accumulate corner parity.
  let curLo = lo;
  let curHi = hi;
  let sign: -1 | 1 = 1;
  let guard = 0;
  while (guard < 32 && curLo.prevRun >= 0) {
    guard += 1;
    const prevLo = runs[curLo.prevRun];
    // Find matching adjacent run of `hi` on the same track (either prevRun or nextRun for antiparallel!).
    const candHi1 = curHi.prevRun >= 0 ? runs[curHi.prevRun] : undefined;
    const candHi2 = curHi.nextRun >= 0 ? runs[curHi.nextRun] : undefined;
    const prevHi =
      candHi1 && Math.abs(candHi1.initialTrack - prevLo.initialTrack) <= ORTHOGONAL_EPSILON
        ? candHi1
        : candHi2 && Math.abs(candHi2.initialTrack - prevLo.initialTrack) <= ORTHOGONAL_EPSILON
          ? candHi2
          : undefined;
    if (!prevHi) {
      break;
    }
    const w = -curLo.dir as -1 | 1;
    const d = turnCrossDirection(curLo, prevLo);
    if (d === 0) {
      break;
    }
    sign = (sign * -(w * d)) as -1 | 1;
    curLo = prevLo;
    curHi = prevHi;
  }
  // At lo's start of the shared trunk, lo < hi (-1). Multiply by accumulated corner parity,
  // and negate if (a, b) were swapped so `canonicalPairSignAtRun(a, b) === -canonicalPairSignAtRun(b, a)`!
  const loVsHi = -sign as -1 | 1;
  return (swapped ? -loVsHi : loVsHi) as -1 | 1;
}

function rankCoincidentBucket(
  bucket: readonly RouteRun[],
  runs: readonly RouteRun[],
  topologies: readonly (RouteTopology | undefined)[],
  varOfRun: Int32Array,
): { ordered: RouteRun[]; forced: number } {
  const m = bucket.length;
  const wins = new Int32Array(m);
  let forced = 0;

  for (let i = 0; i < m; i += 1) {
    for (let j = i + 1; j < m; j += 1) {
      if (varOfRun[bucket[i].id] === varOfRun[bucket[j].id]) {
        continue;
      }
      // Only compare pairs that actually overlap in travel (or share a bend endpoint).
      const overlap =
        Math.min(bucket[i].travelHigh, bucket[j].travelHigh) -
        Math.max(bucket[i].travelLow, bucket[j].travelLow);
      if (overlap < -ORTHOGONAL_EPSILON) {
        continue;
      }
      const res = compareCoincidentRuns(bucket[i], bucket[j], runs, topologies);
      if (res.forced) {
        forced += 1;
      }
      if (res.order < 0) {
        wins[j] += 1;
      } else if (res.order > 0) {
        wins[i] += 1;
      }
    }
  }

  // Sort ascending by `wins` (fewer predecessors => smaller track coordinate).
  const indices = Array.from({ length: m }, (_, i) => i);
  indices.sort(
    (i, j) =>
      wins[i] - wins[j] ||
      bucket[i].routeIndex - bucket[j].routeIndex ||
      bucket[i].id - bucket[j].id,
  );
  return { ordered: indices.map((i) => bucket[i]), forced };
}

/**
 * Build the provably acyclic 1D visibility DAG for all runs on `axis` at their CURRENT
 * travel spans `[travelLow, travelHigh]` and current cross order `(track, clusterRank)`.
 * Only immediate visible parallel neighbors (unseparated by a hard obstacle) receive
 * separation edges — keeping the constraint graph sparse and guaranteed cycle-free!
 */
export function buildAxisVisibilityDag(
  scene: RoutingScene,
  plan: OrderingPlan,
  axis: Axis,
  labelGapLookup?: (runA: RouteRun, runB: RouteRun) => number,
): VisibilityEdge[] {
  const axisRuns = plan.runs.filter((r) => r.axis === axis);
  if (axisRuns.length <= 1) {
    return [];
  }

  // Global strict linear order: every emitted edge goes strictly forward => 100% acyclic!
  const sortedByCross = [...axisRuns].sort((a, b) => {
    const diff = a.track - b.track;
    if (Math.abs(diff) > ORTHOGONAL_EPSILON) {
      return diff;
    }
    const initDiff = a.initialTrack - b.initialTrack;
    if (Math.abs(initDiff) > ORTHOGONAL_EPSILON) {
      return initDiff;
    }
    return a.clusterRank - b.clusterRank || a.id - b.id;
  });

  const posInOrder = new Int32Array(plan.runs.length);
  for (let i = 0; i < sortedByCross.length; i += 1) {
    posInOrder[sortedByCross[i].id] = i;
  }

  // Collect sweep-line travel events along `axis`.
  const events: { coord: number; kind: 0 | 1; run: RouteRun }[] = [];
  for (const run of sortedByCross) {
    events.push({ coord: run.travelLow, kind: 1, run });
    events.push({ coord: run.travelHigh, kind: 0, run });
  }
  // End events (kind 0) before start events (kind 1) at the same travel coordinate.
  events.sort((a, b) => a.coord - b.coord || a.kind - b.kind);

  const active: RouteRun[] = [];
  let activeNonAdopted = 0;
  const varCount = plan.varCount;
  const edges = new Map<number, VisibilityEdge>();

  const emitBetweenActive = (): void => {
    if (active.length <= 1 || activeNonAdopted === 0) {
      return;
    }
    active.sort((a, b) => posInOrder[a.id] - posInOrder[b.id]);
    for (let i = 0; i + 1 < active.length; i += 1) {
      const lo = active[i];
      const hi = active[i + 1];
      const varLo = plan.varOfRun[lo.id];
      const varHi = plan.varOfRun[hi.id];
      if (varLo === varHi || (lo.adopted && hi.adopted)) {
        continue;
      }
      // Verify actual positive travel overlap (not just touching at a corner).
      const ovLo = Math.max(lo.travelLow, hi.travelLow);
      const ovHi = Math.min(lo.travelHigh, hi.travelHigh);
      if (ovHi - ovLo <= ORTHOGONAL_EPSILON) {
        continue;
      }
      // Check if a hard obstacle sits strictly between `lo` and `hi` over their shared overlap;
      // if so, they are in separate physical channels and need no direct separation constraint!
      if (hi.track - lo.track > ORTHOGONAL_EPSILON) {
        const midTravel = (ovLo + ovHi) * 0.5;
        const p1 = axis === 'x' ? { x: midTravel, y: lo.track } : { x: lo.track, y: midTravel };
        const p2 = axis === 'x' ? { x: midTravel, y: hi.track } : { x: hi.track, y: midTravel };
        if (!scene.segmentClear(p1, p2)) {
          continue;
        }
      }

      const extraLabelGap = labelGapLookup ? labelGapLookup(lo, hi) : 0;
      const gap = Math.max(MIN_RUN_GAP_PX, extraLabelGap);
      const key = varLo * varCount + varHi;
      const existing = edges.get(key);
      // Same-route U-turn runs or terminal ports get higher priority than incidental neighbors.
      const prio = lo.routeIndex === hi.routeIndex ? 3 : lo.adopted || hi.adopted ? 3 : 2;
      if (!existing || gap > existing.gap || (gap === existing.gap && prio > existing.priority)) {
        edges.set(key, { before: varLo, after: varHi, gap, priority: prio });
      }
    }
  };

  let idx = 0;
  while (idx < events.length) {
    const coord = events[idx].coord;
    while (idx < events.length && Math.abs(events[idx].coord - coord) <= ORTHOGONAL_EPSILON) {
      const ev = events[idx];
      if (ev.kind === 0) {
        const pos = active.indexOf(ev.run);
        if (pos >= 0) {
          active[pos] = active[active.length - 1];
          active.pop();
          if (!ev.run.adopted) {
            activeNonAdopted -= 1;
          }
        }
      } else {
        active.push(ev.run);
        if (!ev.run.adopted) {
          activeNonAdopted += 1;
        }
      }
      idx += 1;
    }
    if (idx < events.length && active.length >= 2 && activeNonAdopted > 0) {
      emitBetweenActive();
    }
  }

  return [...edges.values()];
}

const COLLAPSE_PORT_EDGE_INSET_PX = 8;

/**
 * Collapse short monotone staircase jogs (`sPrev`, `sJog`, `sNext` with `sPrev.dir === sNext.dir`)
 * on a `>= 6`-point polyline whenever obstacle-free, terminal-constraint safe, and non-increasing
 * in container border crossings and group title hits. Shared by skeleton cleanup and post-QP polish.
 */
export function collapseMonotoneMicroJogs(
  scene: RoutingScene,
  initialPoints: readonly XYPoint[],
  from: RouteEndpoint,
  to: RouteEndpoint,
  options: { readonly maxInteriorPx: number; readonly maxTerminalPx?: number },
): XYPoint[] {
  let pts = initialPoints.map((p) => ({ x: p.x, y: p.y }));
  if (pts.length < 6) {
    return pts;
  }
  const maxTerminalPx = options.maxTerminalPx ?? 0;
  let curContCross = scene.countContainerCrossings(pts);
  let curTitleHits = scene.countTitleHits(pts);

  const isPinned = (ep: RouteEndpoint): boolean =>
    isPointEndpoint(ep) ||
    ep.authoredTrack !== undefined ||
    ep.repairPinTrack !== undefined ||
    ep.portGroup !== undefined;

  const terminalTrackOk = (ep: RouteEndpoint, target: number, oldTrack: number): boolean => {
    if (isPointEndpoint(ep)) {
      return Math.abs(target - oldTrack) <= ORTHOGONAL_EPSILON;
    }
    const ent = scene.entities[ep.entityIndex];
    if (ep.portRange) {
      const [uLo, uHi] = portRangeUsableSpan(ep.portRange);
      return target >= uLo - ORTHOGONAL_EPSILON && target <= uHi + ORTHOGONAL_EPSILON;
    }
    const fSpan = faceCrossSpan(ent, ep.face);
    const fLen = fSpan[1] - fSpan[0];
    const inset = Math.min(COLLAPSE_PORT_EDGE_INSET_PX, fLen * 0.25);
    if (
      target < fSpan[0] + inset - ORTHOGONAL_EPSILON ||
      target > fSpan[1] - inset + ORTHOGONAL_EPSILON
    ) {
      return false;
    }
    if (ent.isContainer !== true && fLen < 360) {
      const center = midpoint(fSpan);
      const half = Math.max(1, fLen * 0.5);
      const maxDev = Math.max(0.65, Math.abs(oldTrack - center) / half + 0.08);
      if (Math.abs(target - center) / half > maxDev) {
        return false;
      }
    }
    return true;
  };

  const segInfo = (a: XYPoint, b: XYPoint): { axis: Axis; dir: 1 | -1; len: number } | null => {
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    if (Math.abs(dy) <= ORTHOGONAL_EPSILON && Math.abs(dx) > ORTHOGONAL_EPSILON) {
      return { axis: 'x', dir: dx > 0 ? 1 : -1, len: Math.abs(dx) };
    }
    if (Math.abs(dx) <= ORTHOGONAL_EPSILON && Math.abs(dy) > ORTHOGONAL_EPSILON) {
      return { axis: 'y', dir: dy > 0 ? 1 : -1, len: Math.abs(dy) };
    }
    return null;
  };

  const startK = maxTerminalPx > 0 ? 1 : 2;
  for (let guard = 0; guard < 8 && pts.length >= 6; guard += 1) {
    let progress = false;
    const endK = maxTerminalPx > 0 ? pts.length - 2 : pts.length - 3;
    for (let k = startK; k < endK && !progress; k += 1) {
      const sPrev = segInfo(pts[k - 1], pts[k]);
      const sJog = segInfo(pts[k], pts[k + 1]);
      const sNext = segInfo(pts[k + 1], pts[k + 2]);
      if (
        !sPrev ||
        !sJog ||
        !sNext ||
        sPrev.axis !== sNext.axis ||
        sPrev.dir !== sNext.dir ||
        sJog.axis === sPrev.axis
      ) {
        continue;
      }
      const isPrevTerm = k === 1;
      const isNextTerm = k === pts.length - 3;
      const maxLen = isPrevTerm || isNextTerm ? maxTerminalPx : options.maxInteriorPx;
      if (sJog.len < 0.5 || sJog.len > maxLen) {
        continue;
      }
      const prevPinned = isPrevTerm && isPinned(from);
      const nextPinned = isNextTerm && isPinned(to);
      if (prevPinned && nextPinned) {
        continue;
      }

      const mainAxis = sPrev.axis;
      const trackPrev = mainAxis === 'x' ? pts[k].y : pts[k].x;
      const trackNext = mainAxis === 'x' ? pts[k + 1].y : pts[k + 1].x;
      const targets = prevPinned
        ? [trackPrev]
        : nextPinned
          ? [trackNext]
          : isPrevTerm && !isNextTerm
            ? [trackPrev, trackNext]
            : [trackNext, trackPrev];

      for (const target of targets) {
        if (isPrevTerm && !prevPinned && !terminalTrackOk(from, target, trackPrev)) {
          continue;
        }
        if (isNextTerm && !nextPinned && !terminalTrackOk(to, target, trackNext)) {
          continue;
        }
        if (k >= 2) {
          const bSeg = segInfo(pts[k - 2], pts[k - 1]);
          const bStart = mainAxis === 'x' ? pts[k - 2].y : pts[k - 2].x;
          if (!bSeg || (target - bStart) * bSeg.dir < (k === 2 ? 4 : 2)) {
            continue;
          }
        }
        if (k + 3 < pts.length) {
          const aSeg = segInfo(pts[k + 2], pts[k + 3]);
          const aEnd = mainAxis === 'x' ? pts[k + 3].y : pts[k + 3].x;
          if (!aSeg || (aEnd - target) * aSeg.dir < (k + 3 === pts.length - 1 ? 4 : 2)) {
            continue;
          }
        }
        const cand = pts.map((p) => ({ x: p.x, y: p.y }));
        if (mainAxis === 'x') {
          cand[k - 1].y = target;
          cand[k + 2].y = target;
        } else {
          cand[k - 1].x = target;
          cand[k + 2].x = target;
        }
        cand.splice(k, 2);
        const simp = simplifyOrthogonalPoints(cand);
        if (
          simp.length > pts.length - 2 ||
          !scene.isRouteGeomValid(simp, from, to) ||
          scene.countContainerCrossings(simp) > curContCross ||
          scene.countTitleHits(simp) > curTitleHits
        ) {
          continue;
        }
        pts = simp;
        curContCross = scene.countContainerCrossings(pts);
        curTitleHits = scene.countTitleHits(pts);
        progress = true;
        break;
      }
    }
    if (!progress) {
      break;
    }
  }
  return pts;
}
