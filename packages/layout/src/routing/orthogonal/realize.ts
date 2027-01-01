import { axisStart, clamp, midpoint } from '../../rangeUtils.js';
import type { Axis, AxisSpan, Direction, XYPoint } from '../../types.js';
import { isPointEndpoint, portRangeInset, portRangeUsableSpan } from '../contract.js';
import {
  axisPoint,
  faceCrossSpan,
  faceNormalAxis,
  facePlane,
  outwardSign,
  terminalFacePlane,
} from '../geometry.js';
import { crossingHits } from '../measure/crossings.js';
import {
  applyParallelLabelStepBreathing,
  assignProvisionalLabels,
  placeFinalLabels,
  type ProvisionalLabelFootprint,
} from './labels.js';
import {
  buildAxisVisibilityDag,
  buildOrderingPlan,
  collapseMonotoneMicroJogs,
  MIN_RUN_GAP_PX,
  refreshAxisCoincidentRanks,
  simplifyOrthogonalPoints,
  type OrderingPlan,
  type RouteRun,
} from './ordering.js';
import {
  solveCoupledQp,
  type QpAlignmentSpring,
  type QpEqualGapSpring,
  type QpMirrorSpring,
  type QpSeparation,
  type QpVariable,
} from './qp.js';
import { ORTHOGONAL_EPSILON, type RoutingScene } from './scene.js';
import type {
  FamilyPlan,
  OrthogonalLabelPlacement,
  OrthogonalRoutingRequest,
  RouteTopology,
} from './types.js';

const IDEAL_WALL_CLEARANCE_PX = 24;
const IDEAL_STUB_CLEARANCE_PX = 24;
const MIN_WALL_INSET_PX = 4;
const PORT_EDGE_INSET_PX = 8;
const IDEAL_PORT_GAP_PX = 16;
const MIN_LEG_LENGTH_PX = 2;
const LARGE_CONTAINER_FACE_PX = 200;
const MAX_INTERIOR_JOG_COLLAPSE_PX = 20;
const MAX_TERMINAL_JOG_COLLAPSE_PX = 16;

export interface RealizationOutput {
  readonly routes: readonly (readonly XYPoint[])[];
  readonly baseRoutes?: readonly (readonly XYPoint[])[];
  readonly labels: readonly OrthogonalLabelPlacement[];
  readonly timings: {
    readonly orderingMs: number;
    readonly qpPass1Ms: number;
    readonly labelsMidMs: number;
    readonly qpPass2Ms: number;
    readonly labelsFinalMs: number;
  };
  readonly diagnostics: {
    readonly forcedCrossings: number;
    readonly qpComponents: number;
    readonly qpCapacityReductions: number;
  };
}

interface BoundsCacheEntry {
  readonly sig: Float64Array;
  readonly bounds: AxisRunBounds;
}

function buildVarBoundsSig(
  runs: readonly RouteRun[],
  memberRunIds: readonly number[],
): Float64Array {
  const sig = new Float64Array(memberRunIds.length * 7);
  for (let i = 0; i < memberRunIds.length; i += 1) {
    const r = runs[memberRunIds[i]];
    const base = i * 7;
    sig[base] = r.track;
    sig[base + 1] = r.travelLow;
    sig[base + 2] = r.travelHigh;
    if (r.prevRun >= 0) {
      const nb = runs[r.prevRun];
      sig[base + 3] = nb.track;
      sig[base + 4] = nb.prevRun >= 0 ? runs[nb.prevRun].track : axisStart(nb.from, nb.axis);
    } else {
      sig[base + 3] = NaN;
      sig[base + 4] = NaN;
    }
    if (r.nextRun >= 0) {
      const nb = runs[r.nextRun];
      sig[base + 5] = nb.track;
      sig[base + 6] = nb.nextRun >= 0 ? runs[nb.nextRun].track : axisStart(nb.to, nb.axis);
    } else {
      sig[base + 5] = NaN;
      sig[base + 6] = NaN;
    }
  }
  return sig;
}

function sigMatches(a: Float64Array, b: Float64Array): boolean {
  if (a.length !== b.length) {
    return false;
  }
  for (let i = 0; i < a.length; i += 1) {
    const va = a[i];
    const vb = b[i];
    if (va !== vb && !(Number.isNaN(va) && Number.isNaN(vb))) {
      return false;
    }
  }
  return true;
}

/**
 * Realize coarse obstacle-free topologies into exact, whole-pixel, symmetric polylines
 * via alternating 1D sparse convex QP passes (Y-runs then X-runs), with movable ports,
 * family bend-alignment springs, container-scoped centering, and optional mid-QP label breathing.
 */
export function realizeTopologies(
  scene: RoutingScene,
  requests: readonly OrthogonalRoutingRequest[],
  topologies: readonly (RouteTopology | undefined)[],
  families: FamilyPlan,
  options: { readonly labelBreathing: boolean; readonly skipStepBreathing?: boolean },
): RealizationOutput {
  const tOrder = performance.now();
  let activeTopologies: readonly (RouteTopology | undefined)[] = topologies;
  let plan = buildOrderingPlan(requests, activeTopologies);
  resolveOpposingPinnedStubOrder(scene, activeTopologies, plan);
  const orderingMs = performance.now() - tOrder;

  let qpComponents = 0;
  let qpCapacityReductions = 0;
  // Cache exact physical bounds per variable across alternating passes when a run & its
  // perpendicular neighbors haven't moved (skips ~50% of clearTrackBounds + rayDistance R-tree queries!).
  let boundsCache: (BoundsCacheEntry | undefined)[] = new Array(plan.varCount);

  const runAlternatingPass = (
    targetTopologies: readonly (RouteTopology | undefined)[],
    targetPlan: OrderingPlan,
    targetCache: (BoundsCacheEntry | undefined)[],
    labelFootprints?: ReadonlyMap<number, ProvisionalLabelFootprint>,
    quantize = true,
  ): void => {
    for (const axis of ['x', 'y'] as const) {
      const stats = solveAxisPass(
        scene,
        requests,
        targetTopologies,
        families,
        targetPlan,
        axis,
        labelFootprints,
        quantize,
        targetCache,
      );
      qpComponents += stats.components;
      qpCapacityReductions += stats.capacityReductions;
      syncTravelSpans(targetPlan);
    }
  };

  // Pass 1: Geometry + movable ports + clearance + face mirror + family bend alignment.
  const tQp1 = performance.now();
  runAlternatingPass(activeTopologies, plan, boundsCache, undefined, false);
  // One quick second geometric sweep stabilizes coupled X/Y bends (e.g. Z-routes & stubs).
  runAlternatingPass(activeTopologies, plan, boundsCache, undefined, true);

  // Post-Pass-1 monotone micro-jog collapse: when QP pulls two same-direction runs within a few
  // pixels across open space (stopped only by the leg-monotonicity guard), collapse the redundant
  // jog and re-solve Pass 1 cleanly if globally crossing-, overlap-, and clearance-safe.
  const collapsed = collapseRealizedMicroJogs(scene, activeTopologies, plan);
  if (collapsed.collapsedRoutes.length > 0) {
    const nextPlan = buildOrderingPlan(requests, collapsed.topologies);
    resolveOpposingPinnedStubOrder(scene, collapsed.topologies, nextPlan);
    const nextCache: (BoundsCacheEntry | undefined)[] = new Array(nextPlan.varCount);
    runAlternatingPass(collapsed.topologies, nextPlan, nextCache, undefined, false);
    runAlternatingPass(collapsed.topologies, nextPlan, nextCache, undefined, true);
    if (
      isCollapsedRealizationSafe(
        scene,
        activeTopologies,
        plan,
        collapsed.topologies,
        nextPlan,
        collapsed.collapsedRoutes,
      )
    ) {
      activeTopologies = collapsed.topologies;
      plan = nextPlan;
      boundsCache = nextCache;
    }
  }
  const qpPass1Ms = performance.now() - tQp1;

  // Mid-pass: Provisional staggered label assignment + safe Pass 2 label-breathing QP.
  let labelsMidMs = 0;
  let qpPass2Ms = 0;
  const hasLabels = requests.some((r) => r.labelSize !== undefined);
  if (options.labelBreathing && hasLabels) {
    const tMid = performance.now();
    const footprints = assignProvisionalLabels(scene, requests, plan.runs, plan.routeRunIds);
    labelsMidMs = performance.now() - tMid;

    if (footprints.size > 0) {
      const tQp2 = performance.now();
      const pass1Tracks = new Float64Array(plan.runs.length);
      for (let i = 0; i < plan.runs.length; i += 1) {
        pass1Tracks[i] = plan.runs[i].track;
      }
      const pass1Coincident = countCoincidentRunPairs(plan.runs);
      runAlternatingPass(activeTopologies, plan, boundsCache, footprints, true);
      // Safety guard: never let Pass 2 label breathing introduce new coincident ink!
      if (countCoincidentRunPairs(plan.runs) > pass1Coincident) {
        for (let i = 0; i < plan.runs.length; i += 1) {
          plan.runs[i].track = pass1Tracks[i];
        }
        syncTravelSpans(plan);
      }
      qpPass2Ms = performance.now() - tQp2;
    }
  }

  // Emit final polylines, re-anchoring terminals to exact unsnapped source faces & outlines.
  const routes: (readonly XYPoint[])[] = requests.map((_, routeIndex) => {
    const topo = activeTopologies[routeIndex];
    const runIds = plan.routeRunIds[routeIndex];
    if (!topo || runIds.length === 0) {
      return [];
    }
    if (topo.adopted) {
      return topo.points;
    }
    return emitRoutePolyline(scene, topo, plan.runs, runIds);
  });

  // Final exact label placement over realized polylines + symmetric U-step breathing
  // for tightly-packed parallel labeled bundles whose labels collide with sibling wires.
  const tLabFinal = performance.now();
  const initialLabels = placeFinalLabels(scene, requests, routes, families);
  const breathed = options.skipStepBreathing
    ? { routes, labels: initialLabels, displacedCount: 0 }
    : applyParallelLabelStepBreathing(scene, requests, routes, initialLabels);
  const labelsFinalMs = performance.now() - tLabFinal;

  return {
    routes: breathed.routes,
    baseRoutes: breathed.displacedCount > 0 ? routes : undefined,
    labels: breathed.labels,
    timings: { orderingMs, qpPass1Ms, labelsMidMs, qpPass2Ms, labelsFinalMs },
    diagnostics: {
      forcedCrossings: plan.forcedCrossings,
      qpComponents,
      qpCapacityReductions,
    },
  };
}

