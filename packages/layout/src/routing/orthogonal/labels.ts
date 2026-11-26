import { LayoutTree } from '../../LayoutTree.js';
import { axisOrthMin, axisStart, clamp } from '../../rangeUtils.js';
import type { Axis, AxisSpan, PositionProps, XYPoint } from '../../types.js';
import { isPointEndpoint } from '../contract.js';
import { axisPoint, segmentAxis } from '../geometry.js';
import { LABEL_LINE_CLEARANCE_PX, type LabelSize } from '../contract.js';
import type { RouteRun } from './ordering.js';
import { ORTHOGONAL_EPSILON, segmentPiercesRectStrict, type RoutingScene } from './scene.js';
import type { FamilyPlan, OrthogonalLabelPlacement, OrthogonalRoutingRequest } from './types.js';

const BEND_CLEARANCE_PX = 4;
const TERMINAL_CLEARANCE_PX = 4;
const ARROWHEAD_EXTRA_PX = 8;
const LABEL_PADDING_PX = 3;

export interface ProvisionalLabelFootprint {
  readonly routeIndex: number;
  readonly runId: number;
  readonly axis: Axis;
  readonly travelSpan: AxisSpan;
  readonly crossHalfExtent: number;
}

interface IndexedSeg extends PositionProps {
  readonly routeIndex: number;
  readonly segmentIndex: number;
  readonly from: XYPoint;
  readonly to: XYPoint;
  readonly axis: Axis;
}

function makeSegmentIndex(routes: readonly (readonly XYPoint[])[]): LayoutTree<IndexedSeg> {
  const segs: IndexedSeg[] = [];
  for (let r = 0; r < routes.length; r += 1) {
    const pts = routes[r];
    for (let i = 0; i + 1 < pts.length; i += 1) {
      const from = pts[i];
      const to = pts[i + 1];
      const axis = segmentAxis(from, to);
      if (!axis) {
        continue;
      }
      segs.push({
        routeIndex: r,
        segmentIndex: i,
        from,
        to,
        axis,
        x: Math.min(from.x, to.x),
        y: Math.min(from.y, to.y),
        width: Math.abs(to.x - from.x),
        height: Math.abs(to.y - from.y),
      });
    }
  }
  return new LayoutTree<IndexedSeg>().load(segs);
}

function rectsStrictlyOverlap(a: PositionProps, b: PositionProps, pad = 0): boolean {
  return (
    Math.min(a.x + a.width + pad, b.x + b.width) > Math.max(a.x - pad, b.x) + ORTHOGONAL_EPSILON &&
    Math.min(a.y + a.height + pad, b.y + b.height) > Math.max(a.y - pad, b.y) + ORTHOGONAL_EPSILON
  );
}

function centeredLabelRect(
  axis: Axis,
  travelCenter: number,
  track: number,
  size: LabelSize,
): PositionProps {
  const cx = axis === 'x' ? travelCenter : track;
  const cy = axis === 'x' ? track : travelCenter;
  return {
    x: Math.round(cx - size.width / 2),
    y: Math.round(cy - size.height / 2),
    width: size.width,
    height: size.height,
  };
}

function legalTravelSpanForSegment(
  travelLow: number,
  travelHigh: number,
  isFromStart: boolean,
  isToEnd: boolean,
  fromArrow: boolean,
  toArrow: boolean,
  dir: 1 | -1,
  travelExtent: number,
): AxisSpan | undefined {
  const lowIsFrom = dir > 0 ? isFromStart : isToEnd;
  const highIsTo = dir > 0 ? isToEnd : isFromStart;
  const lowArrow = dir > 0 ? fromArrow : toArrow;
  const highArrow = dir > 0 ? toArrow : fromArrow;

  const lowMargin =
    (lowIsFrom ? TERMINAL_CLEARANCE_PX + (lowArrow ? ARROWHEAD_EXTRA_PX : 0) : BEND_CLEARANCE_PX) +
    travelExtent / 2;
  const highMargin =
    (highIsTo ? TERMINAL_CLEARANCE_PX + (highArrow ? ARROWHEAD_EXTRA_PX : 0) : BEND_CLEARANCE_PX) +
    travelExtent / 2;

  const lo = travelLow + lowMargin;
  const hi = travelHigh - highMargin;
  return hi >= lo - ORTHOGONAL_EPSILON ? [lo, Math.max(lo, hi)] : undefined;
}

/**
 * Mid-QP fast provisional label host assignment: picks each labeled route's best host run
 * and staggered travel interval so QP Pass 2 can smoothly widen parallel tracks & wall bounds
 * to make room for labels without post-hoc line jogs!
 */
