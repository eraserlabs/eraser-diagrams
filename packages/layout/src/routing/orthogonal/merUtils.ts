import type { Axis, AxisSpan, PositionProps } from '../../types.js';
import { ORTHOGONAL_EPSILON, type RoutingScene } from './scene.js';

export interface MaximalEmptyRect {
  readonly id: number;
  readonly axis: Axis;
  readonly travel: AxisSpan;
  readonly cross: AxisSpan;
  readonly rect: PositionProps;
  /** -1 for global free space; >= 0 for a container-interior MER clipped to that container. */
  readonly containerIndex: number;
  readonly lowIsWall: boolean;
  readonly highIsWall: boolean;
}

interface RawObstacleSpan {
  readonly t0: number;
  readonly t1: number;
  readonly c0: number;
  readonly c1: number;
}

function clipRect(a: PositionProps, b: PositionProps): PositionProps | undefined {
  const x0 = Math.max(a.x, b.x);
  const y0 = Math.max(a.y, b.y);
  const x1 = Math.min(a.x + a.width, b.x + b.width);
  const y1 = Math.min(a.y + a.height, b.y + b.height);
  if (x1 <= x0 + ORTHOGONAL_EPSILON || y1 <= y0 + ORTHOGONAL_EPSILON) {
    return undefined;
  }
  return { x: x0, y: y0, width: x1 - x0, height: y1 - y0 };
}

function binarySearchIndex(sorted: readonly number[], value: number): number {
  let lo = 0;
  let hi = sorted.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const v = sorted[mid];
    if (v < value) {
      lo = mid + 1;
    } else if (v > value) {
      hi = mid - 1;
    } else {
      return mid;
    }
  }
  return lo;
}

/**
 * Extract all obstacle-free Maximal Empty Rectangles (MERs) along both X and Y axes
 * for global free space AND each container's interior (keeping inside-group and
 * outside-group free spaces cleanly represented without partitioning or slivers!).
 *
 * When `roiBounds` is supplied (e.g. during incremental live drag), clips BOTH the global
 * sweep and container sweeps to `roiBounds` using only obstacles intersecting `roiBounds`.
 */
export function extractMaximalEmptyRects(
  scene: RoutingScene,
  roiBounds?: PositionProps,
): {
  readonly xRects: readonly MaximalEmptyRect[];
  readonly yRects: readonly MaximalEmptyRect[];
  readonly all: readonly MaximalEmptyRect[];
} {
  const xRects: MaximalEmptyRect[] = [];
  const yRects: MaximalEmptyRect[] = [];
  let nextId = 0;

  const pushMer = (
    target: MaximalEmptyRect[],
    axis: Axis,
    t0: number,
    t1: number,
    c0: number,
    c1: number,
    containerIndex: number,
    lowIsWall: boolean,
    highIsWall: boolean,
  ): void => {
    if (t1 - t0 <= ORTHOGONAL_EPSILON || c1 - c0 <= ORTHOGONAL_EPSILON) {
      return;
    }
    const rect: PositionProps =
      axis === 'x'
        ? { x: t0, y: c0, width: t1 - t0, height: c1 - c0 }
        : { x: c0, y: t0, width: c1 - c0, height: t1 - t0 };
    target.push({
      id: nextId++,
      axis,
      travel: [t0, t1],
      cross: [c0, c1],
      rect,
      containerIndex,
      lowIsWall,
      highIsWall,
    });
  };

  // 1) Global free-space MERs (clipped to roiBounds when supplied for incremental drag!).
  const globalRegion = roiBounds
    ? (clipRect(scene.bounds, roiBounds) ?? scene.bounds)
    : scene.bounds;
  const globalObs = roiBounds ? scene.obstaclesInRect(globalRegion) : scene.obstacles;
  sweepMersForRegion(globalRegion, globalObs, 'x', -1, xRects, pushMer);
  sweepMersForRegion(globalRegion, globalObs, 'y', -1, yRects, pushMer);

  // 2) Container-interior MERs (clipped to each container's bounds, using only obstacles inside it).
  for (const containerIndex of scene.containers) {
    const cEnt = scene.entities[containerIndex];
    if (cEnt.width <= 4 || cEnt.height <= 4) {
      continue;
    }
    if (roiBounds) {
      if (
        cEnt.x + cEnt.width < roiBounds.x ||
        cEnt.x > roiBounds.x + roiBounds.width ||
        cEnt.y + cEnt.height < roiBounds.y ||
        cEnt.y > roiBounds.y + roiBounds.height
      ) {
        continue;
      }
    }
    const innerObs = scene.obstaclesInRect(cEnt);
    if (innerObs.length === 0) {
      pushMer(
        xRects,
        'x',
        cEnt.x,
        cEnt.x + cEnt.width,
        cEnt.y,
        cEnt.y + cEnt.height,
        containerIndex,
        true,
        true,
      );
      pushMer(
        yRects,
        'y',
        cEnt.y,
        cEnt.y + cEnt.height,
        cEnt.x,
        cEnt.x + cEnt.width,
        containerIndex,
        true,
        true,
      );
      continue;
    }
    sweepMersForRegion(cEnt, innerObs, 'x', containerIndex, xRects, pushMer);
    sweepMersForRegion(cEnt, innerObs, 'y', containerIndex, yRects, pushMer);
  }

  // Assign contiguous IDs without cloning MER objects.
  const all: MaximalEmptyRect[] = new Array(xRects.length + yRects.length);
  for (let i = 0; i < xRects.length; i += 1) {
    (xRects[i] as { id: number }).id = i;
    all[i] = xRects[i];
  }
  const offset = xRects.length;
  for (let i = 0; i < yRects.length; i += 1) {
    (yRects[i] as { id: number }).id = offset + i;
    all[offset + i] = yRects[i];
  }
  return { xRects, yRects, all };
}