/** Count pairs of distinct-route runs that currently share the exact same track with overlapping travel. */
function countCoincidentRunPairs(runs: readonly RouteRun[]): number {
  const byAxis: [RouteRun[], RouteRun[]] = [[], []];
  for (let i = 0; i < runs.length; i += 1) {
    const r = runs[i];
    if (r.travelHigh - r.travelLow <= 1) {
      continue;
    }
    byAxis[r.axis === 'x' ? 0 : 1].push(r);
  }
  let count = 0;
  for (let ai = 0; ai < 2; ai += 1) {
    const list = byAxis[ai];
    if (list.length < 2) {
      continue;
    }
    list.sort((a, b) => a.track - b.track);
    for (let i = 0; i < list.length; i += 1) {
      const a = list[i];
      const maxTrack = a.track + 0.5;
      for (let j = i + 1; j < list.length; j += 1) {
        const b = list[j];
        if (b.track > maxTrack) {
          break;
        }
        if (a.routeIndex === b.routeIndex) {
          continue;
        }
        if (Math.min(a.travelHigh, b.travelHigh) - Math.max(a.travelLow, b.travelLow) > 1) {
          count += 1;
        }
      }
    }
  }
  return count;
}

/** Update every run's `[travelLow, travelHigh]` from its perpendicular neighbors' updated tracks. */
function syncTravelSpans(plan: OrderingPlan): void {
  for (const run of plan.runs) {
    const start = run.prevRun >= 0 ? plan.runs[run.prevRun].track : axisStart(run.from, run.axis);
    const end = run.nextRun >= 0 ? plan.runs[run.nextRun].track : axisStart(run.to, run.axis);
    run.travelLow = Math.min(start, end);
    run.travelHigh = Math.max(start, end);
  }
}

interface PinnedStub {
  readonly run: RouteRun;
  readonly turnRun: RouteRun;
  readonly anchor: number;
  readonly anchorEnt: number;
  readonly outDir: 1 | -1;
}

function collectPinnedStubs(
  topologies: readonly (RouteTopology | undefined)[],
  plan: OrderingPlan,
  stubAxis: Axis,
): PinnedStub[] {
  const stubs: PinnedStub[] = [];
  for (const run of plan.runs) {
    if (run.axis !== stubAxis || (run.isFromTerminal && run.isToTerminal)) {
      continue;
    }
    const topo = topologies[run.routeIndex];
    if (!topo) {
      continue;
    }
    const isEpPinned = (ep: RouteTopology['from']) =>
      run.adopted ||
      isPointEndpoint(ep) ||
      ep.authoredTrack !== undefined ||
      ep.repairPinTrack !== undefined;
    let anchor: number;
    let anchorEnt: number;
    let turnRunId: number;
    let outDir: 1 | -1;
    if (run.isFromTerminal && isEpPinned(topo.from) && run.nextRun >= 0) {
      anchor = axisStart(run.from, stubAxis);
      anchorEnt = isPointEndpoint(topo.from) ? -1 : topo.from.entityIndex;
      turnRunId = run.nextRun;
      outDir = run.dir;
    } else if (run.isToTerminal && isEpPinned(topo.to) && run.prevRun >= 0) {
      anchor = axisStart(run.to, stubAxis);
      anchorEnt = isPointEndpoint(topo.to) ? -1 : topo.to.entityIndex;
      turnRunId = run.prevRun;
      outDir = -run.dir as 1 | -1;
    } else {
      continue;
    }
    stubs.push({ run, turnRun: plan.runs[turnRunId], anchor, anchorEnt, outDir });
  }
  return stubs;
}

/**
 * Prevent head-on collinear overlap between two opposite-going pinned terminal stubs on the exact
 * same fixed track (e.g. side-by-side ERD/ClassBox rows leaving facing walls at the same Y):
 * if their perpendicular turn runs started inverted (`vRight < vLeft`) on different skeleton rails
 * in the same clear gap, swap their initial tracks so the visibility DAG orders `vLeft < vRight`.
 */
function resolveOpposingPinnedStubOrder(
  scene: RoutingScene,
  topologies: readonly (RouteTopology | undefined)[],
  plan: OrderingPlan,
): void {
  let changed = false;
  for (const axis of ['x', 'y'] as const) {
    const stubs = collectPinnedStubs(topologies, plan, axis).filter(
      ({ run, turnRun }) =>
        !run.adopted && !turnRun.adopted && !turnRun.isFromTerminal && !turnRun.isToTerminal,
    );
    for (let i = 0; i < stubs.length; i += 1) {
      for (let j = i + 1; j < stubs.length; j += 1) {
        const a = stubs[i];
        const b = stubs[j];
        if (
          a.run.routeIndex === b.run.routeIndex ||
          a.outDir === b.outDir ||
          plan.varOfRun[a.run.id] === plan.varOfRun[b.run.id] ||
          Math.abs(a.run.track - b.run.track) > ORTHOGONAL_EPSILON
        ) {
          continue;
        }
        const lo = a.outDir > 0 ? a : b;
        const hi = a.outDir > 0 ? b : a;
        if (lo.anchor >= hi.anchor - ORTHOGONAL_EPSILON) {
          continue;
        }
        if (lo.turnRun.track <= hi.turnRun.track + ORTHOGONAL_EPSILON) {
          continue;
        }
        const tLo = hi.turnRun.track;
        const tHi = lo.turnRun.track;
        if (tLo <= lo.anchor + MIN_LEG_LENGTH_PX || tHi >= hi.anchor - MIN_LEG_LENGTH_PX) {
          continue;
        }
        const pLoA = axisPoint(axis, tLo, lo.turnRun.travelLow);
        const pLoB = axisPoint(axis, tLo, lo.turnRun.travelHigh);
        const pHiA = axisPoint(axis, tHi, hi.turnRun.travelLow);
        const pHiB = axisPoint(axis, tHi, hi.turnRun.travelHigh);
        if (scene.segmentClear(pLoA, pLoB) && scene.segmentClear(pHiA, pHiB)) {
          lo.turnRun.track = tLo;
          hi.turnRun.track = tHi;
          changed = true;
        }
      }
    }
  }
  if (changed) {
    syncTravelSpans(plan);
  }
}

/**
 * Emit high-priority QP separation edges between the perpendicular turn runs of two opposite-going
 * pinned terminal stubs that share the same fixed track and face each other across open space.
 * Without this, two turn runs whose travel spans only touch at the shared stub track have zero
 * visibility overlap and QP can slide one past the other into head-on collinear ink.
 */