export function assignProvisionalLabels(
  scene: RoutingScene,
  requests: readonly OrthogonalRoutingRequest[],
  runs: readonly RouteRun[],
  routeRunIds: readonly (readonly number[])[],
): Map<number, ProvisionalLabelFootprint> {
  const footprints = new Map<number, ProvisionalLabelFootprint>();
  const placedRects: PositionProps[] = [];

  // Process shorter/tighter labeled routes first (most constrained first).
  const labeledRoutes: number[] = [];
  for (let r = 0; r < requests.length; r += 1) {
    if (requests[r].labelSize && routeRunIds[r]?.length > 0) {
      labeledRoutes.push(r);
    }
  }
  labeledRoutes.sort((a, b) => {
    const lenA = routeRunIds[a].reduce(
      (s, id) => s + (runs[id].travelHigh - runs[id].travelLow),
      0,
    );
    const lenB = routeRunIds[b].reduce(
      (s, id) => s + (runs[id].travelHigh - runs[id].travelLow),
      0,
    );
    return lenA - lenB || a - b;
  });

  for (const routeIndex of labeledRoutes) {
    const req = requests[routeIndex];
    const size = req.labelSize!;
    const fromArrow = Boolean(req.from.hasArrowhead);
    const toArrow = Boolean(req.to.hasArrowhead);
    const fromEnt = isPointEndpoint(req.from) ? -1 : req.from.entityIndex;
    const toEnt = isPointEndpoint(req.to) ? -1 : req.to.entityIndex;

    let best:
      | {
          run: RouteRun;
          center: number;
          rect: PositionProps;
          score: number;
          travelExtent: number;
          crossHalf: number;
        }
      | undefined;

    for (const runId of routeRunIds[routeIndex]) {
      const run = runs[runId];
      const travelExtent = run.axis === 'x' ? size.width : size.height;
      const crossHalf = (run.axis === 'x' ? size.height : size.width) / 2;
      const legal = legalTravelSpanForSegment(
        run.travelLow,
        run.travelHigh,
        run.isFromTerminal,
        run.isToTerminal,
        fromArrow,
        toArrow,
        run.dir,
        travelExtent,
      );
      if (!legal) {
        continue;
      }

      // Sample 5 candidate anchors (midpoint + staggered quarters) to allow parallel stagger.
      const span = legal[1] - legal[0];
      const mid = (legal[0] + legal[1]) * 0.5;
      const anchors =
        span <= 8
          ? [mid]
          : [mid, legal[0] + span * 0.25, legal[0] + span * 0.75, legal[0], legal[1]];

      for (const center of anchors) {
        const rect = centeredLabelRect(run.axis, center, run.track, size);
        const obsHits = scene.countObstaclesInRect(rect, fromEnt, toEnt);
        const borderHit = scene.rectCrossesContainerBorder(rect) ? 1 : 0;
        let labelHits = 0;
        for (const p of placedRects) {
          if (rectsStrictlyOverlap(rect, p, LABEL_PADDING_PX)) {
            labelHits += 1;
          }
        }
        // Prefer horizontal segments slightly (text reads cleaner on horizontal runs),
        // longer slack, centered anchor, and zero obstacle/label collisions.
        const midDist = Math.abs(center - mid) / Math.max(1, run.travelHigh - run.travelLow);
        const score =
          obsHits * 500 +
          labelHits * 200 +
          borderHit * 80 +
          midDist * 20 +
          (run.axis === 'y' ? 6 : 0) -
          Math.min(40, span * 0.1);
        if (!best || score < best.score) {
          best = { run, center, rect, score, travelExtent, crossHalf };
        }
      }
    }

    if (best) {
      placedRects.push(best.rect);
      footprints.set(routeIndex, {
        routeIndex,
        runId: best.run.id,
        axis: best.run.axis,
        travelSpan: [
          best.center - best.travelExtent / 2 - LABEL_PADDING_PX,
          best.center + best.travelExtent / 2 + LABEL_PADDING_PX,
        ],
        crossHalfExtent: best.crossHalf + LABEL_LINE_CLEARANCE_PX,
      });
    }
  }

  return footprints;
}

/**
 * Final exact label placement over realized polylines. Evaluates on-line candidates
 * (including family-aligned positions and staggered clear intervals) with clean offline
 * fallback, and reports exact collision counts for unified commit repair and grading.
 */
