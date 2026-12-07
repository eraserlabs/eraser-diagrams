import type { LayoutManager } from '../../LayoutManager.js';
import type { XYPoint } from '../../types.js';
import { channelSkeletonSearcher } from './channelSkeleton.js';
import { discoverFamilies } from './families.js';
import { realizeTopologies } from './realize.js';
import { runUnifiedRepair } from './repair.js';
import { RoutingScene } from './scene.js';
import type {
  OrthogonalRoutingOptions,
  OrthogonalRoutingRequest,
  OrthogonalRoutingResult,
} from './types.js';

/**
 * Orthogonal connection routing pipeline:
 * Scene -> Family Discovery -> MER-derived Channel Skeleton Search ->
 * Ordering + Alternating Coupled Symmetric QP + Mid-QP Label Breathing ->
 * Optional Unified Commit Repair.
 */
export function executeOrthogonalRouting(
  layoutManager: LayoutManager,
  requests: readonly OrthogonalRoutingRequest[],
  options: OrthogonalRoutingOptions,
): OrthogonalRoutingResult {
  const totalStart = performance.now();
  const isCommit = options.mode === 'commit';
  const allowFaceFlexibility = options.allowFaceFlexibility === true;
  let adoptedCount = 0;
  for (let i = 0; i < requests.length; i += 1) {
    if (requests[i].adoptedPoints) {
      adoptedCount += 1;
    }
  }
  const isIncrementalDrag =
    !isCommit && requests.length >= 8 && adoptedCount >= Math.max(4, requests.length * 0.4);
  const negotiationPasses = isCommit
    ? 4
    : isIncrementalDrag
      ? 1
      : Math.max(1, options.fastNegotiationPasses ?? 1);
  // Skip Pass-2 QP label breathing during active mid-drag frames (labels still place cleanly on
  // Pass 1, and full Pass-2 breathing + commit repair runs on drop/commit).
  const labelBreathing = isCommit || (!isIncrementalDrag && options.fastLabelBreathing === true);

  // Stage 0: Scene + Structural Family Discovery.
  const tScene = performance.now();
  const scene = new RoutingScene(layoutManager, requests);
  const sceneMs = performance.now() - tScene;

  const tFam = performance.now();
  const families = discoverFamilies(scene, requests);
  const familiesMs = performance.now() - tFam;

  // Stage 1: Channel Skeleton World Build + Search (with full-scene fallback if ROI fails).
  let world = channelSkeletonSearcher.build(scene, requests, families, { allowFaceFlexibility });
  let skeletonBuildMs = world.buildMs;

  let searchRes = channelSkeletonSearcher.searchBatch(world, scene, requests, families, {
    mode: options.mode,
    allowFaceFlexibility,
    negotiationPasses,
  });
  if (
    world.isRoi &&
    searchRes.failures.some((failure) => failure.reason !== 'no-skeleton-attachment')
  ) {
    world = channelSkeletonSearcher.build(scene, requests, families, {
      allowFaceFlexibility,
      disableRoi: true,
    });
    skeletonBuildMs += world.buildMs;
    searchRes = channelSkeletonSearcher.searchBatch(world, scene, requests, families, {
      mode: options.mode,
      allowFaceFlexibility,
      negotiationPasses,
    });
  }

  // Stop early once only adopted incumbents remain (zero mutable routes succeeded).
  let hasSolvedMutable = false;
  for (let i = 0; i < requests.length; i += 1) {
    if (!requests[i].adoptedPoints && searchRes.topologies[i] !== undefined) {
      hasSolvedMutable = true;
      break;
    }
  }
  if (!hasSolvedMutable) {
    const failedSet = new Set(searchRes.failures.map((f) => f.requestIndex));
    for (let i = 0; i < requests.length; i += 1) {
      if (!requests[i].adoptedPoints && searchRes.topologies[i] === undefined) {
        failedSet.add(requests[i].requestIndex);
      }
    }
    return {
      mode: options.mode,
      routes: requests.map(() => []),
      resolvedEndpoints: requests.map((req) => ({ from: req.from, to: req.to })),
      failedRequestIndexes: [...failedSet],
      labels: [],
      timings: {
        sceneMs,
        familiesMs,
        skeletonBuildMs,
        searchMs: searchRes.metrics.searchMs,
        orderingMs: 0,
        qpPass1Ms: 0,
        labelsMidMs: 0,
        qpPass2Ms: 0,
        labelsFinalMs: 0,
        repairMs: 0,
        totalMs: performance.now() - totalStart,
      },
      diagnostics: {
        searchPasses: searchRes.metrics.passes,
        expandedStates: searchRes.metrics.expandedStates,
        orderingForcedCrossings: 0,
        qpComponents: 0,
        qpCapacityReductions: 0,
        repairPasses: 0,
        repairEvaluations: 0,
      },
    };
  }

  // Stage 2: Ordering + Alternating Coupled Symmetric QP + Label Co-Optimization.
  let topologies = searchRes.topologies;
  let realization = realizeTopologies(scene, requests, topologies, families, {
    labelBreathing,
  });

  // Stage 3: Unified Commit Repair (commit mode only).
  let repairMs = 0;
  let repairPasses = 0;
  let repairEvaluations = 0;
  if (isCommit && (options.repairTimeBudgetMs ?? 100) > 0) {
    const repaired = runUnifiedRepair(
      channelSkeletonSearcher,
      world,
      scene,
      requests,
      families,
      topologies,
      realization,
      {
        timeBudgetMs: options.repairTimeBudgetMs ?? 100,
        allowFaceFlexibility,
      },
    );
    topologies = repaired.topologies;
    realization = repaired.realization;
    repairMs = repaired.repairMs;
    repairPasses = repaired.passes;
    repairEvaluations = repaired.evaluations;
  }

  const failedSet = new Set(searchRes.failures.map((f) => f.requestIndex));
  const routes: readonly (readonly XYPoint[])[] = realization.routes;
  for (let i = 0; i < requests.length; i += 1) {
    if (!routes[i] || routes[i].length < 2) {
      failedSet.add(requests[i].requestIndex);
    }
  }
  const failedRequestIndexes = [...failedSet];
  const resolvedEndpoints = requests.map((req, i) => ({
    from: topologies[i]?.from ?? req.from,
    to: topologies[i]?.to ?? req.to,
  }));

  return {
    mode: options.mode,
    routes,
    baseRoutes: realization.baseRoutes,
    resolvedEndpoints,
    failedRequestIndexes,
    labels: realization.labels,
    timings: {
      sceneMs,
      familiesMs,
      skeletonBuildMs,
      searchMs: searchRes.metrics.searchMs,
      orderingMs: realization.timings.orderingMs,
      qpPass1Ms: realization.timings.qpPass1Ms,
      labelsMidMs: realization.timings.labelsMidMs,
      qpPass2Ms: realization.timings.qpPass2Ms,
      labelsFinalMs: realization.timings.labelsFinalMs,
      repairMs,
      totalMs: performance.now() - totalStart,
    },
    diagnostics: {
      searchPasses: searchRes.metrics.passes,
      expandedStates: searchRes.metrics.expandedStates,
      orderingForcedCrossings: realization.diagnostics.forcedCrossings,
      qpComponents: realization.diagnostics.qpComponents,
      qpCapacityReductions: realization.diagnostics.qpCapacityReductions,
      repairPasses,
      repairEvaluations,
    },
  };
}