function addOpposingPinnedStubSeparations(
  scene: RoutingScene,
  topologies: readonly (RouteTopology | undefined)[],
  plan: OrderingPlan,
  axis: Axis,
  localOfVar: ReadonlyMap<number, number>,
  variables: readonly QpVariable[],
  separations: QpSeparation[],
): void {
  const stubAxis: Axis = axis === 'x' ? 'y' : 'x';
  const stubs = collectPinnedStubs(topologies, plan, stubAxis);
  for (let i = 0; i < stubs.length; i += 1) {
    for (let j = i + 1; j < stubs.length; j += 1) {
      const a = stubs[i];
      const b = stubs[j];
      if (
        a.run.routeIndex === b.run.routeIndex ||
        a.outDir === b.outDir ||
        (a.run.adopted && b.run.adopted) ||
        Math.abs(a.run.track - b.run.track) > 0.5
      ) {
        continue;
      }
      const lo = a.outDir > 0 ? a : b;
      const hi = a.outDir > 0 ? b : a;
      if (lo.anchor >= hi.anchor - ORTHOGONAL_EPSILON) {
        continue;
      }
      const bLocal = localOfVar.get(plan.varOfRun[lo.turnRun.id]);
      const aLocal = localOfVar.get(plan.varOfRun[hi.turnRun.id]);
      if (bLocal === undefined || aLocal === undefined || bLocal === aLocal) {
        continue;
      }
      const vLo = variables[bLocal];
      const vHi = variables[aLocal];
      if ((vLo.pinned && vHi.pinned) || vLo.lower > vHi.upper + ORTHOGONAL_EPSILON) {
        continue;
      }
      const stubTrack = (lo.run.track + hi.run.track) * 0.5;
      if (
        !scene.segmentClear(
          axisPoint(stubAxis, lo.anchor, stubTrack),
          axisPoint(stubAxis, hi.anchor, stubTrack),
          lo.anchorEnt,
          hi.anchorEnt,
        )
      ) {
        continue;
      }
      separations.push({ before: bLocal, after: aLocal, gap: MIN_RUN_GAP_PX, priority: 3 });
    }
  }
}

interface AxisRunBounds {
  readonly lower: number;
  readonly upper: number;
  readonly gapLower: number;
  readonly gapUpper: number;
  readonly lowIsWall: boolean;
  readonly highIsWall: boolean;
  readonly pinned: boolean;
}

function solveAxisPass(
  scene: RoutingScene,
  requests: readonly OrthogonalRoutingRequest[],
  topologies: readonly (RouteTopology | undefined)[],
  families: FamilyPlan,
  plan: OrderingPlan,
  axis: Axis,
  labelFootprints: ReadonlyMap<number, ProvisionalLabelFootprint> | undefined,
  quantize: boolean,
  boundsCache: (BoundsCacheEntry | undefined)[],
): { components: number; capacityReductions: number } {
  // Collect all canonical variables whose runs travel along `axis`.
  const varIds: number[] = [];
  const localOfVar = new Map<number, number>();
  for (let vid = 0; vid < plan.varCount; vid += 1) {
    const r0 = plan.runs[plan.runsOfVar[vid][0]];
    if (r0.axis === axis) {
      localOfVar.set(vid, varIds.length);
      varIds.push(vid);
    }
  }
  if (varIds.length === 0) {
    return { components: 0, capacityReductions: 0 };
  }

  // Index provisional label footprints by runId for O(1) lookup.
  const footprintByRun = new Map<number, ProvisionalLabelFootprint>();
  if (labelFootprints) {
    for (const fp of labelFootprints.values()) {
      if (fp.axis === axis) {
        footprintByRun.set(fp.runId, fp);
      }
    }
  }

  const boundsByLocal: AxisRunBounds[] = new Array(varIds.length);
  const variables: QpVariable[] = new Array(varIds.length);

  for (let local = 0; local < varIds.length; local += 1) {
    const vid = varIds[local];
    const memberRunIds = plan.runsOfVar[vid];
    const rep = plan.runs[memberRunIds[0]];
    let b: AxisRunBounds;
    if (rep.adopted) {
      b = {
        lower: rep.track,
        upper: rep.track,
        gapLower: rep.track,
        gapUpper: rep.track,
        lowIsWall: false,
        highIsWall: false,
        pinned: true,
      };
    } else {
      const sig = buildVarBoundsSig(plan.runs, memberRunIds);
      const cached = boundsCache[vid];
      if (cached && sigMatches(cached.sig, sig)) {
        b = cached.bounds;
      } else {
        b = computeVariableBounds(scene, topologies, plan.runs, memberRunIds, axis);
        boundsCache[vid] = { sig, bounds: b };
      }
    }
    boundsByLocal[local] = b;

    const desires: { target: number; weight: number }[] = [];

    if (b.pinned) {
      desires.push({ target: b.lower, weight: 100 });
    } else {
      // Gentle regularization toward current track to maintain stability & break wide-room ties
      // (kept ultra-light in bounded channels so gapMid centering lands on the exact pixel midpoint!).
      const regWeight =
        !rep.isFromTerminal && !rep.isToTerminal && b.lowIsWall && b.highIsWall ? 0.005 : 0.08;
      desires.push({ target: clamp(rep.track, b.lower, b.upper), weight: regWeight });

      // Interior run clearance & open-space centering (uses container-clipped gap!).
      if (!rep.isFromTerminal && !rep.isToTerminal) {
        const gapW = b.gapUpper - b.gapLower;
        const gapMid = (b.gapLower + b.gapUpper) * 0.5;
        // Detect U-bend bar (`prev.dir === -next.dir`): in wide empty margins (> 72px), keep the
        // U-bar tightly cleared (~26px) off the inside obstacle rather than ballooning out to `gapMid`!
        const prevR = rep.prevRun >= 0 ? plan.runs[rep.prevRun] : undefined;
        const nextR = rep.nextRun >= 0 ? plan.runs[rep.nextRun] : undefined;
        const isWideUBend =
          gapW > 72 && prevR !== undefined && nextR !== undefined && prevR.dir === -nextR.dir;
        if (isWideUBend && prevR) {
          // If `prevR.dir > 0` entered from low side toward high side, inside wall is `gapLower`.
          const insideTarget =
            prevR.dir > 0
              ? Math.min(gapMid, b.gapLower + IDEAL_WALL_CLEARANCE_PX + 2)
              : Math.max(gapMid, b.gapUpper - IDEAL_WALL_CLEARANCE_PX - 2);
          desires.push({ target: clamp(insideTarget, b.lower, b.upper), weight: 2.2 });
        } else if (b.lowIsWall && b.highIsWall) {
          // Bounded physical channel: strongly center in narrow/medium channels so turns sit
          // symmetrically in open space (e.g. y=125 in a [75..175] gap).
          const w = gapW <= 64 ? 4.0 : gapW <= 140 ? 2.4 : 0.7;
          desires.push({ target: clamp(gapMid, b.lower, b.upper), weight: w });
        } else if (b.lowIsWall) {
          const ideal = Math.min(b.upper, b.gapLower + IDEAL_WALL_CLEARANCE_PX);
          if (rep.track < ideal + 12) {
            desires.push({ target: clamp(ideal, b.lower, b.upper), weight: 2.5 });
          }
        } else if (b.highIsWall) {
          const ideal = Math.max(b.lower, b.gapUpper - IDEAL_WALL_CLEARANCE_PX);
          if (rep.track > ideal - 12) {
            desires.push({ target: clamp(ideal, b.lower, b.upper), weight: 2.5 });
          }
        }

        // Terminal stub clearance desire: if an adjacent perpendicular run is a terminal,
        // pull this bend out to at least `min(24, available/2)` from the entity face!
        for (const runId of memberRunIds) {
          const r = plan.runs[runId];
          const topo = topologies[r.routeIndex];
          if (!topo) {
            continue;
          }
          addStubClearanceDesire(scene, topo, plan.runs, r, b, desires);
        }
      } else {
        // Terminal run passing past unrelated side obstacles (e.g. a long vertical run into a wide
        // spanning banner passing between 2nd-tier boxes, or a straight wide-container-to-wide-container
        // link passing beside an intermediate leaf box): keep it safely cleared off side walls
        // and centered in narrow/medium bounded obstacle channels!
        const topo = topologies[rep.routeIndex];
        let wideEndCount = 0;
        let totalEndCount = 0;
        if (topo) {
          for (const ep of [
            rep.isFromTerminal ? topo.from : undefined,
            rep.isToTerminal ? topo.to : undefined,
          ]) {
            if (ep) {
              totalEndCount += 1;
              if (!isPointEndpoint(ep) && faceNormalAxis(ep.face) === axis) {
                const sp = ep.portRange ?? faceCrossSpan(scene.entities[ep.entityIndex], ep.face);
                if (sp[1] - sp[0] >= 360) {
                  wideEndCount += 1;
                }
              }
            }
          }
        }
        const isStraightRun = rep.isFromTerminal && rep.isToTerminal;
        const allowWideWallClearance = isStraightRun
          ? totalEndCount === 2 && wideEndCount === 2
          : wideEndCount > 0;
        if (allowWideWallClearance) {
          const gapW = b.gapUpper - b.gapLower;
          const gapMid = (b.gapLower + b.gapUpper) * 0.5;
          if (b.lowIsWall && b.highIsWall && gapW <= 160) {
            desires.push({ target: clamp(gapMid, b.lower, b.upper), weight: 3.0 });
          } else {
            if (b.lowIsWall) {
              const ideal = Math.min(b.upper, b.gapLower + IDEAL_WALL_CLEARANCE_PX + 4);
              if (!isStraightRun || rep.track < ideal + 12) {
                desires.push({ target: clamp(ideal, b.lower, b.upper), weight: 2.6 });
              }
            }
            if (b.highIsWall) {
              const ideal = Math.max(b.lower, b.gapUpper - IDEAL_WALL_CLEARANCE_PX - 4);
              if (!isStraightRun || rep.track > ideal - 12) {
                desires.push({ target: clamp(ideal, b.lower, b.upper), weight: 2.6 });
              }
            }
          }
        }
      }

      // Label-breathing wall clearance desire (Pass 2): only for interior runs with spare room
      // so label breathing NEVER drags face ports off-center or crushes wall clearance!
      if (!rep.isFromTerminal && !rep.isToTerminal) {
        const gapW = b.gapUpper - b.gapLower;
        const safeWallPad = Math.min(20, gapW * 0.45);
        for (const runId of memberRunIds) {
          const fp = footprintByRun.get(runId);
          if (!fp) {
            continue;
          }
          const pad = Math.min(fp.crossHalfExtent, gapW * 0.45);
          const lowNeed = b.gapLower + Math.max(safeWallPad, pad);
          const highNeed = b.gapUpper - Math.max(safeWallPad, pad);
          if (lowNeed <= highNeed) {
            if (rep.track < lowNeed) {
              desires.push({ target: clamp(lowNeed, b.lower, b.upper), weight: 1.4 });
            } else if (rep.track > highNeed) {
              desires.push({ target: clamp(highNeed, b.lower, b.upper), weight: 1.4 });
            }
          }
        }
      }
    }

    variables[local] = {
      lower: b.lower,
      upper: b.upper,
      desires,
      pinned: b.pinned,
    };
  }

  // Build provably acyclic 1D visibility DAG for parallel runs on `axis`.
  // Only expand label gaps between interior runs whose channels have spare room so Pass 2
  // never destroys face symmetry or pushes neighbors against walls!
  const labelGapLookup =
    footprintByRun.size > 0
      ? (a: RouteRun, b: RouteRun): number => {
          if (a.isFromTerminal || a.isToTerminal || b.isFromTerminal || b.isToTerminal) {
            return 0;
          }
          const fpA = footprintByRun.get(a.id);
          const fpB = footprintByRun.get(b.id);
          if (!fpA && !fpB) {
            return 0;
          }
          const locA = localOfVar.get(plan.varOfRun[a.id]);
          const locB = localOfVar.get(plan.varOfRun[b.id]);
          if (locA === undefined || locB === undefined) {
            return 0;
          }
          const roomA = boundsByLocal[locA].upper - boundsByLocal[locA].lower;
          const roomB = boundsByLocal[locB].upper - boundsByLocal[locB].lower;
          if (Math.min(roomA, roomB) < 36) {
            return 0;
          }
          if (fpA && fpB) {
            const ov =
              Math.min(fpA.travelSpan[1], fpB.travelSpan[1]) -
              Math.max(fpA.travelSpan[0], fpB.travelSpan[0]);
            if (ov > ORTHOGONAL_EPSILON) {
              return Math.min(28, fpA.crossHalfExtent + fpB.crossHalfExtent);
            }
          }
          if (fpA) {
            const ov =
              Math.min(fpA.travelSpan[1], b.travelHigh) - Math.max(fpA.travelSpan[0], b.travelLow);
            if (ov > ORTHOGONAL_EPSILON) {
              return Math.min(18, fpA.crossHalfExtent + 2);
            }
          }
          if (fpB) {
            const ov =
              Math.min(fpB.travelSpan[1], a.travelHigh) - Math.max(fpB.travelSpan[0], a.travelLow);
            if (ov > ORTHOGONAL_EPSILON) {
              return Math.min(18, fpB.crossHalfExtent + 2);
            }
          }
          return 0;
        }
      : undefined;

  refreshAxisCoincidentRanks(plan, topologies, axis);
  const visEdges = buildAxisVisibilityDag(scene, plan, axis, labelGapLookup);
  const separations: QpSeparation[] = [];
  for (const e of visEdges) {
    const bLocal = localOfVar.get(e.before);
    const aLocal = localOfVar.get(e.after);
    if (bLocal !== undefined && aLocal !== undefined && bLocal !== aLocal) {
      separations.push({ before: bLocal, after: aLocal, gap: e.gap, priority: e.priority });
    }
  }
  addOpposingPinnedStubSeparations(
    scene,
    topologies,
    plan,
    axis,
    localOfVar,
    variables,
    separations,
  );

  const alignments: QpAlignmentSpring[] = [];
  const mirrors: QpMirrorSpring[] = [];
  const equalGaps: QpEqualGapSpring[] = [];

  // 1) Face symmetry & port spacing springs (all faces whose normal is `axis`).
  addFaceSymmetrySprings(
    scene,
    topologies,
    plan,
    axis,
    localOfVar,
    variables,
    separations,
    alignments,
    mirrors,
    equalGaps,
  );

  // 2) Family bend-alignment springs (Phase 0 families: fans, face-pairs, aligned-peers).
  addFamilyAlignmentSprings(
    topologies,
    families,
    plan,
    axis,
    localOfVar,
    boundsByLocal,
    alignments,
  );

  // 3) Shared-space bundle mirroring (center non-terminal parallel packs symmetrically in their gap).
  addSharedSpaceMirrorSprings(plan, axis, localOfVar, boundsByLocal, mirrors, equalGaps);

  const sol = solveCoupledQp({
    variables,
    separations,
    alignments,
    mirrors,
    equalGaps,
    quantize,
    roughPass: !quantize,
  });

  // Apply solved tracks back to every member run (only if obstacle-safe).
  for (let local = 0; local < varIds.length; local += 1) {
    const vid = varIds[local];
    const nextTrack = sol.values[local];
    for (const runId of plan.runsOfVar[vid]) {
      plan.runs[runId].track = nextTrack;
    }
  }

  return { components: sol.components, capacityReductions: sol.capacityReductions };
}