export function placeFinalLabels(
  scene: RoutingScene,
  requests: readonly OrthogonalRoutingRequest[],
  routes: readonly (readonly XYPoint[])[],
  families: FamilyPlan,
): OrthogonalLabelPlacement[] {
  const labeledIndexes: number[] = [];
  for (let r = 0; r < requests.length; r += 1) {
    if (requests[r].labelSize && routes[r]?.length >= 2) {
      labeledIndexes.push(r);
    }
  }
  if (labeledIndexes.length === 0) {
    return [];
  }

  const segTree = makeSegmentIndex(routes);
  const placedByRoute = new Map<number, OrthogonalLabelPlacement>();
  const occupiedRects: PositionProps[] = [];

  // Sort most-constrained routes first (shortest total length / fewest candidate segments).
  const routeLengths = new Map<number, number>();
  for (const r of labeledIndexes) {
    const pts = routes[r];
    let len = 0;
    for (let i = 0; i + 1 < pts.length; i += 1) {
      len += Math.abs(pts[i + 1].x - pts[i].x) + Math.abs(pts[i + 1].y - pts[i].y);
    }
    routeLengths.set(r, len);
  }
  const order = [...labeledIndexes].sort(
    (a, b) => (routeLengths.get(a) ?? 0) - (routeLengths.get(b) ?? 0) || a - b,
  );

  // Track preferred alignment coordinate per family group so sibling labels line up cleanly!
  const familyAnchorByGroup = new Map<number, { axis: Axis; coord: number }>();

  const seenLineStamp = new Int32Array(routes.length);
  let evalStamp = 0;

  const evalCollisions = (
    rect: PositionProps,
    routeIndex: number,
    fromEnt: number,
    toEnt: number,
  ): { entity: number; line: number; label: number; border: number; nearBorder: number } => {
    const entity = scene.countObstaclesInRect(rect, fromEnt, toEnt);
    const border = scene.rectCrossesContainerBorder(rect) ? 1 : 0;
    const nearBorder =
      border === 0 &&
      scene.containers.length > 0 &&
      scene.rectCrossesContainerBorder({
        x: rect.x - 9,
        y: rect.y - 9,
        width: rect.width + 18,
        height: rect.height + 18,
      })
        ? 1
        : 0;
    let line = 0;
    evalStamp += 1;
    const stamp = evalStamp;
    const padded: PositionProps = {
      x: rect.x - 2,
      y: rect.y - 2,
      width: rect.width + 4,
      height: rect.height + 4,
    };
    segTree.forEachIntersectingBounds(
      rect.x - LABEL_LINE_CLEARANCE_PX,
      rect.y - LABEL_LINE_CLEARANCE_PX,
      rect.x + rect.width + LABEL_LINE_CLEARANCE_PX,
      rect.y + rect.height + LABEL_LINE_CLEARANCE_PX,
      (seg) => {
        if (seg.routeIndex === routeIndex || seenLineStamp[seg.routeIndex] === stamp) {
          return;
        }
        if (segmentPiercesRectStrict(seg.from, seg.to, padded)) {
          seenLineStamp[seg.routeIndex] = stamp;
          line += 1;
        }
      },
    );
    let label = 0;
    for (let i = 0; i < occupiedRects.length; i += 1) {
      if (rectsStrictlyOverlap(rect, occupiedRects[i], LABEL_PADDING_PX)) {
        label += 1;
      }
    }
    return { entity, line, label, border, nearBorder };
  };

  for (const routeIndex of order) {
    const req = requests[routeIndex];
    const size = req.labelSize!;
    const pts = routes[routeIndex];
    const fromArrow = Boolean(req.from.hasArrowhead);
    const toArrow = Boolean(req.to.hasArrowhead);
    const fromEnt = isPointEndpoint(req.from) ? -1 : req.from.entityIndex;
    const toEnt = isPointEndpoint(req.to) ? -1 : req.to.entityIndex;

    // Collect family alignment hints from already-placed siblings.
    const familyAnchors: { axis: Axis; coord: number }[] = [];
    for (const gid of families.groupsByRoute[routeIndex] ?? []) {
      const hint = familyAnchorByGroup.get(gid);
      if (hint) {
        familyAnchors.push(hint);
      }
    }

    interface Candidate {
      rect: PositionProps;
      segmentIndex: number;
      axis: Axis;
      center: number;
      collisions: { entity: number; line: number; label: number };
      cost: number;
    }

    let bestOnline: Candidate | undefined;
    let longestSegIndex = 0;
    let longestSegLen = -1;

    for (let segIndex = 0; segIndex + 1 < pts.length; segIndex += 1) {
      const from = pts[segIndex];
      const to = pts[segIndex + 1];
      const axis = segmentAxis(from, to);
      if (!axis) {
        continue;
      }
      const s0 = axisStart(from, axis);
      const s1 = axisStart(to, axis);
      const segLen = Math.abs(s1 - s0);
      if (segLen > longestSegLen) {
        longestSegLen = segLen;
        longestSegIndex = segIndex;
      }
      const travelLow = Math.min(s0, s1);
      const travelHigh = Math.max(s0, s1);
      const track = axisOrthMin(from, axis);
      const dir: 1 | -1 = s1 > s0 ? 1 : -1;
      const travelExtent = axis === 'x' ? size.width : size.height;

      const legal = legalTravelSpanForSegment(
        travelLow,
        travelHigh,
        segIndex === 0,
        segIndex === pts.length - 2,
        fromArrow,
        toArrow,
        dir,
        travelExtent,
      );
      if (!legal) {
        continue;
      }

      const mid = (legal[0] + legal[1]) * 0.5;
      const span = legal[1] - legal[0];
      const samplePoints = new Set<number>([mid]);
      if (span > 4) {
        for (const frac of [0, 0.2, 0.35, 0.65, 0.8, 1]) {
          samplePoints.add(legal[0] + span * frac);
        }
      }
      // Explicitly sample inter-container gap midpoints along this segment so labels land cleanly
      // in open space between groups (instead of straddling or hugging a group border).
      if (scene.containers.length > 0 && span > 4) {
        const cuts: number[] = [travelLow, travelHigh];
        for (const cIdx of scene.containers) {
          const c = scene.entities[cIdx];
          const cPerpLo = axis === 'x' ? c.y : c.x;
          const cPerpHi = axis === 'x' ? c.y + c.height : c.x + c.width;
          if (track < cPerpLo - 2 || track > cPerpHi + 2) {
            continue;
          }
          const cLo = axis === 'x' ? c.x : c.y;
          const cHi = axis === 'x' ? c.x + c.width : c.y + c.height;
          if (cLo > travelLow + 1 && cLo < travelHigh - 1) {
            cuts.push(cLo);
          }
          if (cHi > travelLow + 1 && cHi < travelHigh - 1) {
            cuts.push(cHi);
          }
        }
        if (cuts.length > 2) {
          cuts.sort((a, b) => a - b);
          for (let ci = 0; ci + 1 < cuts.length; ci += 1) {
            const subMid = (cuts[ci] + cuts[ci + 1]) * 0.5;
            if (subMid >= legal[0] && subMid <= legal[1]) {
              samplePoints.add(subMid);
            }
          }
        }
      }
      for (const hint of familyAnchors) {
        if (hint.axis === axis && hint.coord >= legal[0] && hint.coord <= legal[1]) {
          samplePoints.add(hint.coord);
        }
      }

      for (const center of samplePoints) {
        const rect = centeredLabelRect(axis, center, track, size);
        const col = evalCollisions(rect, routeIndex, fromEnt, toEnt);
        const alignedBonus = familyAnchors.some(
          (h) => h.axis === axis && Math.abs(h.coord - center) <= 12,
        )
          ? -14
          : 0;
        const exteriorBonus =
          col.border === 0 &&
          col.nearBorder === 0 &&
          scene.containers.length > 0 &&
          scene.deepestContainerAtPoint(rect.x + rect.width * 0.5, rect.y + rect.height * 0.5) < 0
            ? -18
            : 0;
        const midPenalty = (Math.abs(center - mid) / Math.max(1, segLen)) * 16;
        const cost =
          col.entity * 1000 +
          col.label * 600 +
          col.line * 400 +
          col.border * 140 +
          col.nearBorder * 55 +
          midPenalty +
          alignedBonus +
          exteriorBonus +
          (axis === 'y' ? 4 : 0) -
          Math.min(30, span * 0.08);
        if (!bestOnline || cost < bestOnline.cost) {
          bestOnline = {
            rect,
            segmentIndex: segIndex,
            axis,
            center,
            collisions: { entity: col.entity, line: col.line, label: col.label },
            cost,
          };
        }
      }
    }

    // Accept clean (or zero-entity-collision) on-line placement; otherwise try clean offline beside longest segment.
    if (bestOnline && bestOnline.collisions.entity === 0 && bestOnline.collisions.label === 0) {
      occupiedRects.push(bestOnline.rect);
      placedByRoute.set(routeIndex, {
        routeIndex,
        rect: bestOnline.rect,
        state: 'on-line',
        segmentIndex: bestOnline.segmentIndex,
        collisions: bestOnline.collisions,
      });
      for (const gid of families.groupsByRoute[routeIndex] ?? []) {
        if (!familyAnchorByGroup.has(gid)) {
          familyAnchorByGroup.set(gid, { axis: bestOnline.axis, coord: bestOnline.center });
        }
      }
      continue;
    }

    // Try offline placements flanking the longest segment.
    const a = pts[longestSegIndex];
    const b = pts[longestSegIndex + 1];
    const axis = segmentAxis(a, b) ?? 'x';
    const track = axisOrthMin(a, axis);
    const midTravel = (axisStart(a, axis) + axisStart(b, axis)) * 0.5;
    const crossOffset = (axis === 'x' ? size.height : size.width) / 2 + LABEL_LINE_CLEARANCE_PX + 2;

    let bestOffline:
      | {
          rect: PositionProps;
          collisions: { entity: number; line: number; label: number };
          cost: number;
        }
      | undefined;

    for (const side of [-1, 1] as const) {
      for (const shift of [0, -16, 16, -32, 32]) {
        const travel = clamp(
          midTravel + shift,
          Math.min(axisStart(a, axis), axisStart(b, axis)),
          Math.max(axisStart(a, axis), axisStart(b, axis)),
        );
        const anchor = axisPoint(axis, travel, track + side * crossOffset);
        const rect: PositionProps = {
          x: Math.round(anchor.x - size.width / 2),
          y: Math.round(anchor.y - size.height / 2),
          width: size.width,
          height: size.height,
        };
        const col = evalCollisions(rect, routeIndex, fromEnt, toEnt);
        const cost =
          col.entity * 1000 + col.label * 600 + col.line * 400 + col.border * 120 + Math.abs(shift);
        if (!bestOffline || cost < bestOffline.cost) {
          bestOffline = {
            rect,
            collisions: { entity: col.entity, line: col.line, label: col.label },
            cost,
          };
        }
      }
    }

    // If bestOnline exists and is cleaner than offline, keep on-line; else use offline/forced-offline.
    if (bestOnline && (!bestOffline || bestOnline.cost <= bestOffline.cost + 80)) {
      occupiedRects.push(bestOnline.rect);
      placedByRoute.set(routeIndex, {
        routeIndex,
        rect: bestOnline.rect,
        state: 'on-line',
        segmentIndex: bestOnline.segmentIndex,
        collisions: bestOnline.collisions,
      });
    } else if (bestOffline) {
      occupiedRects.push(bestOffline.rect);
      const forced =
        bestOffline.collisions.entity > 0 ||
        bestOffline.collisions.line > 0 ||
        bestOffline.collisions.label > 0;
      placedByRoute.set(routeIndex, {
        routeIndex,
        rect: bestOffline.rect,
        state: forced ? 'forced-offline' : 'offline',
        collisions: bestOffline.collisions,
      });
    }
  }

  return labeledIndexes
    .map((r) => placedByRoute.get(r))
    .filter((p): p is OrthogonalLabelPlacement => p !== undefined);
}