function sweepMersForRegion(
  region: PositionProps,
  obstacles: readonly PositionProps[],
  axis: Axis,
  containerIndex: number,
  out: MaximalEmptyRect[],
  pushMer: (
    target: MaximalEmptyRect[],
    axis: Axis,
    t0: number,
    t1: number,
    c0: number,
    c1: number,
    containerIndex: number,
    lowIsWall: boolean,
    highIsWall: boolean,
  ) => void,
): void {
  const isX = axis === 'x';
  const tMin = isX ? region.x : region.y;
  const tMax = tMin + (isX ? region.width : region.height);
  const cMin = isX ? region.y : region.x;
  const cMax = cMin + (isX ? region.height : region.width);

  const rawCuts: number[] = [tMin, tMax];
  const obsSpans: RawObstacleSpan[] = [];
  for (let i = 0; i < obstacles.length; i += 1) {
    const o = obstacles[i];
    const ot0 = Math.max(tMin, isX ? o.x : o.y);
    const ot1 = Math.min(tMax, isX ? o.x + o.width : o.y + o.height);
    const oc0 = Math.max(cMin, isX ? o.y : o.x);
    const oc1 = Math.min(cMax, isX ? o.y + o.height : o.x + o.width);
    if (ot1 <= ot0 + ORTHOGONAL_EPSILON || oc1 <= oc0 + ORTHOGONAL_EPSILON) {
      continue;
    }
    rawCuts.push(ot0, ot1);
    obsSpans.push({ t0: ot0, t1: ot1, c0: oc0, c1: oc1 });
  }

  rawCuts.sort((a, b) => a - b);
  const cuts: number[] = [rawCuts[0]];
  for (let i = 1; i < rawCuts.length; i += 1) {
    if (rawCuts[i] > cuts[cuts.length - 1] + ORTHOGONAL_EPSILON) {
      cuts.push(rawCuts[i]);
    }
  }
  const slabCount = cuts.length - 1;
  if (slabCount <= 0) {
    return;
  }

  // Indexed event buckets (no Map hashing or active.indexOf/splice churn!).
  const starts: (RawObstacleSpan[] | undefined)[] = new Array(slabCount + 1);
  const ends: (RawObstacleSpan[] | undefined)[] = new Array(slabCount + 1);
  for (let i = 0; i < obsSpans.length; i += 1) {
    const o = obsSpans[i];
    const sIdx = binarySearchIndex(cuts, o.t0);
    const eIdx = binarySearchIndex(cuts, o.t1);
    if (sIdx < slabCount) {
      const sb = starts[sIdx];
      if (sb) {
        sb.push(o);
      } else {
        starts[sIdx] = [o];
      }
    }
    if (eIdx < slabCount) {
      const eb = ends[eIdx];
      if (eb) {
        eb.push(o);
      } else {
        ends[eIdx] = [o];
      }
    }
  }

  let active: RawObstacleSpan[] = [];
  // Flat per-slab free intervals stored as [lo0, hi0, lo1, hi1, ...] Float64Array / number[] to avoid tuple allocations.
  const slabFree: number[][] = new Array(slabCount);

  for (let i = 0; i < slabCount; i += 1) {
    const retiring = ends[i];
    if (retiring && active.length > 0) {
      const nextActive: RawObstacleSpan[] = [];
      for (let a = 0; a < active.length; a += 1) {
        const cur = active[a];
        let drop = false;
        for (let r = 0; r < retiring.length; r += 1) {
          if (cur === retiring[r]) {
            drop = true;
            break;
          }
        }
        if (!drop) {
          nextActive.push(cur);
        }
      }
      active = nextActive;
    }
    const entering = starts[i];
    if (entering) {
      // Binary-insert each entering obstacle into already-sorted `active` (avoids re-sorting whole array per slab!).
      for (let e = 0; e < entering.length; e += 1) {
        const item = entering[e];
        let lo = 0;
        let hi = active.length;
        while (lo < hi) {
          const mid = (lo + hi) >>> 1;
          const a = active[mid];
          if (a.c0 < item.c0 || (a.c0 === item.c0 && a.c1 < item.c1)) {
            lo = mid + 1;
          } else {
            hi = mid;
          }
        }
        active.splice(lo, 0, item);
      }
    }

    const free: number[] = [];
    let cursor = cMin;
    for (let a = 0; a < active.length; a += 1) {
      const o = active[a];
      if (o.c0 > cursor + ORTHOGONAL_EPSILON) {
        free.push(cursor, o.c0);
      }
      if (o.c1 > cursor) {
        cursor = o.c1;
      }
    }
    if (cursor < cMax - ORTHOGONAL_EPSILON) {
      free.push(cursor, cMax);
    }
    slabFree[i] = free;
  }

  // Returns: 0 = not contained, 1 = strictly wider interval contains [lo, hi], 2 = exact [lo, hi] match.
  const slabCheck = (slabIdx: number, lo: number, hi: number): 0 | 1 | 2 => {
    const ivs = slabFree[slabIdx];
    const len = ivs.length;
    for (let k = 0; k < len; k += 2) {
      const ivLo = ivs[k];
      if (ivLo > lo + ORTHOGONAL_EPSILON) {
        return 0;
      }
      const ivHi = ivs[k + 1];
      if (ivHi >= hi - ORTHOGONAL_EPSILON) {
        return ivLo >= lo - ORTHOGONAL_EPSILON && ivHi <= hi + ORTHOGONAL_EPSILON ? 2 : 1;
      }
    }
    return 0;
  };

  const isContainer = containerIndex >= 0;

  // Extend each unique free cross-interval maximally left and right across adjacent slabs.
  // Because any earlier slab s in [left, i - 1] with exact [c0, c1] already emitted this exact MER,
  // checking `status === 2` during the leftward scan eliminates 100% of duplicates with zero Set/string allocs!
  for (let i = 0; i < slabCount; i += 1) {
    const ivs = slabFree[i];
    for (let k = 0; k < ivs.length; k += 2) {
      const c0 = ivs[k];
      const c1 = ivs[k + 1];
      let left = i;
      let duplicate = false;
      while (left > 0) {
        const status = slabCheck(left - 1, c0, c1);
        if (status === 0) {
          break;
        }
        if (status === 2) {
          duplicate = true;
          break;
        }
        left -= 1;
      }
      if (duplicate) {
        continue;
      }
      let right = i;
      while (right + 1 < slabCount && slabCheck(right + 1, c0, c1) !== 0) {
        right += 1;
      }
      const lowIsWall = isContainer || c0 > cMin + ORTHOGONAL_EPSILON;
      const highIsWall = isContainer || c1 < cMax - ORTHOGONAL_EPSILON;
      pushMer(
        out,
        axis,
        cuts[left],
        cuts[right + 1],
        c0,
        c1,
        containerIndex,
        lowIsWall,
        highIsWall,
      );
    }
  }
}