/**
 * Compute strictly safe, obstacle-free `[lower, upper]` bounds for a variable along `axis`,
 * combining real obstacle sweep bounds, container centering walls, face visibility intervals,
 * authored pins, endpoint ray-cast bounds (so extending perpendicular legs never cut obstacles),
 * and leg-monotonicity guards (so perpendicular legs never collapse or invert).
 */
function computeVariableBounds(
  scene: RoutingScene,
  topologies: readonly (RouteTopology | undefined)[],
  runs: readonly RouteRun[],
  memberRunIds: readonly number[],
  axis: Axis,
): AxisRunBounds {
  const rep = runs[memberRunIds[0]];
  if (rep.adopted) {
    return {
      lower: rep.track,
      upper: rep.track,
      gapLower: rep.track,
      gapUpper: rep.track,
      lowIsWall: false,
      highIsWall: false,
      pinned: true,
    };
  }

  let lower = axis === 'x' ? scene.bounds.y : scene.bounds.x;
  let upper = lower + (axis === 'x' ? scene.bounds.height : scene.bounds.width);
  let gapLower = lower;
  let gapUpper = upper;
  let lowIsWall = false;
  let highIsWall = false;
  let pinned = false;

  for (const runId of memberRunIds) {
    const r = runs[runId];
    const topo = topologies[r.routeIndex];
    if (!topo) {
      continue;
    }
    const fromEnt = isPointEndpoint(topo.from) ? -1 : topo.from.entityIndex;
    const toEnt = isPointEndpoint(topo.to) ? -1 : topo.to.entityIndex;

    // 1) Authored pins & point endpoints.
    const checkTerminalPin = (ep: RouteTopology['from']): number | undefined => {
      if (isPointEndpoint(ep)) {
        return axis === 'x' ? ep.y : ep.x;
      }
      return ep.authoredTrack ?? ep.repairPinTrack;
    };
    const applyFaceInterval = (
      fSpan: readonly [number, number],
      iv?: readonly [number, number],
    ): void => {
      const fLen = fSpan[1] - fSpan[0];
      const inset = Math.min(PORT_EDGE_INSET_PX, fLen * 0.25);
      let fLo = fSpan[0] + inset;
      let fHi = fSpan[1] - inset;
      if (iv) {
        const iLen = iv[1] - iv[0];
        const iInset = Math.min(4, iLen * 0.2);
        const ivLo = iv[0] + iInset;
        const ivHi = iv[1] - iInset;
        fLo = Math.max(fLo, ivLo);
        fHi = Math.min(fHi, ivHi);
        if (fLo > fHi) {
          const edgeRelax = Math.min(1, fLen * 0.1);
          fLo = Math.max(fSpan[0] + edgeRelax, ivLo);
          fHi = Math.min(fSpan[1] - edgeRelax, ivHi);
        }
      }
      if (fLo <= fHi) {
        lower = Math.max(lower, fLo);
        upper = Math.min(upper, fHi);
      } else {
        const mid = iv ? (iv[0] + iv[1]) * 0.5 : (fSpan[0] + fSpan[1]) * 0.5;
        lower = Math.max(lower, mid);
        upper = Math.min(upper, mid);
      }
    };
    const applyPortRange = (range: AxisSpan, iv?: readonly [number, number]): void => {
      const [uLo, uHi] = portRangeUsableSpan(range);
      let fLo = uLo;
      let fHi = uHi;
      if (iv) {
        const iLen = iv[1] - iv[0];
        const iInset = Math.min(2, iLen * 0.1);
        const ivLo = Math.max(uLo, iv[0] + iInset);
        const ivHi = Math.min(uHi, iv[1] - iInset);
        if (ivLo <= ivHi) {
          fLo = ivLo;
          fHi = ivHi;
        }
      }
      if (fLo <= fHi) {
        lower = Math.max(lower, fLo);
        upper = Math.min(upper, fHi);
      } else {
        const mid = (range[0] + range[1]) * 0.5;
        lower = Math.max(lower, mid);
        upper = Math.min(upper, mid);
      }
    };
    if (r.isFromTerminal) {
      const pin = checkTerminalPin(topo.from);
      if (pin !== undefined) {
        lower = Math.max(lower, pin);
        upper = Math.min(upper, pin);
        pinned = true;
      } else if (!isPointEndpoint(topo.from)) {
        if (topo.from.portRange) {
          applyPortRange(topo.from.portRange, r.fromInterval);
        } else {
          applyFaceInterval(
            faceCrossSpan(scene.entities[topo.from.entityIndex], topo.from.face),
            r.fromInterval,
          );
        }
      }
    }
    if (r.isToTerminal) {
      const pin = checkTerminalPin(topo.to);
      if (pin !== undefined) {
        lower = Math.max(lower, pin);
        upper = Math.min(upper, pin);
        pinned = true;
      } else if (!isPointEndpoint(topo.to)) {
        if (topo.to.portRange) {
          applyPortRange(topo.to.portRange, r.toInterval);
        } else {
          applyFaceInterval(
            faceCrossSpan(scene.entities[topo.to.entityIndex], topo.to.face),
            r.toInterval,
          );
        }
      }
    }

    // 2) Real physical obstacle sweep along exact current travel span (plus +/-2px corner slack).
    const exclA = r.isFromTerminal ? fromEnt : -1;
    const exclB = r.isToTerminal ? toEnt : -1;
    const clear = scene.clearTrackBounds(
      axis,
      r.travelLow,
      r.travelHigh,
      r.track,
      exclA,
      exclB,
      true,
    );
    if (clear) {
      const avail = clear.upper - clear.lower;
      let minWallInset = MIN_WALL_INSET_PX;
      if (
        r.isFromTerminal &&
        r.isToTerminal &&
        avail >= 64 &&
        !isPointEndpoint(topo.from) &&
        !isPointEndpoint(topo.to)
      ) {
        const fSp = faceCrossSpan(scene.entities[topo.from.entityIndex], topo.from.face);
        const tSp = faceCrossSpan(scene.entities[topo.to.entityIndex], topo.to.face);
        if (fSp[1] - fSp[0] >= 360 && tSp[1] - tSp[0] >= 360) {
          minWallInset = Math.min(20, avail * 0.2);
        }
      }
      const wallPad = avail >= minWallInset * 2 + 2 ? minWallInset : Math.max(1, avail * 0.25);
      const safeLo = clear.lowIsWall ? Math.min(r.track, clear.lower + wallPad) : clear.lower;
      const safeHi = clear.highIsWall ? Math.max(r.track, clear.upper - wallPad) : clear.upper;
      lower = Math.max(lower, safeLo);
      upper = Math.min(upper, safeHi);

      // Keep interior runs strictly OFF container borders so bends never trigger touching-cap!
      if (!r.isFromTerminal && !r.isToTerminal) {
        const cAvail = clear.containerUpper - clear.containerLower;
        if (cAvail >= 3) {
          const cPad =
            cAvail >= MIN_WALL_INSET_PX * 2 + 2 ? MIN_WALL_INSET_PX : Math.max(1, cAvail * 0.25);
          const cLo = clear.containerLowIsWall ? clear.containerLower + cPad : clear.containerLower;
          const cHi = clear.containerHighIsWall
            ? clear.containerUpper - cPad
            : clear.containerUpper;
          if (cLo <= cHi) {
            lower = Math.max(lower, cLo);
            upper = Math.min(upper, cHi);
          }
        } else if (
          clear.containerLowIsWall &&
          Math.abs(r.track - clear.containerLower) <= 1 &&
          clear.upper - clear.containerLower >= 6
        ) {
          lower = Math.max(
            lower,
            clear.containerLower + Math.min(4, (clear.upper - clear.containerLower) * 0.4),
          );
        } else if (
          clear.containerHighIsWall &&
          Math.abs(r.track - clear.containerUpper) <= 1 &&
          clear.containerUpper - clear.lower >= 6
        ) {
          upper = Math.min(
            upper,
            clear.containerUpper - Math.min(4, (clear.containerUpper - clear.lower) * 0.4),
          );
        }
      }

      // Prevent QP from ever sliding a clean interior run into a container group title!
      if (!r.isFromTerminal && !r.isToTerminal && scene.groupTitles.length > 0) {
        for (const title of scene.groupTitles) {
          const t0 = axis === 'x' ? title.x : title.y;
          const t1 = t0 + (axis === 'x' ? title.width : title.height);
          if (Math.min(t1, r.travelHigh) - Math.max(t0, r.travelLow) <= ORTHOGONAL_EPSILON) {
            continue;
          }
          const c0 = axis === 'x' ? title.y : title.x;
          const c1 = c0 + (axis === 'x' ? title.height : title.width);
          if (r.track >= c1 - ORTHOGONAL_EPSILON) {
            const safeTitleLo = c1 + 2;
            if (safeTitleLo <= upper) {
              lower = Math.max(lower, Math.min(r.track, safeTitleLo));
            }
          } else if (r.track <= c0 + ORTHOGONAL_EPSILON) {
            const safeTitleHi = c0 - 2;
            if (safeTitleHi >= lower) {
              upper = Math.min(upper, Math.max(r.track, safeTitleHi));
            }
          }
        }
      }

      if (clear.containerLower > gapLower) {
        gapLower = clear.containerLower;
      }
      if (clear.containerUpper < gapUpper) {
        gapUpper = clear.containerUpper;
      }
      if (clear.containerLowIsWall) {
        lowIsWall = true;
      }
      if (clear.containerHighIsWall) {
        highIsWall = true;
      }
    } else {
      // Currently grazing or inside degenerate overlap — keep pinned at current track safely.
      const anchor = pinned ? r.track : Math.round(r.track);
      lower = Math.max(lower, anchor);
      upper = Math.min(upper, anchor);
      pinned = true;
    }

    // 3) Endpoint ray-cast & leg monotonicity bounds for adjacent perpendicular runs!
    const crossNegDir: Direction = axis === 'x' ? 'up' : 'left';
    const crossPosDir: Direction = axis === 'x' ? 'down' : 'right';
    for (let ni = 0; ni < 2; ni += 1) {
      const neighborId = ni === 0 ? r.prevRun : r.nextRun;
      if (neighborId < 0) {
        continue;
      }
      const nb = runs[neighborId];
      const junctionCoord = nb.track;
      const junctionPt = axisPoint(axis, junctionCoord, r.track);
      const nbExclA = nb.isFromTerminal ? fromEnt : -1;
      const nbExclB = nb.isToTerminal ? toEnt : -1;
      const distNeg = scene.rayDistance(junctionPt, crossNegDir, nbExclA, nbExclB);
      const distPos = scene.rayDistance(junctionPt, crossPosDir, nbExclA, nbExclB);
      const rayPadNeg =
        distNeg > MIN_WALL_INSET_PX + 1 ? MIN_WALL_INSET_PX : Math.min(1, distNeg * 0.25);
      const rayPadPos =
        distPos > MIN_WALL_INSET_PX + 1 ? MIN_WALL_INSET_PX : Math.min(1, distPos * 0.25);
      lower = Math.max(lower, r.track - Math.max(0, distNeg - rayPadNeg));
      upper = Math.min(upper, r.track + Math.max(0, distPos - rayPadPos));

      // Keep the perpendicular neighbor leg strictly positive in length (never collapse/reverse!).
      const isPrev = neighborId === r.prevRun;
      const otherEnd = isPrev
        ? nb.prevRun >= 0
          ? runs[nb.prevRun].track
          : axisStart(nb.from, nb.axis)
        : nb.nextRun >= 0
          ? runs[nb.nextRun].track
          : axisStart(nb.to, nb.axis);
      const nbSign = isPrev ? nb.dir : -nb.dir;
      // (r.track - otherEnd) * nbSign must stay >= minLeg
      const currentLeg = (r.track - otherEnd) * nbSign;
      const minLeg = Math.min(MIN_LEG_LENGTH_PX, Math.max(0.5, currentLeg * 0.5));
      if (nbSign > 0) {
        lower = Math.max(lower, otherEnd + minLeg);
      } else {
        upper = Math.min(upper, otherEnd - minLeg);
      }
    }
  }

  const snapToInteger = (value: number): number => {
    const rounded = Math.round(value);
    const gLo = Math.ceil(gapLower - ORTHOGONAL_EPSILON);
    const gHi = Math.floor(gapUpper + ORTHOGONAL_EPSILON);
    if (gLo <= gHi) {
      return clamp(rounded, gLo, gHi);
    }
    return rounded;
  };

  // Defensive clamp if conflicting constraints inverted the box: anchor safely at current track.
  if (lower > upper + ORTHOGONAL_EPSILON) {
    const anchor = pinned ? rep.track : snapToInteger(rep.track);
    return {
      lower: anchor,
      upper: anchor,
      gapLower: Math.min(gapLower, anchor),
      gapUpper: Math.max(gapUpper, anchor),
      lowIsWall,
      highIsWall,
      pinned: true,
    };
  }
  if (lower > upper) {
    const mid = pinned ? (lower + upper) * 0.5 : snapToInteger((lower + upper) * 0.5);
    lower = mid;
    upper = mid;
  } else if (
    !pinned &&
    Math.ceil(lower - ORTHOGONAL_EPSILON) > Math.floor(upper + ORTHOGONAL_EPSILON)
  ) {
    const snapped = snapToInteger((lower + upper) * 0.5);
    lower = snapped;
    upper = snapped;
  }

  return {
    lower,
    upper,
    gapLower: Math.min(gapLower, lower),
    gapUpper: Math.max(gapUpper, upper),
    lowIsWall,
    highIsWall,
    pinned: pinned || upper - lower <= ORTHOGONAL_EPSILON,
  };
}