/**
 * Symmetric U-step breathing for tightly-packed parallel labeled bundles (e.g., 4 parallel
 * connections on a 70px face whose 32px-tall labels cannot fit between 16px-pitched wires).
 * Only fires when >= 2 parallel labeled routes collide with sibling wires and a provably
 * obstacle-free, crossing-free symmetric fan-out fits cleanly inside their shared travel span.
 */
export function applyParallelLabelStepBreathing(
  scene: RoutingScene,
  requests: readonly OrthogonalRoutingRequest[],
  routes: readonly (readonly XYPoint[])[],
  labels: readonly OrthogonalLabelPlacement[],
): {
  readonly routes: readonly (readonly XYPoint[])[];
  readonly labels: readonly OrthogonalLabelPlacement[];
  readonly displacedCount: number;
} {
  if (labels.length < 2) {
    return { routes, labels, displacedCount: 0 };
  }

  interface BundleCandidate {
    readonly labelIdx: number;
    readonly routeIndex: number;
    readonly segIndex: number;
    readonly axis: Axis;
    readonly track: number;
    readonly lo: number;
    readonly hi: number;
    readonly dir: 1 | -1;
    readonly travelExtent: number;
    readonly crossExtent: number;
    readonly size: LabelSize;
    readonly fromEnt: number;
    readonly toEnt: number;
    readonly hasLineCollision: boolean;
  }

  const cands: BundleCandidate[] = [];
  for (let li = 0; li < labels.length; li += 1) {
    const lab = labels[li];
    const req = requests[lab.routeIndex];
    const pts = routes[lab.routeIndex];
    if (!req?.labelSize || !pts || pts.length < 2 || req.adoptedPoints) {
      continue;
    }
    const segIdx = lab.segmentIndex ?? 0;
    if (segIdx < 0 || segIdx + 1 >= pts.length) {
      continue;
    }
    const a = pts[segIdx];
    const b = pts[segIdx + 1];
    const axis = segmentAxis(a, b);
    if (!axis) {
      continue;
    }
    const s0 = axisStart(a, axis);
    const s1 = axisStart(b, axis);
    const lo = Math.min(s0, s1);
    const hi = Math.max(s0, s1);
    const travelExtent = axis === 'x' ? req.labelSize.width : req.labelSize.height;
    const crossExtent = axis === 'x' ? req.labelSize.height : req.labelSize.width;
    if (hi - lo < travelExtent + 48) {
      continue;
    }
    cands.push({
      labelIdx: li,
      routeIndex: lab.routeIndex,
      segIndex: segIdx,
      axis,
      track: axisOrthMin(a, axis),
      lo,
      hi,
      dir: s1 >= s0 ? 1 : -1,
      travelExtent,
      crossExtent,
      size: req.labelSize,
      fromEnt: isPointEndpoint(req.from) ? -1 : req.from.entityIndex,
      toEnt: isPointEndpoint(req.to) ? -1 : req.to.entityIndex,
      hasLineCollision: lab.collisions.line > 0 || lab.state !== 'on-line',
    });
  }

  if (cands.length < 2) {
    return { routes, labels, displacedCount: 0 };
  }

  // Group tightly-packed parallel labeled segments on each axis.
  const outRoutes: (readonly XYPoint[])[] = [...routes];
  const outLabels: OrthogonalLabelPlacement[] = [...labels];
  let displacedCount = 0;

  for (const axis of ['x', 'y'] as const) {
    const axisCands = cands
      .filter((c) => c.axis === axis)
      .sort((a, b) => a.track - b.track || a.routeIndex - b.routeIndex);
    if (axisCands.length < 2) {
      continue;
    }

    const visited = new Uint8Array(axisCands.length);
    for (let i = 0; i < axisCands.length; i += 1) {
      if (visited[i]) {
        continue;
      }
      // BFS connected parallel pack with overlapping travel spans & tight cross-axis pitch.
      const clusterIdx: number[] = [i];
      visited[i] = 1;
      for (let q = 0; q < clusterIdx.length; q += 1) {
        const cur = axisCands[clusterIdx[q]];
        for (let j = 0; j < axisCands.length; j += 1) {
          if (visited[j]) {
            continue;
          }
          const oth = axisCands[j];
          const maxCross = Math.max(cur.crossExtent, oth.crossExtent);
          const maxTravel = Math.max(cur.travelExtent, oth.travelExtent);
          const ov = Math.min(cur.hi, oth.hi) - Math.max(cur.lo, oth.lo);
          if (
            ov >= maxTravel + 48 &&
            Math.abs(cur.track - oth.track) <= maxCross + LABEL_LINE_CLEARANCE_PX + 2
          ) {
            visited[j] = 1;
            clusterIdx.push(j);
          }
        }
      }
      if (clusterIdx.length < 2) {
        continue;
      }

      const cluster = clusterIdx
        .map((idx) => axisCands[idx])
        .sort((a, b) => a.track - b.track || a.routeIndex - b.routeIndex);
      const collidingCount = cluster.filter((c) => c.hasLineCollision).length;
      const hasOffline = cluster.some((c) => labels[c.labelIdx].state !== 'on-line');
      if (collidingCount < 2 && !hasOffline) {
        continue;
      }

      const ovLo = Math.max(...cluster.map((c) => c.lo));
      const ovHi = Math.min(...cluster.map((c) => c.hi));
      const maxTravel = Math.max(...cluster.map((c) => c.travelExtent));
      const maxCross = Math.max(...cluster.map((c) => c.crossExtent));
      if (ovHi - ovLo < maxTravel + 48) {
        continue;
      }

      const m = cluster.length;
      const clusterRouteSet = new Set(cluster.map((c) => c.routeIndex));
      const nonClusterRoutes = outRoutes.map((pts, rIdx) => (clusterRouteSet.has(rIdx) ? [] : pts));
      const otherSegTree = makeSegmentIndex(nonClusterRoutes);
      const otherLabelRects = outLabels
        .filter((l) => !clusterRouteSet.has(l.routeIndex))
        .map((l) => l.rect);

      // First try zero-bend longitudinal staggering along the shared span: if every member's
      // on-line label clears sibling tracks, obstacles, other routes, and neighboring labels when
      // evenly staggered along [ovLo, ovHi], keep all routes straight and place every label on-line!
      const totalTravelNeed =
        cluster.reduce((sum, c) => sum + c.travelExtent, 0) + (m - 1) * (LABEL_PADDING_PX + 4);
      const endMargin = TERMINAL_CLEARANCE_PX + ARROWHEAD_EXTRA_PX + 2;
      const usableSpan = ovHi - ovLo - 2 * endMargin;
      if (usableSpan >= totalTravelNeed) {
        const extraGap = (usableSpan - totalTravelNeed) / (m + 1);
        let cursor = ovLo + endMargin + extraGap;
        const staggeredLabels: OrthogonalLabelPlacement[] = [];
        let staggerOk = true;
        for (let k = 0; k < m; k += 1) {
          const c = cluster[k];
          const center = cursor + c.travelExtent * 0.5;
          cursor += c.travelExtent + LABEL_PADDING_PX + 4 + extraGap;
          const rect = centeredLabelRect(axis, center, c.track, c.size);
          if (scene.countObstaclesInRect(rect, c.fromEnt, c.toEnt) > 0) {
            staggerOk = false;
            break;
          }
          // Must clear every sibling wire in this cluster (strictly with 2px pad).
          const padded: PositionProps = {
            x: rect.x - 2,
            y: rect.y - 2,
            width: rect.width + 4,
            height: rect.height + 4,
          };
          for (let j = 0; j < m; j += 1) {
            if (j === k) {
              continue;
            }
            const sib = cluster[j];
            const sibA = axisPoint(axis, sib.lo, sib.track);
            const sibB = axisPoint(axis, sib.hi, sib.track);
            if (segmentPiercesRectStrict(sibA, sibB, padded)) {
              staggerOk = false;
              break;
            }
          }
          if (!staggerOk) {
            break;
          }
          for (const othRect of otherLabelRects) {
            if (rectsStrictlyOverlap(rect, othRect, LABEL_PADDING_PX)) {
              staggerOk = false;
              break;
            }
          }
          if (!staggerOk) {
            break;
          }
          let hitsOtherLine = false;
          otherSegTree.forEachIntersectingBounds(
            rect.x - LABEL_LINE_CLEARANCE_PX,
            rect.y - LABEL_LINE_CLEARANCE_PX,
            rect.x + rect.width + LABEL_LINE_CLEARANCE_PX,
            rect.y + rect.height + LABEL_LINE_CLEARANCE_PX,
            (oSeg) => {
              if (segmentPiercesRectStrict(oSeg.from, oSeg.to, padded)) {
                hitsOtherLine = true;
              }
            },
          );
          if (hitsOtherLine) {
            staggerOk = false;
            break;
          }
          staggeredLabels.push({
            routeIndex: c.routeIndex,
            rect,
            state: 'on-line',
            segmentIndex: c.segIndex,
            collisions: { entity: 0, line: 0, label: 0 },
          });
        }
        if (staggerOk) {
          for (let k = 0; k < m; k += 1) {
            outLabels[cluster[k].labelIdx] = staggeredLabels[k];
          }
          continue;
        }
      }

      const pitch = Math.ceil(maxCross) + 8;
      const bundleMid = (cluster[0].track + cluster[m - 1].track) * 0.5;
      const idealStart = Math.round(bundleMid - (m - 1) * pitch * 0.5);

      // Try centered symmetric fan first, then gentle shifts if an obstacle borders one side.
      const shifts = [0, -16, 16, -32, 32, -pitch * 0.5, pitch * 0.5];
      for (const shift of shifts) {
        const startTrack = Math.round(idealStart + shift);
        const targets = cluster.map((_, k) => startTrack + k * pitch);

        // Separate upward-displaced and downward-displaced lanes so outer lanes step out first
        // (24px) and inner lanes stagger +6px each — symmetric when centered, waterfall when shifted,
        // and provably free of vertical-leg coincidence in EVERY shift case!
        const stubByIdx = new Float64Array(m);
        let upRank = 0;
        for (let k = 0; k < m; k += 1) {
          if (targets[k] < cluster[k].track - 1) {
            stubByIdx[k] = 24 + upRank * 6;
            upRank += 1;
          }
        }
        let downRank = 0;
        for (let k = m - 1; k >= 0; k -= 1) {
          if (targets[k] > cluster[k].track + 1) {
            stubByIdx[k] = 24 + downRank * 6;
            downRank += 1;
          }
        }
        const proposedRoutes: (readonly XYPoint[])[] = [];
        const proposedLabels: OrthogonalLabelPlacement[] = [];
        let allValid = true;

        for (let k = 0; k < m; k += 1) {
          const c = cluster[k];
          const targetTrack = targets[k];
          const pts = outRoutes[c.routeIndex];
          const a = pts[c.segIndex];
          const b = pts[c.segIndex + 1];
          const stub = stubByIdx[k] || 24;
          const sLo = Math.round(ovLo + stub);
          const sHi = Math.round(ovHi - stub);
          if (sHi - sLo < c.travelExtent + 8) {
            allValid = false;
            break;
          }

          const exclFrom = c.segIndex === 0 ? c.fromEnt : -1;
          const exclTo = c.segIndex === pts.length - 2 ? c.toEnt : -1;
          let newPts: readonly XYPoint[];
          let newSegIdx = c.segIndex;

          if (Math.abs(targetTrack - c.track) <= 1) {
            newPts = pts;
          } else {
            const firstT = c.dir > 0 ? sLo : sHi;
            const secondT = c.dir > 0 ? sHi : sLo;
            const p1 = axisPoint(axis, firstT, c.track);
            const p2 = axisPoint(axis, firstT, targetTrack);
            const p3 = axisPoint(axis, secondT, targetTrack);
            const p4 = axisPoint(axis, secondT, c.track);

            // Verify every new segment clears obstacles, container titles, and face-touching bends!
            const segChecks: [XYPoint, XYPoint, number, number][] = [
              [a, p1, exclFrom, -1],
              [p1, p2, -1, -1],
              [p2, p3, -1, -1],
              [p3, p4, -1, -1],
              [p4, b, -1, exclTo],
            ];
            let segOk = true;
            for (const [u, v, eA, eB] of segChecks) {
              if (!scene.segmentClear(u, v, eA, eB) || scene.groupTitleOverlap(u, v).count > 0) {
                segOk = false;
                break;
              }
            }
            if (
              segOk &&
              (scene.bendTouchesAnyFace(p1) ||
                scene.bendTouchesAnyFace(p2) ||
                scene.bendTouchesAnyFace(p3) ||
                scene.bendTouchesAnyFace(p4))
            ) {
              segOk = false;
            }
            // Reject if any stepped segment introduces a coincident overlap with a non-cluster route.
            if (segOk) {
              const midRect: PositionProps = {
                x: Math.min(p2.x, p3.x) - 1,
                y: Math.min(p2.y, p3.y) - 1,
                width: Math.abs(p3.x - p2.x) + 2,
                height: Math.abs(p3.y - p2.y) + 2,
              };
              otherSegTree.forEachIntersectingBounds(
                midRect.x,
                midRect.y,
                midRect.x + midRect.width,
                midRect.y + midRect.height,
                (oSeg) => {
                  if (
                    oSeg.axis === axis &&
                    Math.abs(axisOrthMin(oSeg.from, axis) - targetTrack) <= 2
                  ) {
                    segOk = false;
                  }
                },
              );
            }
            if (!segOk) {
              allValid = false;
              break;
            }

            newPts = [
              ...pts.slice(0, c.segIndex + 1),
              p1,
              p2,
              p3,
              p4,
              ...pts.slice(c.segIndex + 1),
            ];
            newSegIdx = c.segIndex + 2;
          }

          // Check label centered cleanly at the midpoint of the fanned middle segment.
          const labelCenter = (sLo + sHi) * 0.5;
          const labelRect = centeredLabelRect(axis, labelCenter, targetTrack, c.size);
          if (scene.hasObstacleInRect(labelRect, c.fromEnt, c.toEnt)) {
            allValid = false;
            break;
          }
          let hitOther = false;
          for (const occ of otherLabelRects) {
            if (rectsStrictlyOverlap(labelRect, occ, LABEL_PADDING_PX)) {
              hitOther = true;
              break;
            }
          }
          if (!hitOther) {
            const padLab: PositionProps = {
              x: labelRect.x - 2,
              y: labelRect.y - 2,
              width: labelRect.width + 4,
              height: labelRect.height + 4,
            };
            otherSegTree.forEachIntersectingBounds(
              padLab.x,
              padLab.y,
              padLab.x + padLab.width,
              padLab.y + padLab.height,
              (oSeg) => {
                if (segmentPiercesRectStrict(oSeg.from, oSeg.to, padLab)) {
                  hitOther = true;
                }
              },
            );
          }
          if (hitOther) {
            allValid = false;
            break;
          }

          proposedRoutes.push(newPts);
          proposedLabels.push({
            routeIndex: c.routeIndex,
            rect: labelRect,
            state: 'on-line',
            segmentIndex: newSegIdx,
            displaced: Math.abs(targetTrack - c.track) > 1,
            collisions: { entity: 0, line: 0, label: 0 },
          });
        }

        if (allValid) {
          for (let k = 0; k < m; k += 1) {
            outRoutes[cluster[k].routeIndex] = proposedRoutes[k];
            outLabels[cluster[k].labelIdx] = proposedLabels[k];
            if (proposedLabels[k].displaced) {
              displacedCount += 1;
            }
          }
          break;
        }
      }
    }
  }

  return { routes: outRoutes, labels: outLabels, displacedCount };
}