function addStubClearanceDesire(
  scene: RoutingScene,
  topo: RouteTopology,
  runs: readonly RouteRun[],
  interiorRun: RouteRun,
  bounds: AxisRunBounds,
  desires: { target: number; weight: number }[],
): void {
  const tryTerminal = (nbId: number, ep: RouteTopology['from'], opp: RouteTopology['to']): void => {
    if (nbId < 0 || isPointEndpoint(ep)) {
      return;
    }
    const nb = runs[nbId];
    if (!(nb.isFromTerminal || nb.isToTerminal)) {
      return;
    }
    const inward = scene.isInwardContainerConnection(ep, opp);
    const sign = (inward ? -outwardSign(ep.face) : outwardSign(ep.face)) as 1 | -1;
    const plane = inward
      ? facePlane(scene.entities[ep.entityIndex], ep.face)
      : terminalFacePlane(scene.entities[ep.entityIndex], ep.face);
    // Available outward gap up to opposing wall in this run's box.
    const avail = sign > 0 ? bounds.gapUpper - plane : plane - bounds.gapLower;
    if (avail <= 0) {
      return;
    }
    const targetDist = Math.min(IDEAL_STUB_CLEARANCE_PX, avail * 0.5);
    const idealCoord = plane + sign * targetDist;
    const curDist = (interiorRun.track - plane) * sign;
    // Only push away from the wall when the stub is genuinely too short (< targetDist);
    // never glue an already-clear run at 24px when bounded-channel centering wants the midpoint!
    if (curDist < targetDist - 1) {
      const gapMid = (bounds.gapLower + bounds.gapUpper) * 0.5;
      const target =
        bounds.lowIsWall && bounds.highIsWall
          ? sign > 0
            ? Math.max(idealCoord, gapMid)
            : Math.min(idealCoord, gapMid)
          : idealCoord;
      desires.push({ target: clamp(target, bounds.lower, bounds.upper), weight: 6.5 });
    }
  };
  tryTerminal(interiorRun.prevRun, topo.from, topo.to);
  tryTerminal(interiorRun.nextRun, topo.to, topo.from);
}

function addFaceSymmetrySprings(
  scene: RoutingScene,
  topologies: readonly (RouteTopology | undefined)[],
  plan: OrderingPlan,
  axis: Axis,
  localOfVar: ReadonlyMap<number, number>,
  variables: QpVariable[],
  separations: QpSeparation[],
  alignments: QpAlignmentSpring[],
  mirrors: QpMirrorSpring[],
  equalGaps: QpEqualGapSpring[],
): void {
  interface FacePortItem {
    readonly localVar: number;
    readonly track: number;
    readonly initialTrack: number;
    readonly clusterRank: number;
    readonly isStraight: boolean;
    readonly pinned: boolean;
    readonly partnerFaceLen: number;
    readonly partnerCenter?: number;
  }

  const byFace = new Map<
    string,
    { entityIndex: number; face: Direction; bandSpan?: AxisSpan; items: Map<number, FacePortItem> }
  >();

  for (const run of plan.runs) {
    if (run.axis !== axis) {
      continue;
    }
    const topo = topologies[run.routeIndex];
    if (!topo) {
      continue;
    }
    const vid = plan.varOfRun[run.id];
    const localVar = localOfVar.get(vid);
    if (localVar === undefined) {
      continue;
    }
    const isStraight = run.isFromTerminal && run.isToTerminal;

    const addEnd = (ep: RouteTopology['from'], opp: RouteTopology['from']): void => {
      if (isPointEndpoint(ep) || faceNormalAxis(ep.face) !== axis) {
        return;
      }
      const bandSpan = ep.authoredTrack === undefined ? ep.portRange : undefined;
      const key = bandSpan
        ? `${ep.entityIndex}:${ep.face}:pr:${bandSpan[0].toFixed(1)}:${bandSpan[1].toFixed(1)}`
        : `${ep.entityIndex}:${ep.face}`;
      let entry = byFace.get(key);
      if (!entry) {
        entry = { entityIndex: ep.entityIndex, face: ep.face, bandSpan, items: new Map() };
        byFace.set(key, entry);
      }
      let partnerFaceLen = Infinity;
      let partnerCenter: number | undefined;
      if (!isPointEndpoint(opp)) {
        const oppSpan = opp.portRange ?? faceCrossSpan(scene.entities[opp.entityIndex], opp.face);
        partnerFaceLen = oppSpan[1] - oppSpan[0];
        partnerCenter = midpoint(oppSpan);
      }
      if (!entry.items.has(localVar)) {
        entry.items.set(localVar, {
          localVar,
          track: run.track,
          initialTrack: run.initialTrack,
          clusterRank: run.clusterRank,
          isStraight,
          pinned: variables[localVar].pinned === true,
          partnerFaceLen,
          partnerCenter,
        });
      }
    };

    if (run.isFromTerminal) {
      addEnd(topo.from, topo.to);
    }
    if (run.isToTerminal) {
      addEnd(topo.to, topo.from);
    }
  }

  // Include any pinned/adopted attachments on the same face whose track sits inside an active
  // `portRange` band so newly added lines in that band separate cleanly from saved pins.
  for (const entry of byFace.values()) {
    if (!entry.bandSpan) {
      continue;
    }
    const faceEntry = byFace.get(`${entry.entityIndex}:${entry.face}`);
    if (!faceEntry) {
      continue;
    }
    const [bLo, bHi] = entry.bandSpan;
    for (const item of faceEntry.items.values()) {
      if (
        item.pinned &&
        !entry.items.has(item.localVar) &&
        item.track >= bLo - 1 &&
        item.track <= bHi + 1
      ) {
        entry.items.set(item.localVar, item);
      }
    }
  }

  // Pass-through spine alignment (Gestalt good continuation): when a non-container leaf entity
  // has a single unpinned port on opposing faces (`up` + `down`, or `left` + `right`), align them
  // onto the same axis so incoming and outgoing spines stay collinear through the shape.
  const singlePortByEntityFace = new Map<string, FacePortItem>();

  for (const { entityIndex, face, bandSpan, items } of byFace.values()) {
    const entity = scene.entities[entityIndex];
    const span = bandSpan ?? faceCrossSpan(entity, face);
    const faceLen = span[1] - span[0];
    const halfFace = Math.max(12, faceLen * 0.5);
    // Normalize face spring stiffness by Weber-scaled 1 / halfFace^1.8 so a very wide banner
    // or container (e.g. 1240px) yields cleanly to keep smaller child shapes (e.g. 120-160px) centered.
    const faceScale = clamp((55 / Math.max(25, halfFace)) ** 1.8, 0.015, 4.0);
    const center = midpoint(span);
    const inset = bandSpan ? portRangeInset(span) : Math.min(PORT_EDGE_INSET_PX, faceLen * 0.25);
    const usable = Math.max(0, faceLen - inset * 2);

    const ordered = [...items.values()].sort((a, b) => {
      const diff = a.track - b.track;
      if (Math.abs(diff) > ORTHOGONAL_EPSILON) {
        return diff;
      }
      const idiff = a.initialTrack - b.initialTrack;
      if (Math.abs(idiff) > ORTHOGONAL_EPSILON) {
        return idiff;
      }
      return a.clusterRank - b.clusterRank || a.localVar - b.localVar;
    });

    const k = ordered.length;
    if (k === 1) {
      const item = ordered[0];
      if (!item.pinned) {
        const isLargeContainer =
          !bandSpan && entity.isContainer === true && faceLen >= LARGE_CONTAINER_FACE_PX;
        const singleYieldsToNarrowChild =
          !bandSpan && faceLen >= 360 && item.isStraight && item.partnerFaceLen <= faceLen * 0.45;
        // Keep single-port faces on large containers cleanly centered (floor 0.08) unless the
        // single port is a straight drop into a much narrower child box.
        const singleScale = singleYieldsToNarrowChild ? faceScale : Math.max(0.08, faceScale);
        const baseW = item.isStraight && isLargeContainer ? 2.0 : item.isStraight ? 12.0 : 16.0;
        (variables[item.localVar].desires as { target: number; weight: number }[]).push({
          target: center,
          weight: baseW * singleScale,
        });
        if (!bandSpan && entity.isContainer !== true) {
          singlePortByEntityFace.set(`${entityIndex}:${face}`, item);
        }
      }
      continue;
    }

    // Multi-port face: cap slot pitch on very wide faces so e.g. a 2-port 1240px container
    // keeps its ports neatly clustered near center instead of flinging them 600px apart.
    const isWideFace = !bandSpan && faceLen >= 360;
    const isLargeContainer =
      !bandSpan && entity.isContainer === true && faceLen >= LARGE_CONTAINER_FACE_PX;
    const idealGap = Math.min(IDEAL_PORT_GAP_PX, usable / Math.max(1, k - 1));
    const maxSlotPitch = isLargeContainer ? 48 : isWideFace ? 110 : faceLen;
    const slotSpacing = Math.min(maxSlotPitch, faceLen / k, Math.max(idealGap, usable / k));
    const minPortGap = Math.min(MIN_RUN_GAP_PX, usable / Math.max(1, k - 1));

    // Straight drops from a very wide banner/container into much narrower child boxes (or wide
    // spanning banners >= 400px with 4+ column-aligned ports) should stay centered in their own
    // child boxes / corridors rather than being dragged sideways by a uniform banner slot grid.
    const isSpanningBanner = !bandSpan && faceLen >= 400 && k >= 4;
    const yieldsToChild = (item: FacePortItem): boolean =>
      isSpanningBanner || (isWideFace && item.isStraight && item.partnerFaceLen <= faceLen * 0.45);

    for (let i = 0; i < k; i += 1) {
      const item = ordered[i];
      if (!item.pinned && !yieldsToChild(item)) {
        const slotTarget = center + (i - (k - 1) / 2) * slotSpacing;
        (variables[item.localVar].desires as { target: number; weight: number }[]).push({
          target: slotTarget,
          weight: (item.isStraight ? 7.0 : 12.0) * faceScale,
        });
      }
      if (i + 1 < k) {
        separations.push({
          before: ordered[i].localVar,
          after: ordered[i + 1].localVar,
          gap: minPortGap,
          priority: 3,
        });
      }
    }

    // Explicit mirror-pair springs: ((p_i + p_{k-1-i}) / 2 - center)^2
    for (let i = 0; i < Math.floor(k / 2); i += 1) {
      const lo = ordered[i];
      const hi = ordered[k - 1 - i];
      if ((!lo.pinned || !hi.pinned) && !yieldsToChild(lo) && !yieldsToChild(hi)) {
        mirrors.push({ a: lo.localVar, b: hi.localVar, center, weight: 12.0 * faceScale });
      }
    }
    // Center element of odd-count fan strongly pins toward face center.
    if (k % 2 === 1) {
      const midItem = ordered[Math.floor(k / 2)];
      if (!midItem.pinned && !yieldsToChild(midItem)) {
        (variables[midItem.localVar].desires as { target: number; weight: number }[]).push({
          target: center,
          weight: 10.0 * faceScale,
        });
      }
    }

    // Equal-gap triple springs: ((p_{i+1} - p_i) - (p_i - p_{i-1}))^2
    for (let i = 1; i + 1 < k; i += 1) {
      if (
        yieldsToChild(ordered[i - 1]) ||
        yieldsToChild(ordered[i]) ||
        yieldsToChild(ordered[i + 1])
      ) {
        continue;
      }
      equalGaps.push({
        a: ordered[i - 1].localVar,
        b: ordered[i].localVar,
        c: ordered[i + 1].localVar,
        weight: 8.0 * faceScale,
      });
    }
  }

  // Pair opposing single-port faces on each non-container leaf entity into a collinear spine,
  // provided both ends can align without pulling a centerable straight connection off-center
  // toward an off-center child whose feasible range excludes the entity's center.
  const [faceA, faceB]: [Direction, Direction] = axis === 'x' ? ['left', 'right'] : ['up', 'down'];
  for (let ei = 0; ei < scene.entities.length; ei += 1) {
    const a = singlePortByEntityFace.get(`${ei}:${faceA}`);
    const b = singlePortByEntityFace.get(`${ei}:${faceB}`);
    if (!a || !b || a.localVar === b.localVar) {
      continue;
    }
    const varA = variables[a.localVar];
    const varB = variables[b.localVar];
    if (Math.min(varA.upper, varB.upper) < Math.max(varA.lower, varB.lower) - 1) {
      continue;
    }
    const entity = scene.entities[ei];
    const span = faceCrossSpan(entity, faceA);
    const faceLen = span[1] - span[0];
    const halfFace = Math.max(12, faceLen * 0.5);
    const center = midpoint(span);
    const aCanCenter = center >= varA.lower - 1 && center <= varA.upper + 1;
    const bCanCenter = center >= varB.lower - 1 && center <= varB.upper + 1;
    if (aCanCenter !== bCanCenter) {
      continue;
    }
    if (
      a.isStraight &&
      b.isStraight &&
      a.partnerCenter !== undefined &&
      b.partnerCenter !== undefined
    ) {
      const aOff = Math.abs(a.partnerCenter - center);
      const bOff = Math.abs(b.partnerCenter - center);
      if (Math.min(aOff, bOff) <= 12 && Math.max(aOff, bOff) > Math.max(24, faceLen * 0.12)) {
        continue;
      }
    }
    const faceScale = clamp((55 / Math.max(25, halfFace)) ** 1.8, 0.015, 4.0);
    alignments.push({
      a: a.localVar,
      b: b.localVar,
      weight: 10.0 * clamp(faceScale, 0.25, 1.0),
    });
  }
}

function addFamilyAlignmentSprings(
  topologies: readonly (RouteTopology | undefined)[],
  families: FamilyPlan,
  plan: OrderingPlan,
  axis: Axis,
  localOfVar: ReadonlyMap<number, number>,
  boundsByLocal: readonly AxisRunBounds[],
  alignments: QpAlignmentSpring[],
): void {
  const firstTransverseRun = (routeIndex: number, side: 'from' | 'to'): RouteRun | undefined => {
    const ids = plan.routeRunIds[routeIndex];
    if (!ids || ids.length < 2) {
      return undefined;
    }
    const topo = topologies[routeIndex];
    if (!topo) {
      return undefined;
    }
    const ep = side === 'from' ? topo.from : topo.to;
    if (isPointEndpoint(ep)) {
      return undefined;
    }
    const normalAxis = faceNormalAxis(ep.face);
    // Walk inward from `side` to find the first run perpendicular to the face's normal axis.
    const seq = side === 'from' ? ids : [...ids].reverse();
    for (const runId of seq) {
      const r = plan.runs[runId];
      if (r.axis !== normalAxis) {
        return r;
      }
    }
    return undefined;
  };

  for (const pair of families.bendPairs) {
    const runA = firstTransverseRun(pair.routeA, pair.sideA);
    const runB = firstTransverseRun(pair.routeB, pair.sideB);
    if (!runA || !runB || runA.axis !== axis || runB.axis !== axis) {
      continue;
    }
    const localA = localOfVar.get(plan.varOfRun[runA.id]);
    const localB = localOfVar.get(plan.varOfRun[runB.id]);
    if (localA === undefined || localB === undefined || localA === localB) {
      continue;
    }
    const bA = boundsByLocal[localA];
    const bB = boundsByLocal[localB];
    // Only tie sibling bends whose feasible boxes overlap (or nearly touch) AND travel spans don't collide!
    if (Math.min(bA.upper, bB.upper) < Math.max(bA.lower, bB.lower) - 2) {
      continue;
    }
    // Don't pull two parallel runs onto the exact same track if their travel spans overlap
    // (that would fight their 8px separation constraint and create coincident ink!).
    const travelOv =
      Math.min(runA.travelHigh, runB.travelHigh) - Math.max(runA.travelLow, runB.travelLow);
    if (travelOv > ORTHOGONAL_EPSILON) {
      continue;
    }
    alignments.push({
      a: localA,
      b: localB,
      weight: 9.0 * pair.confidence,
    });
  }
}

function addSharedSpaceMirrorSprings(
  plan: OrderingPlan,
  axis: Axis,
  localOfVar: ReadonlyMap<number, number>,
  boundsByLocal: readonly AxisRunBounds[],
  mirrors: QpMirrorSpring[],
  equalGaps: QpEqualGapSpring[],
): void {
  // Group interior (non-terminal) runs sharing the exact same bounded physical gap `[gapLower, gapUpper]`.
  const byGap = new Map<string, { mid: number; locals: number[]; runs: RouteRun[] }>();
  for (const run of plan.runs) {
    if (run.axis !== axis || run.isFromTerminal || run.isToTerminal || run.adopted) {
      continue;
    }
    const local = localOfVar.get(plan.varOfRun[run.id]);
    if (local === undefined) {
      continue;
    }
    const b = boundsByLocal[local];
    if (!b.lowIsWall || !b.highIsWall || b.pinned) {
      continue;
    }
    const key = `${Math.round(b.gapLower)}:${Math.round(b.gapUpper)}`;
    let entry = byGap.get(key);
    if (!entry) {
      entry = { mid: (b.gapLower + b.gapUpper) * 0.5, locals: [], runs: [] };
      byGap.set(key, entry);
    }
    if (!entry.locals.includes(local)) {
      entry.locals.push(local);
      entry.runs.push(run);
    }
  }

  for (const { mid, locals, runs } of byGap.values()) {
    if (locals.length < 2) {
      continue;
    }
    // Check that members actually overlap in travel (form a real parallel bundle).
    const idxs = locals.map((local, i) => ({ local, run: runs[i] }));
    idxs.sort((a, b) => a.run.track - b.run.track || a.run.clusterRank - b.run.clusterRank);
    // Partition into travel-overlapping clusters.
    const clusters: (typeof idxs)[] = [];
    for (const item of idxs) {
      let added = false;
      for (const cl of clusters) {
        if (
          cl.some(
            (other) =>
              Math.min(other.run.travelHigh, item.run.travelHigh) -
                Math.max(other.run.travelLow, item.run.travelLow) >
              ORTHOGONAL_EPSILON,
          )
        ) {
          cl.push(item);
          added = true;
          break;
        }
      }
      if (!added) {
        clusters.push([item]);
      }
    }
    for (const cl of clusters) {
      if (cl.length < 2) {
        continue;
      }
      cl.sort((a, b) => a.run.track - b.run.track || a.run.clusterRank - b.run.clusterRank);
      for (let i = 0; i < Math.floor(cl.length / 2); i += 1) {
        mirrors.push({ a: cl[i].local, b: cl[cl.length - 1 - i].local, center: mid, weight: 3.5 });
      }
      for (let i = 1; i + 1 < cl.length; i += 1) {
        equalGaps.push({ a: cl[i - 1].local, b: cl[i].local, c: cl[i + 1].local, weight: 2.5 });
      }
    }
  }
}

function emitRoutePolyline(
  scene: RoutingScene,
  topo: RouteTopology,
  runs: readonly RouteRun[],
  runIds: readonly number[],
  snapped = false,
): XYPoint[] {
  const first = runs[runIds[0]];
  const last = runs[runIds[runIds.length - 1]];
  const fromInward = scene.isInwardContainerConnection(topo.from, topo.to);
  const toInward = scene.isInwardContainerConnection(topo.to, topo.from);

  const endPtOf = (ep: RouteTopology['from'], track: number, inward: boolean): XYPoint => {
    if (!snapped) {
      return scene.emittedEndpointPoint(ep, track, inward);
    }
    if (isPointEndpoint(ep)) {
      return { x: ep.x, y: ep.y };
    }
    const entity = scene.entities[ep.entityIndex];
    const plane = inward ? facePlane(entity, ep.face) : terminalFacePlane(entity, ep.face);
    return axisPoint(faceNormalAxis(ep.face), plane, track);
  };

  const startPt = endPtOf(topo.from, first.track, fromInward);
  const endPt = endPtOf(topo.to, last.track, toInward);

  if (runIds.length === 1) {
    return [startPt, endPt];
  }

  const pts: XYPoint[] = [startPt];
  for (let i = 0; i + 1 < runIds.length; i += 1) {
    const a = runs[runIds[i]];
    const b = runs[runIds[i + 1]];
    const corner = a.axis === 'x' ? { x: b.track, y: a.track } : { x: a.track, y: b.track };
    pts.push(corner);
  }
  pts.push(endPt);
  return simplifyOrthogonalPoints(pts);
}

function emitSnappedRoutes(
  scene: RoutingScene,
  topologies: readonly (RouteTopology | undefined)[],
  plan: OrderingPlan,
): (readonly XYPoint[])[] {
  return topologies.map((topo, r) =>
    !topo || !plan.routeRunIds[r]?.length
      ? []
      : topo.adopted
        ? topo.points
        : emitRoutePolyline(scene, topo, plan.runs, plan.routeRunIds[r], true),
  );
}

/**
 * After Pass 1 QP, collapse `>= 6`-point routes where QP pulled two same-direction runs within a
 * short micro-jog across open space using the shared `collapseMonotoneMicroJogs`.
 */
function collapseRealizedMicroJogs(
  scene: RoutingScene,
  topologies: readonly (RouteTopology | undefined)[],
  plan: OrderingPlan,
): { readonly topologies: (RouteTopology | undefined)[]; readonly collapsedRoutes: number[] } {
  let hasCandidate = false;
  for (let r = 0; !hasCandidate && r < topologies.length; r += 1) {
    const topo = topologies[r];
    const runIds = plan.routeRunIds[r];
    if (!topo || topo.adopted || !runIds || runIds.length < 5) {
      continue;
    }
    for (let k = 1; k + 1 < runIds.length; k += 1) {
      const prev = plan.runs[runIds[k - 1]];
      const next = plan.runs[runIds[k + 1]];
      if (prev.axis !== next.axis || prev.dir !== next.dir) {
        continue;
      }
      const jogLen = Math.abs(next.track - prev.track);
      const maxJog =
        k === 1 || k === runIds.length - 2
          ? MAX_TERMINAL_JOG_COLLAPSE_PX
          : MAX_INTERIOR_JOG_COLLAPSE_PX;
      if (jogLen >= 0.5 && jogLen <= maxJog) {
        hasCandidate = true;
        break;
      }
    }
  }
  if (!hasCandidate) {
    return { topologies: [...topologies], collapsedRoutes: [] };
  }

  const snapped = emitSnappedRoutes(scene, topologies, plan);
  const out: (RouteTopology | undefined)[] = [...topologies];
  const collapsedRoutes: number[] = [];
  const keepIv = (ep: RouteTopology['from'], pt: XYPoint, iv?: readonly [number, number]) => {
    if (!iv || isPointEndpoint(ep)) {
      return iv;
    }
    const tr = faceNormalAxis(ep.face) === 'x' ? pt.y : pt.x;
    return tr >= iv[0] + 4 && tr <= iv[1] - 4 ? iv : undefined;
  };
  for (let r = 0; r < topologies.length; r += 1) {
    const topo = topologies[r];
    if (!topo || topo.adopted || snapped[r].length < 6) {
      continue;
    }
    const nextPts = collapseMonotoneMicroJogs(scene, snapped[r], topo.from, topo.to, {
      maxInteriorPx: MAX_INTERIOR_JOG_COLLAPSE_PX,
      maxTerminalPx: MAX_TERMINAL_JOG_COLLAPSE_PX,
    });
    if (nextPts.length < snapped[r].length) {
      out[r] = {
        ...topo,
        points: nextPts,
        fromInterval: keepIv(topo.from, nextPts[0], topo.fromInterval),
        toInterval: keepIv(topo.to, nextPts[nextPts.length - 1], topo.toInterval),
      };
      collapsedRoutes.push(r);
    }
  }
  if (collapsedRoutes.length > 0) {
    for (let r = 0; r < topologies.length; r += 1) {
      const topo = topologies[r];
      if (topo && !topo.adopted && out[r] === topo && snapped[r].length >= 2) {
        out[r] = { ...topo, points: snapped[r] };
      }
    }
  }
  return { topologies: out, collapsedRoutes };
}

function isCollapsedRealizationSafe(
  scene: RoutingScene,
  oldTopologies: readonly (RouteTopology | undefined)[],
  oldPlan: OrderingPlan,
  newTopologies: readonly (RouteTopology | undefined)[],
  newPlan: OrderingPlan,
  collapsedRoutes: readonly number[],
): boolean {
  if (countCoincidentRunPairs(newPlan.runs) > countCoincidentRunPairs(oldPlan.runs)) {
    return false;
  }
  const oldRoutes = emitSnappedRoutes(scene, oldTopologies, oldPlan);
  const newRoutes = emitSnappedRoutes(scene, newTopologies, newPlan);
  const totalTitles = (list: readonly (readonly XYPoint[])[]) =>
    list.reduce((sum, pts) => sum + scene.countTitleHits(pts), 0);
  if (totalTitles(newRoutes) > totalTitles(oldRoutes)) {
    return false;
  }
  for (const r of collapsedRoutes) {
    const topo = newTopologies[r];
    const pts = newRoutes[r];
    if (
      !topo ||
      !scene.isRouteGeomValid(pts, topo.from, topo.to) ||
      scene.countContainerCrossings(pts) > scene.countContainerCrossings(oldRoutes[r])
    ) {
      return false;
    }
  }
  const countCrossings = (list: readonly (readonly XYPoint[])[]) =>
    crossingHits(list.map((pts, i) => ({ connId: String(i), from: '', to: '', points: [...pts] })))
      .length;
  return countCrossings(newRoutes) <= countCrossings(oldRoutes);
}
