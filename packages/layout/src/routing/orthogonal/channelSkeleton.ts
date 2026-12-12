import { OPPOSITE_DIRECTION } from '../../directionUtils.js';
import { clamp, intersectPositiveSpans, midpoint } from '../../rangeUtils.js';
import type { Axis, AxisSpan, Direction, PositionProps, XYPoint } from '../../types.js';
import {
  isPointEndpoint,
  portRangeUsableSpan,
  type EntityRouteEndpoint,
  type RouteEndpoint,
} from '../contract.js';
import {
  axisPoint,
  faceCrossSpan,
  faceNormalAxis,
  facePlane,
  outwardSign,
  terminalFacePlane,
} from '../geometry.js';
import { simplifyOrthogonalPoints } from './ordering.js';
import { ORTHOGONAL_EPSILON, type RoutingScene } from './scene.js';
import type {
  FamilyPlan,
  FrontendSearchResult,
  RoutingGraphWorld,
  OrthogonalRoutingRequest,
  RepairPenalties,
  RouteTopology,
  TopologySearcher,
} from './types.js';
import { extractMaximalEmptyRects } from './merUtils.js';

const BEND_COST = 72;
const EXTRA_BEND_COST = 68;
const U_TURN_PENALTY = 40;
const CONTAINER_MARGIN_TURN_COST = 28;
const CROSSING_COST = 165;
const TURN_VERTEX_COST = 24;
const CONTAINER_CROSSING_COST = 22;
const WALL_OFFSET_RAIL_PX = 24;
const MIN_RAIL_MER_WIDTH_PX = 76;
const NO_LABEL_HOST_PENALTY = 55;
const ALT_FACE_PENALTY = 36;
const MAX_EXPANSIONS = 30_000;

interface RawRail {
  readonly axis: Axis;
  track: number;
  readonly t0: number;
  readonly t1: number;
  readonly clearLow: number;
  readonly clearHigh: number;
  readonly containerIndex: number;
  readonly pinned: boolean;
  readonly isWallOffset?: boolean;
}

interface MergedRail {
  readonly axis: Axis;
  readonly track: number;
  readonly t0: number;
  readonly t1: number;
  readonly clearLow: number;
  readonly clearHigh: number;
  readonly containerIndex: number;
  readonly pinned: boolean;
  readonly sources: readonly RawRail[];
}

interface FaceAttachNode {
  readonly vertexId: number;
  readonly outDir: 0 | 1 | 2 | 3;
  readonly track: number;
  readonly interval: AxisSpan;
  readonly centerPenalty: number;
  readonly pinned: boolean;
}

/** Reusable zero-allocation A* & occupancy scratch buffers attached to a ChannelSkeletonWorld. */
interface SkeletonScratch {
  stamp: number;
  allowedStamp: number;
  readonly bestCost: Float64Array;
  readonly bestCostStamp: Int32Array;
  readonly goalStamp: Int32Array;
  readonly goalArriveDir: Int8Array;
  readonly goalExtraCost: Float64Array;
  readonly goalFace: (Direction | undefined)[];
  readonly goalInterval: (AxisSpan | undefined)[];
  readonly allowedContStamp: Int32Array;
  // Flat typed-array state pool (resized dynamically if needed).
  stCap: number;
  stVert: Int32Array;
  stDir: Uint8Array;
  stPrevAxisDir: Uint8Array;
  stHost: Uint8Array;
  stBends: Int16Array;
  stRunLen: Float64Array;
  stCost: Float64Array;
  stEdge: Int32Array;
  stParent: Int32Array;
  stStartCand: Int16Array;
  // Inline binary min-heap storage.
  heapCap: number;
  heapPrio: Float64Array;
  heapState: Int32Array;
  // Reusable batch & reroute occupancy/history arrays.
  readonly occEdge: Int32Array;
  readonly occVertH: Int32Array;
  readonly occVertV: Int32Array;
  readonly occVertTurn: Int32Array;
  readonly histEdge: Float64Array;
  readonly histVert: Float64Array;
  readonly zeroHistEdge: Float64Array;
  readonly zeroHistVert: Float64Array;
}

export interface ChannelSkeletonWorld extends RoutingGraphWorld {
  readonly isRoi?: boolean;
  readonly vertexCount: number;
  readonly edgeCount: number;
  readonly hEdgeCount: number;
  // Vertex SoA storage (zero per-vertex objects or tiny Int32Arrays!).
  readonly vertX: Float64Array;
  readonly vertY: Float64Array;
  /** Outgoing directed half-edges: [vid*4 + E=0, S=1, W=2, N=3] -> edge index or -1. */
  readonly vertDirs: Int32Array;
  readonly vertIsTerminalFace: Uint8Array;
  readonly vertTerminalEntity: Int32Array;
  // Edge SoA storage (with lazy clearWidth/narrowPenalty & lazy enclosingContainer).
  /** 0 = 'x', 1 = 'y'. */
  readonly edgeAxis: Uint8Array;
  readonly edgeU: Int32Array;
  readonly edgeV: Int32Array;
  readonly edgeTrack: Float64Array;
  readonly edgeLo: Float64Array;
  readonly edgeHi: Float64Array;
  readonly edgeLength: Float64Array;
  /** Negative sentinel (-1) when pinned-only edge clearance hasn't been lazily resolved yet. */
  readonly edgeClearWidth: Float64Array;
  readonly edgeStraightRunLen: Float64Array;
  readonly edgeNarrowPenalty: Float64Array;
  readonly edgeWallHalfCap: Float64Array;
  readonly edgeTitlePenalty: Float64Array;
  /** -2 = unresolved lazy sentinel, -1 = exterior, >= 0 = deepest container entity index. */
  readonly edgeEnclosingContainer: Int32Array;
  readonly edgeTerminalEntity: Int32Array;
  readonly edgeCrossedContainers: readonly (readonly number[] | undefined)[];
  readonly faceAttachments: ReadonlyMap<string, readonly FaceAttachNode[]>;
  readonly pointVertexByKey: ReadonlyMap<number, number>;
  /** Adopted incumbent static occupancy on vertices & edges. */
  readonly adoptedVertH: Int32Array;
  readonly adoptedVertV: Int32Array;
  readonly adoptedEdgeOcc: Int32Array;
  readonly scratch: SkeletonScratch;
}

const DIR_FROM_FACE: Readonly<Record<Direction, 0 | 1 | 2 | 3>> = {
  right: 0,
  down: 1,
  left: 2,
  up: 3,
};

const ALL_FACES: readonly Direction[] = ['right', 'down', 'left', 'up'];

function oppositeDir(dir: number): 0 | 1 | 2 | 3 {
  return ((dir + 2) & 3) as 0 | 1 | 2 | 3;
}

function coordKey(x: number, y: number): number {
  return (Math.round(x * 10) + 5_000_000) * 10_000_000 + (Math.round(y * 10) + 5_000_000);
}

function faceKey(entityIndex: number, face: Direction, inward: boolean): string {
  return `${entityIndex}:${face}:${inward ? 1 : 0}`;
}

function createSkeletonScratch(
  vertexCount: number,
  edgeCount: number,
  entityCount: number,
): SkeletonScratch {
  const initSt = Math.max(512, Math.min(4096, vertexCount * 2));
  const initHeap = initSt;
  return {
    stamp: 0,
    allowedStamp: 0,
    bestCost: new Float64Array(vertexCount * 10),
    bestCostStamp: new Int32Array(vertexCount * 10),
    goalStamp: new Int32Array(vertexCount),
    goalArriveDir: new Int8Array(vertexCount),
    goalExtraCost: new Float64Array(vertexCount),
    goalFace: new Array(vertexCount),
    goalInterval: new Array(vertexCount),
    allowedContStamp: new Int32Array(entityCount),
    stCap: initSt,
    stVert: new Int32Array(initSt),
    stDir: new Uint8Array(initSt),
    stPrevAxisDir: new Uint8Array(initSt),
    stHost: new Uint8Array(initSt),
    stBends: new Int16Array(initSt),
    stRunLen: new Float64Array(initSt),
    stCost: new Float64Array(initSt),
    stEdge: new Int32Array(initSt),
    stParent: new Int32Array(initSt),
    stStartCand: new Int16Array(initSt),
    heapCap: initHeap,
    heapPrio: new Float64Array(initHeap),
    heapState: new Int32Array(initHeap),
    occEdge: new Int32Array(edgeCount),
    occVertH: new Int32Array(vertexCount),
    occVertV: new Int32Array(vertexCount),
    occVertTurn: new Int32Array(vertexCount),
    histEdge: new Float64Array(edgeCount),
    histVert: new Float64Array(vertexCount),
    zeroHistEdge: new Float64Array(edgeCount),
    zeroHistVert: new Float64Array(vertexCount),
  };
}

function growStatePool(s: SkeletonScratch): void {
  const next = s.stCap * 2;
  const growI32 = (a: Int32Array): Int32Array => {
    const b = new Int32Array(next);
    b.set(a);
    return b;
  };
  const growU8 = (a: Uint8Array): Uint8Array => {
    const b = new Uint8Array(next);
    b.set(a);
    return b;
  };
  const growI16 = (a: Int16Array): Int16Array => {
    const b = new Int16Array(next);
    b.set(a);
    return b;
  };
  const growF64 = (a: Float64Array): Float64Array => {
    const b = new Float64Array(next);
    b.set(a);
    return b;
  };
  s.stVert = growI32(s.stVert);
  s.stDir = growU8(s.stDir);
  s.stPrevAxisDir = growU8(s.stPrevAxisDir);
  s.stHost = growU8(s.stHost);
  s.stBends = growI16(s.stBends);
  s.stRunLen = growF64(s.stRunLen);
  s.stCost = growF64(s.stCost);
  s.stEdge = growI32(s.stEdge);
  s.stParent = growI32(s.stParent);
  s.stStartCand = growI16(s.stStartCand);
  s.stCap = next;
}

function growHeap(s: SkeletonScratch): void {
  const next = s.heapCap * 2;
  const p = new Float64Array(next);
  p.set(s.heapPrio);
  const st = new Int32Array(next);
  st.set(s.heapState);
  s.heapPrio = p;
  s.heapState = st;
  s.heapCap = next;
}

function ensureEdgeClearance(world: ChannelSkeletonWorld, scene: RoutingScene, eid: number): void {
  if (world.edgeClearWidth[eid] >= 0) {
    return;
  }
  const u = world.edgeU[eid];
  const v = world.edgeV[eid];
  const termEntU = world.vertTerminalEntity[u];
  const termEntV = world.vertTerminalEntity[v];
  const cb = scene.clearTrackBounds(
    world.edgeAxis[eid] === 0 ? 'x' : 'y',
    world.edgeLo[eid],
    world.edgeHi[eid],
    world.edgeTrack[eid],
    termEntU,
    termEntV,
    true,
  );
  const clearWidth = cb ? Math.max(1, cb.containerUpper - cb.containerLower) : 48;
  const wallHalf = world.edgeWallHalfCap[eid];
  const halfClear = Math.min(clearWidth * 0.5, wallHalf);
  const effClear = Math.max(1, Math.min(clearWidth, halfClear * 2));
  const len = world.edgeLength[eid];
  const isTerminalEdge = termEntU >= 0 || termEntV >= 0;
  const narrowPerPx =
    !isTerminalEdge && halfClear < 22
      ? ((22 - halfClear) / 22) ** 2 * (halfClear < 8 ? 5.0 : halfClear < 14 ? 2.5 : 1.0)
      : 0;
  const opennessCost =
    !isTerminalEdge && effClear < 96 ? ((96 - effClear) / 96) * Math.min(len, 120) * 0.14 : 0;
  world.edgeClearWidth[eid] = effClear;
  world.edgeNarrowPenalty[eid] = narrowPerPx * Math.min(len, 160) + opennessCost;
}

function getEdgeEnclosingContainer(
  world: ChannelSkeletonWorld,
  scene: RoutingScene,
  eid: number,
): number {
  let ec = world.edgeEnclosingContainer[eid];
  if (ec === -2) {
    const mid = (world.edgeLo[eid] + world.edgeHi[eid]) * 0.5;
    const isX = world.edgeAxis[eid] === 0;
    ec = scene.deepestContainerAtPoint(
      isX ? mid : world.edgeTrack[eid],
      isX ? world.edgeTrack[eid] : mid,
    );
    world.edgeEnclosingContainer[eid] = ec;
  }
  return ec;
}

function rectsOverlap(a: PositionProps, b: PositionProps): boolean {
  return (
    a.x <= b.x + b.width && a.x + a.width >= b.x && a.y <= b.y + b.height && a.y + a.height >= b.y
  );
}

/**
 * Architecture 1: MER-Derived Channel Skeleton (Sparse OVG) + PathFinder Negotiated Congestion.
 *
 * Replaces disjoint corridor partitioning with a sparse planar graph whose lines are the
 * centerlines of global & container-interior Maximal Empty Rectangles, 24px wall-clearance
 * rails for wide rooms, face visibility-interval rays, opposing-face overlap rays, and
 * family spine rails. Search runs O(1)-crossing-aware scalar A* with PathFinder rip-up!
 */
export const channelSkeletonSearcher: TopologySearcher<ChannelSkeletonWorld> = {
  build(
    scene: RoutingScene,
    requests: readonly OrthogonalRoutingRequest[],
    families: FamilyPlan,
    buildOptions?: { readonly allowFaceFlexibility?: boolean; readonly disableRoi?: boolean },
  ): ChannelSkeletonWorld {
    const started = performance.now();
    const allowAltFacesBuild = buildOptions?.allowFaceFlexibility === true;

    // During incremental live drags with adopted incumbents, build the skeleton strictly
    // inside a padded ROI around active endpoints + their enclosing containers. `execute.ts`
    // automatically falls back to `disableRoi: true` if any active route cannot reach its goal!
    let roiBounds: PositionProps | undefined;
    let activeReqCount = 0;
    for (let i = 0; i < requests.length; i += 1) {
      if (!requests[i].adoptedPoints) {
        activeReqCount += 1;
      }
    }
    if (
      !buildOptions?.disableRoi &&
      scene.adoptedSegments.length > 0 &&
      activeReqCount > 0 &&
      requests.length >= 6 &&
      activeReqCount <= requests.length * 0.6
    ) {
      let minX = Infinity;
      let maxX = -Infinity;
      let minY = Infinity;
      let maxY = -Infinity;
      const includeRect = (x0: number, y0: number, x1: number, y1: number): void => {
        if (x0 < minX) {
          minX = x0;
        }
        if (x1 > maxX) {
          maxX = x1;
        }
        if (y0 < minY) {
          minY = y0;
        }
        if (y1 > maxY) {
          maxY = y1;
        }
      };
      for (let i = 0; i < requests.length; i += 1) {
        const req = requests[i];
        if (req.adoptedPoints) {
          continue;
        }
        for (let s = 0; s < 2; s += 1) {
          const ep = s === 0 ? req.from : req.to;
          if (isPointEndpoint(ep)) {
            includeRect(ep.x, ep.y, ep.x, ep.y);
          } else {
            const e = scene.entities[ep.entityIndex];
            if (e) {
              includeRect(e.x, e.y, e.x + e.width, e.y + e.height);
              // Include direct & ancestor containers so inter-group exits stay inside the ROI.
              let anc = scene.parentIndex[ep.entityIndex];
              let guard = 0;
              while (anc >= 0 && guard < 8) {
                const c = scene.entities[anc];
                if (c) {
                  includeRect(c.x, c.y, c.x + c.width, c.y + c.height);
                }
                anc = scene.parentIndex[anc];
                guard += 1;
              }
            }
          }
        }
      }
      if (minX <= maxX) {
        const span = Math.max(maxX - minX, maxY - minY);
        const pad = Math.max(260, Math.min(480, span * 0.35));
        const rx0 = Math.max(scene.bounds.x, minX - pad);
        const ry0 = Math.max(scene.bounds.y, minY - pad);
        const rx1 = Math.min(scene.bounds.x + scene.bounds.width, maxX + pad);
        const ry1 = Math.min(scene.bounds.y + scene.bounds.height, maxY + pad);
        const roiArea = (rx1 - rx0) * (ry1 - ry0);
        const fullArea = Math.max(1, scene.bounds.width * scene.bounds.height);
        if (roiArea < fullArea * 0.78) {
          roiBounds = { x: rx0, y: ry0, width: rx1 - rx0, height: ry1 - ry0 };
        }
      }
    }
    const mers = extractMaximalEmptyRects(scene, roiBounds);

    // Collect container border coordinates per axis so non-pinned rails never sit flush on a group wall!
    const containerWallsX: number[] = [];
    const containerWallsY: number[] = [];
    for (let i = 0; i < scene.containers.length; i += 1) {
      const c = scene.entities[scene.containers[i]];
      if (roiBounds && !rectsOverlap(c, roiBounds)) {
        continue;
      }
      containerWallsX.push(c.x, c.x + c.width);
      containerWallsY.push(c.y, c.y + c.height);
    }
    const nudgeOffContainerWall = (axis: Axis, track: number, lo: number, hi: number): number => {
      const walls = axis === 'x' ? containerWallsY : containerWallsX;
      let t = track;
      for (let i = 0; i < walls.length; i += 1) {
        const w = walls[i];
        if (Math.abs(t - w) < 4) {
          const up = w + 5;
          const down = w - 5;
          if (up <= hi - 2 && down >= lo + 2) {
            t = t >= w ? up : down;
          } else if (up <= hi - 1) {
            t = up;
          } else if (down >= lo + 1) {
            t = down;
          }
        }
      }
      const m = Math.min(1, (hi - lo) * 0.25);
      return clamp(t, lo + m, hi - m);
    };

    const rawRails: RawRail[] = [];
    const wallRayCache = new Map<number, number>();
    const cachedRayDist = (axis: Axis, coord: number, track: number, dir: Direction): number => {
      const dirBit = dir === 'left' ? 0 : dir === 'right' ? 1 : dir === 'up' ? 2 : 3;
      const x = axis === 'x' ? coord : track;
      const y = axis === 'x' ? track : coord;
      const key = coordKey(x, y) * 4 + dirBit;
      const hit = wallRayCache.get(key);
      if (hit !== undefined) {
        return hit;
      }
      const d = scene.rayDistance({ x, y }, dir, -1, -1);
      wallRayCache.set(key, d);
      return d;
    };

    // 1) MER centerlines + 24px clearance rails for wide wall-backed rooms.
    for (let mi = 0; mi < mers.all.length; mi += 1) {
      const mer = mers.all[mi];
      const c0 = mer.cross[0];
      const c1 = mer.cross[1];
      const w = c1 - c0;
      const mid = nudgeOffContainerWall(mer.axis, (c0 + c1) * 0.5, c0, c1);
      rawRails.push({
        axis: mer.axis,
        track: mid,
        t0: mer.travel[0],
        t1: mer.travel[1],
        clearLow: c0,
        clearHigh: c1,
        containerIndex: mer.containerIndex,
        pinned: false,
      });
      if (mer.containerIndex < 0 && w >= MIN_RAIL_MER_WIDTH_PX) {
        const pushExtendedWallOffset = (rawTrack: number): void => {
          const track = nudgeOffContainerWall(mer.axis, rawTrack, c0, c1);
          const negDir: Direction = mer.axis === 'x' ? 'left' : 'up';
          const posDir: Direction = mer.axis === 'x' ? 'right' : 'down';
          const dNeg = cachedRayDist(mer.axis, mer.travel[0], track, negDir);
          const dPos = cachedRayDist(mer.axis, mer.travel[1], track, posDir);
          const extNeg = dNeg > 8 ? Math.min(96, dNeg - 4) : 0;
          const extPos = dPos > 8 ? Math.min(96, dPos - 4) : 0;
          rawRails.push({
            axis: mer.axis,
            track,
            t0: mer.travel[0] - extNeg,
            t1: mer.travel[1] + extPos,
            clearLow: c0,
            clearHigh: c1,
            containerIndex: mer.containerIndex,
            pinned: false,
            isWallOffset: true,
          });
        };
        if (mer.lowIsWall) {
          pushExtendedWallOffset(c0 + WALL_OFFSET_RAIL_PX);
        }
        if (mer.highIsWall) {
          pushExtendedWallOffset(c1 - WALL_OFFSET_RAIL_PX);
        }
      }
    }

    // 2) Inter-group open-channel centerline rails for adjacent non-overlapping containers.
    if (scene.containers.length >= 2) {
      const activeContainers: number[] = [];
      for (let i = 0; i < scene.containers.length; i += 1) {
        const cid = scene.containers[i];
        if (!roiBounds || rectsOverlap(scene.entities[cid], roiBounds)) {
          activeContainers.push(cid);
        }
      }
      for (let i = 0; i < activeContainers.length; i += 1) {
        const cA = scene.entities[activeContainers[i]];
        for (let j = i + 1; j < activeContainers.length; j += 1) {
          const cB = scene.entities[activeContainers[j]];
          const ovY = Math.min(cA.y + cA.height, cB.y + cB.height) - Math.max(cA.y, cB.y);
          if (ovY > 8) {
            const left = cA.x + cA.width <= cB.x ? cA : cB.x + cB.width <= cA.x ? cB : undefined;
            const right = left === cA ? cB : left === cB ? cA : undefined;
            if (left && right) {
              const gapLo = left.x + left.width;
              const gapHi = right.x;
              const gap = gapHi - gapLo;
              if (gap >= 16 && gap <= 140) {
                const track = (gapLo + gapHi) * 0.5;
                const t0 = Math.min(left.y, right.y);
                const t1 = Math.max(left.y + left.height, right.y + right.height);
                for (const seg of splitRailAroundObstacles(scene, 'y', track, t0, t1)) {
                  rawRails.push({
                    axis: 'y',
                    track,
                    t0: seg[0],
                    t1: seg[1],
                    clearLow: gapLo,
                    clearHigh: gapHi,
                    containerIndex: -1,
                    pinned: false,
                    isWallOffset: true,
                  });
                }
              }
            }
          }
          const ovX = Math.min(cA.x + cA.width, cB.x + cB.width) - Math.max(cA.x, cB.x);
          if (ovX > 8) {
            const top = cA.y + cA.height <= cB.y ? cA : cB.y + cB.height <= cA.y ? cB : undefined;
            const bot = top === cA ? cB : top === cB ? cA : undefined;
            if (top && bot) {
              const gapLo = top.y + top.height;
              const gapHi = bot.y;
              const gap = gapHi - gapLo;
              if (gap >= 16 && gap <= 140) {
                const track = (gapLo + gapHi) * 0.5;
                const t0 = Math.min(top.x, bot.x);
                const t1 = Math.max(top.x + top.width, bot.x + bot.width);
                for (const seg of splitRailAroundObstacles(scene, 'x', track, t0, t1)) {
                  rawRails.push({
                    axis: 'x',
                    track,
                    t0: seg[0],
                    t1: seg[1],
                    clearLow: gapLo,
                    clearHigh: gapHi,
                    containerIndex: -1,
                    pinned: false,
                    isWallOffset: true,
                  });
                }
              }
            }
          }
        }
      }
    }

    // 2b) Family spine rails (centered in the physical gap between fan anchor & targets).
    for (const group of families.groups) {
      if (!group.spineAxis || !group.spineBand || !group.spineTravel) {
        continue;
      }
      if (roiBounds) {
        let hasActiveMember = false;
        for (let k = 0; k < group.routeIndexes.length; k += 1) {
          if (!requests[group.routeIndexes[k]]?.adoptedPoints) {
            hasActiveMember = true;
            break;
          }
        }
        if (!hasActiveMember) {
          continue;
        }
      }
      const track = midpoint(group.spineBand);
      const t0 = Math.max(
        group.spineAxis === 'x' ? scene.bounds.x : scene.bounds.y,
        group.spineTravel[0] - 24,
      );
      const t1 = Math.min(
        group.spineAxis === 'x'
          ? scene.bounds.x + scene.bounds.width
          : scene.bounds.y + scene.bounds.height,
        group.spineTravel[1] + 24,
      );
      for (const seg of splitRailAroundObstacles(scene, group.spineAxis, track, t0, t1)) {
        rawRails.push({
          axis: group.spineAxis,
          track,
          t0: seg[0],
          t1: seg[1],
          clearLow: group.spineBand[0],
          clearHigh: group.spineBand[1],
          containerIndex: -1,
          pinned: false,
        });
      }
    }

    // 3) Face visibility-interval rays, authored pins, opposing-face overlap rays, and point endpoints.
    interface PendingFaceAttach {
      readonly key: string;
      readonly entityIndex: number;
      readonly face: Direction;
      readonly inward: boolean;
      readonly plane: number;
      readonly track: number;
      readonly interval: AxisSpan;
      readonly outDir: 0 | 1 | 2 | 3;
      readonly centerPenalty: number;
      readonly pinned: boolean;
    }

    const pendingFaces: PendingFaceAttach[] = [];
    const seenFaceKey = new Set<string>();
    const requestedPoints = new Map<number, XYPoint>();

    // Count ALL connections (including adopted incumbents) per face BEFORE registering rays so
    // single-port leaf faces never chase awkward corner-to-corner straight lines while multi-port
    // faces (and incremental additions onto occupied faces) keep symmetric crossing-free rays.
    const faceDegree = new Map<string, number>();
    const adoptedTracksByFace = new Map<string, number[]>();
    for (let i = 0; i < requests.length; i += 1) {
      const req = requests[i];
      if (!isPointEndpoint(req.from)) {
        const k = `${req.from.entityIndex}:${req.from.face}`;
        faceDegree.set(k, (faceDegree.get(k) ?? 0) + 1);
        if (req.adoptedPoints && req.adoptedPoints.length >= 2) {
          const p0 = req.adoptedPoints[0];
          const tr = faceNormalAxis(req.from.face) === 'x' ? p0[1] : p0[0];
          const list = adoptedTracksByFace.get(k);
          if (list) {
            list.push(tr);
          } else {
            adoptedTracksByFace.set(k, [tr]);
          }
        }
      }
      if (!isPointEndpoint(req.to)) {
        const k = `${req.to.entityIndex}:${req.to.face}`;
        faceDegree.set(k, (faceDegree.get(k) ?? 0) + 1);
        if (req.adoptedPoints && req.adoptedPoints.length >= 2) {
          const pN = req.adoptedPoints[req.adoptedPoints.length - 1];
          const tr = faceNormalAxis(req.to.face) === 'x' ? pN[1] : pN[0];
          const list = adoptedTracksByFace.get(k);
          if (list) {
            list.push(tr);
          } else {
            adoptedTracksByFace.set(k, [tr]);
          }
        }
      }
    }

    const registerFaceRays = (
      entityIndex: number,
      face: Direction,
      inward: boolean,
      pinTrack?: number,
      portRange?: AxisSpan,
    ): void => {
      const entity = scene.entities[entityIndex];
      if (!entity) {
        return;
      }
      const axis = faceNormalAxis(face);
      const sign = (inward ? -outwardSign(face) : outwardSign(face)) as 1 | -1;
      const outDir = inward ? oppositeDir(DIR_FROM_FACE[face]) : DIR_FROM_FACE[face];
      const plane = inward ? facePlane(entity, face) : terminalFacePlane(entity, face);
      const fSpan = faceCrossSpan(entity, face);
      const fCenter = midpoint(fSpan);
      const fHalf = Math.max(1, (fSpan[1] - fSpan[0]) * 0.5);
      const fk = faceKey(entityIndex, face, inward);
      const deg = faceDegree.get(`${entityIndex}:${face}`) ?? 1;
      const isSingleLeaf = entity.isContainer !== true && deg <= 1;

      const addRay = (
        track: number,
        interval: AxisSpan,
        pinned: boolean,
        customCenterPen?: number,
      ): void => {
        const origin = axisPoint(axis, plane, track);
        const rayDir: Direction =
          axis === 'x' ? (sign > 0 ? 'right' : 'left') : sign > 0 ? 'down' : 'up';
        const dist = scene.rayDistance(origin, rayDir, entityIndex, -1);
        if (dist <= ORTHOGONAL_EPSILON) {
          return;
        }
        const far = plane + sign * dist;
        rawRails.push({
          axis,
          track,
          t0: Math.min(plane, far),
          t1: Math.max(plane, far),
          clearLow: interval[0],
          clearHigh: interval[1],
          containerIndex: -1,
          pinned: true,
        });
        const dev = Math.abs(track - fCenter) / fHalf;
        const isMultiPortContainer = entity.isContainer === true && deg >= 2 && fHalf * 2 >= 180;
        const centerPen =
          customCenterPen !== undefined
            ? customCenterPen
            : pinned
              ? 0
              : isMultiPortContainer
                ? dev * dev * 16
                : deg <= 1 && dev > 0.55
                  ? 680 * dev * dev
                  : dev > 0.35
                    ? 260 * dev * dev
                    : dev * dev * 45;
        pendingFaces.push({
          key: fk,
          entityIndex,
          face,
          inward,
          plane,
          track,
          interval,
          outDir,
          centerPenalty: centerPen,
          pinned,
        });
      };

      if (pinTrack !== undefined) {
        addRay(pinTrack, [pinTrack, pinTrack], true);
      }
      if (portRange !== undefined) {
        const [uLo, uHi] = portRangeUsableSpan(portRange);
        const uMid = (uLo + uHi) * 0.5;
        addRay(uMid, portRange, true, 0);
        if (uHi - uLo > 2) {
          addRay(uLo, portRange, true, 0.5);
          addRay(uHi, portRange, true, 0.5);
        }
      }
      if (seenFaceKey.has(fk)) {
        return;
      }
      seenFaceKey.add(fk);

      const intervals = scene.faceVisibilityIntervals(entityIndex, face, inward);
      const faceLen = fSpan[1] - fSpan[0];
      const edgePad = Math.min(8, faceLen * 0.25);
      const safeLo = fSpan[0] + edgePad;
      const safeHi = fSpan[1] - edgePad;
      const centerIv = intervals.find(
        (iv) =>
          iv.clearDepth >= 12 &&
          fCenter >= iv.span[0] - ORTHOGONAL_EPSILON &&
          fCenter <= iv.span[1] + ORTHOGONAL_EPSILON,
      );
      const centerDepth = centerIv?.clearDepth ?? 0;
      const hasComfortableInteriorInterval =
        centerIv !== undefined ||
        intervals.some((iv) => {
          if (iv.clearDepth <= ORTHOGONAL_EPSILON) {
            return false;
          }
          const cLo = Math.max(iv.span[0], safeLo);
          const cHi = Math.min(iv.span[1], safeHi);
          return cHi - cLo >= 4;
        });
      const addRayWithBlocked = (
        track: number,
        interval: AxisSpan,
        pinned: boolean,
        ivClearDepth: number,
      ): void => {
        const dev = Math.abs(track - fCenter) / fHalf;
        const cornerDist = Math.min(track - fSpan[0], fSpan[1] - track);
        // Only bypass the off-center/corner penalty when the face center is genuinely cramped
        // (`< 16px` headroom) or the candidate ray stays comfortably away from the face corners.
        const bypassCornerBan =
          ivClearDepth > centerDepth * 1.5 + 16 &&
          (centerDepth < 16 || (!isSingleLeaf && dev <= 0.85) || (dev <= 0.65 && cornerDist >= 16));
        if (!bypassCornerBan) {
          addRay(track, interval, pinned);
          return;
        }
        const origin = axisPoint(axis, plane, track);
        const rayDir: Direction =
          axis === 'x' ? (sign > 0 ? 'right' : 'left') : sign > 0 ? 'down' : 'up';
        const dist = scene.rayDistance(origin, rayDir, entityIndex, -1);
        if (dist <= ORTHOGONAL_EPSILON) {
          return;
        }
        const far = plane + sign * dist;
        rawRails.push({
          axis,
          track,
          t0: Math.min(plane, far),
          t1: Math.max(plane, far),
          clearLow: interval[0],
          clearHigh: interval[1],
          containerIndex: -1,
          pinned: true,
        });
        pendingFaces.push({
          key: fk,
          entityIndex,
          face,
          inward,
          plane,
          track,
          interval,
          outDir,
          centerPenalty: dev * dev * 28,
          pinned: false,
        });
      };
      if (centerIv) {
        addRay(fCenter, centerIv.span, false);
      }
      for (const iv of intervals) {
        if (iv.clearDepth <= ORTHOGONAL_EPSILON) {
          continue;
        }
        let effSpan: AxisSpan = iv.span;
        if (entity.isContainer !== true) {
          const cLo = Math.max(iv.span[0], safeLo);
          const cHi = Math.min(iv.span[1], safeHi);
          if (hasComfortableInteriorInterval && cHi - cLo < 4) {
            continue;
          }
          if (cHi > cLo + ORTHOGONAL_EPSILON) {
            effSpan = [cLo, cHi];
          }
        }
        const mid = (effSpan[0] + effSpan[1]) * 0.5;
        if (!centerIv || Math.abs(mid - fCenter) > 4) {
          addRayWithBlocked(mid, effSpan, false, iv.clearDepth);
        }
        const ivLen = effSpan[1] - effSpan[0];
        if (entity.isContainer === true && ivLen >= 180) {
          const inset = Math.min(28, ivLen * 0.22);
          addRay(effSpan[0] + inset, effSpan, false);
          addRay(effSpan[1] - inset, effSpan, false);
        } else if (entity.isContainer !== true && deg >= 2 && ivLen >= 260) {
          const offset = Math.min(ivLen * 0.28, 96);
          const loRay = Math.max(effSpan[0] + 8, fCenter - offset);
          const hiRay = Math.min(effSpan[1] - 8, fCenter + offset);
          if (loRay < fCenter - 8) {
            const devLo = Math.abs(loRay - fCenter) / fHalf;
            addRay(loRay, effSpan, false, devLo * devLo * 28);
          }
          if (hiRay > fCenter + 8) {
            const devHi = Math.abs(hiRay - fCenter) / fHalf;
            addRay(hiRay, effSpan, false, devHi * devHi * 28);
          }
        }
        const adoptedOnFace = adoptedTracksByFace.get(`${entityIndex}:${face}`);
        if (adoptedOnFace && adoptedOnFace.length > 0 && ivLen >= 24) {
          const sortedAdopted = [...adoptedOnFace]
            .filter((t) => t > effSpan[0] + 4 && t < effSpan[1] - 4)
            .sort((a, b) => a - b);
          if (sortedAdopted.length > 0) {
            const cuts = [effSpan[0], ...sortedAdopted, effSpan[1]];
            for (let ci = 0; ci + 1 < cuts.length; ci += 1) {
              const gapLo = cuts[ci];
              const gapHi = cuts[ci + 1];
              if (gapHi - gapLo < 16) {
                continue;
              }
              const gapMid = (gapLo + gapHi) * 0.5;
              if (Math.abs(gapMid - fCenter) > 4) {
                const devGap = Math.abs(gapMid - fCenter) / fHalf;
                addRay(gapMid, effSpan, false, devGap * devGap * 28);
              }
            }
          }
        }
      }
    };

    for (let ri = 0; ri < requests.length; ri += 1) {
      const req = requests[ri];
      if (req.adoptedPoints) {
        continue;
      }
      for (let side = 0; side < 2; side += 1) {
        const ep = side === 0 ? req.from : req.to;
        const opp = side === 0 ? req.to : req.from;
        if (isPointEndpoint(ep)) {
          requestedPoints.set(coordKey(ep.x, ep.y), { x: ep.x, y: ep.y });
          continue;
        }
        const inward = scene.isInwardContainerConnection(ep, opp);
        const pin = ep.authoredTrack ?? ep.repairPinTrack;
        const portRange = pin === undefined ? ep.portRange : undefined;
        registerFaceRays(ep.entityIndex, ep.face, inward, pin, portRange);
        if (allowAltFacesBuild && pin === undefined && portRange === undefined) {
          for (const altFace of ALL_FACES) {
            if (altFace !== ep.face) {
              registerFaceRays(ep.entityIndex, altFace, inward);
            }
          }
        }
      }

      if (
        !isPointEndpoint(req.from) &&
        !isPointEndpoint(req.to) &&
        req.from.entityIndex !== req.to.entityIndex &&
        req.to.face === OPPOSITE_DIRECTION[req.from.face]
      ) {
        const fromEnt = scene.entities[req.from.entityIndex];
        const toEnt = scene.entities[req.to.entityIndex];
        const axis = faceNormalAxis(req.from.face);
        const sign = outwardSign(req.from.face);
        const pFrom = terminalFacePlane(fromEnt, req.from.face);
        const pTo = terminalFacePlane(toEnt, req.to.face);
        const faceGap = (pTo - pFrom) * sign;
        if (faceGap > ORTHOGONAL_EPSILON) {
          const fromRanged = req.from.authoredTrack === undefined && req.from.portRange !== undefined;
          const toRanged = req.to.authoredTrack === undefined && req.to.portRange !== undefined;
          const spanFrom = fromRanged
            ? portRangeUsableSpan(req.from.portRange!)
            : faceCrossSpan(fromEnt, req.from.face);
          const spanTo = toRanged
            ? portRangeUsableSpan(req.to.portRange!)
            : faceCrossSpan(toEnt, req.to.face);
          const cFrom = midpoint(spanFrom);
          const cTo = midpoint(spanTo);
          const ov = intersectPositiveSpans(spanFrom, spanTo, fromRanged || toRanged ? 8 : 0);
          if (ov) {
            const ovMid = (ov[0] + ov[1]) * 0.5;
            const candidates = [ovMid];
            if (cFrom >= ov[0] + 4 && cFrom <= ov[1] - 4) {
              candidates.push(cFrom);
            }
            if (cTo >= ov[0] + 4 && cTo <= ov[1] - 4) {
              candidates.push(cTo);
            }
            const fromBlockedCenter = !scene.segmentClear(
              axisPoint(axis, pFrom, cFrom),
              axisPoint(axis, pTo, cFrom),
              req.from.entityIndex,
              req.to.entityIndex,
            );
            const toBlockedCenter = !scene.segmentClear(
              axisPoint(axis, pTo, cTo),
              axisPoint(axis, pFrom, cTo),
              req.from.entityIndex,
              req.to.entityIndex,
            );
            const fromSpanLen = spanFrom[1] - spanFrom[0];
            const toSpanLen = spanTo[1] - spanTo[0];
            const fromIsWideContainer = fromEnt.isContainer === true && fromSpanLen >= 180;
            const toIsWideContainer = toEnt.isContainer === true && toSpanLen >= 180;
            const fromMultiPort =
              (faceDegree.get(`${req.from.entityIndex}:${req.from.face}`) ?? 1) >= 2;
            const toMultiPort = (faceDegree.get(`${req.to.entityIndex}:${req.to.face}`) ?? 1) >= 2;
            const fromWideMultiPort = fromMultiPort && (fromIsWideContainer || fromSpanLen >= 260);
            const toWideMultiPort = toMultiPort && (toIsWideContainer || toSpanLen >= 260);
            const fromNormalFan = fromMultiPort && !fromWideMultiPort;
            const toNormalFan = toMultiPort && !toWideMultiPort;
            const fromMaxDev =
              fromIsWideContainer || fromBlockedCenter || fromWideMultiPort
                ? 0.9
                : toNormalFan
                  ? 0.25
                  : 0.55;
            const toMaxDev =
              toIsWideContainer || toBlockedCenter || toWideMultiPort
                ? 0.9
                : fromNormalFan
                  ? 0.25
                  : 0.55;
            for (const track of candidates) {
              const distFrom = Math.abs(track - cFrom);
              const distTo = Math.abs(track - cTo);
              const devFrom = distFrom / Math.max(1, fromSpanLen * 0.5);
              const devTo = distTo / Math.max(1, toSpanLen * 0.5);
              const fromExempt = fromIsWideContainer || fromBlockedCenter || fromWideMultiPort;
              const toExempt = toIsWideContainer || toBlockedCenter || toWideMultiPort;
              const fromTooOff = devFrom > fromMaxDev && (devFrom > 0.55 || distFrom > 14);
              const toTooOff = devTo > toMaxDev && (devTo > 0.55 || distTo > 14);
              if (faceGap > 12 && (fromTooOff || toTooOff)) {
                continue;
              }
              const a = axisPoint(axis, pFrom, track);
              const b = axisPoint(axis, pTo, track);
              if (scene.segmentClear(a, b, req.from.entityIndex, req.to.entityIndex)) {
                rawRails.push({
                  axis,
                  track,
                  t0: Math.min(pFrom, pTo),
                  t1: Math.max(pFrom, pTo),
                  clearLow: ov[0],
                  clearHigh: ov[1],
                  containerIndex: -1,
                  pinned: true,
                });
                const fromFk = faceKey(req.from.entityIndex, req.from.face, false);
                const toFk = faceKey(req.to.entityIndex, req.to.face, false);
                pendingFaces.push({
                  key: fromFk,
                  entityIndex: req.from.entityIndex,
                  face: req.from.face,
                  inward: false,
                  plane: pFrom,
                  track,
                  interval: fromBlockedCenter ? ov : spanFrom,
                  outDir: DIR_FROM_FACE[req.from.face],
                  centerPenalty: fromExempt
                    ? devFrom * devFrom * 14
                    : devFrom > 0.3
                      ? 240 * devFrom * devFrom
                      : devFrom * devFrom * 40,
                  pinned: false,
                });
                pendingFaces.push({
                  key: toFk,
                  entityIndex: req.to.entityIndex,
                  face: req.to.face,
                  inward: false,
                  plane: pTo,
                  track,
                  interval: toBlockedCenter ? ov : spanTo,
                  outDir: DIR_FROM_FACE[req.to.face],
                  centerPenalty: toExempt
                    ? devTo * devTo * 14
                    : devTo > 0.3
                      ? 240 * devTo * devTo
                      : devTo * devTo * 40,
                  pinned: false,
                });
              }
            }
          } else if (faceGap >= 6 && faceGap <= 64) {
            const perpAxis: Axis = axis === 'x' ? 'y' : 'x';
            const gapLo = Math.min(pFrom, pTo);
            const gapHi = Math.max(pFrom, pTo);
            const midTrack = nudgeOffContainerWall(perpAxis, (gapLo + gapHi) * 0.5, gapLo, gapHi);
            const boundMin = perpAxis === 'x' ? scene.bounds.x : scene.bounds.y;
            const boundMax =
              boundMin + (perpAxis === 'x' ? scene.bounds.width : scene.bounds.height);
            const t0 = Math.max(boundMin, Math.min(cFrom, cTo) - 24);
            const t1 = Math.min(boundMax, Math.max(cFrom, cTo) + 24);
            for (const seg of splitRailAroundObstacles(scene, perpAxis, midTrack, t0, t1)) {
              rawRails.push({
                axis: perpAxis,
                track: midTrack,
                t0: seg[0],
                t1: seg[1],
                clearLow: gapLo,
                clearHigh: gapHi,
                containerIndex: -1,
                pinned: false,
                isWallOffset: true,
              });
            }
          }
        }
      }
    }

    // Point terminal rays (horizontal + vertical through each free point).
    for (const pt of requestedPoints.values()) {
      for (const axis of ['x', 'y'] as const) {
        const negDir: Direction = axis === 'x' ? 'left' : 'up';
        const posDir: Direction = axis === 'x' ? 'right' : 'down';
        const dNeg = scene.rayDistance(pt, negDir);
        const dPos = scene.rayDistance(pt, posDir);
        const coord = axis === 'x' ? pt.x : pt.y;
        const track = axis === 'x' ? pt.y : pt.x;
        if (dNeg + dPos > ORTHOGONAL_EPSILON) {
          rawRails.push({
            axis,
            track,
            t0: coord - dNeg,
            t1: coord + dPos,
            clearLow: track - 8,
            clearHigh: track + 8,
            containerIndex: -1,
            pinned: true,
          });
        }
      }
    }

    // 4) Coalesce wide non-pinned MER rails safely, then merge collinear overlapping rails per exact track.
    const rawH: RawRail[] = [];
    const rawV: RawRail[] = [];
    for (let i = 0; i < rawRails.length; i += 1) {
      const r = rawRails[i];
      if (r.axis === 'x') {
        rawH.push(r);
      } else {
        rawV.push(r);
      }
    }
    const hRails = mergeRails(rawH, containerWallsY);
    const vRails = mergeRails(rawV, containerWallsX);

    // 5) Intersect H-rails and V-rails (+ terminal endpoints) into flat SoA typed arrays!
    hRails.sort((a, b) => a.track - b.track || a.t0 - b.t0);
    vRails.sort((a, b) => a.track - b.track || a.t0 - b.t0);

    let vCap = Math.max(256, Math.min(32768, (hRails.length + vRails.length) * 6));
    let vertX = new Float64Array(vCap);
    let vertY = new Float64Array(vCap);
    let vertDirs = new Int32Array(vCap * 4).fill(-1);
    let vertIsTerminalFace = new Uint8Array(vCap);
    let vertTerminalEntity = new Int32Array(vCap).fill(-1);
    let vertexCount = 0;
    const vertexByKey = new Map<number, number>();

    const growVerts = (): void => {
      const next = vCap * 2;
      const nx = new Float64Array(next);
      nx.set(vertX);
      const ny = new Float64Array(next);
      ny.set(vertY);
      const nd = new Int32Array(next * 4).fill(-1);
      nd.set(vertDirs);
      const nf = new Uint8Array(next);
      nf.set(vertIsTerminalFace);
      const nt = new Int32Array(next).fill(-1);
      nt.set(vertTerminalEntity);
      vertX = nx;
      vertY = ny;
      vertDirs = nd;
      vertIsTerminalFace = nf;
      vertTerminalEntity = nt;
      vCap = next;
    };

    const getOrCreateVertex = (x: number, y: number): number => {
      const k = coordKey(x, y);
      const existing = vertexByKey.get(k);
      if (existing !== undefined) {
        return existing;
      }
      if (vertexCount >= vCap) {
        growVerts();
      }
      const id = vertexCount++;
      vertX[id] = x;
      vertY[id] = y;
      vertexByKey.set(k, id);
      return id;
    };

    const hSplits: number[][] = new Array(hRails.length);
    for (let i = 0; i < hRails.length; i += 1) {
      hSplits[i] = [hRails[i].t0, hRails[i].t1];
    }
    const vSplits: number[][] = new Array(vRails.length);
    for (let i = 0; i < vRails.length; i += 1) {
      vSplits[i] = [vRails[i].t0, vRails[i].t1];
    }

    for (let hi = 0; hi < hRails.length; hi += 1) {
      const h = hRails[hi];
      const hs = hSplits[hi];
      const hTrack = h.track;
      const hT1 = h.t1 + ORTHOGONAL_EPSILON;
      const loIdx = lowerBoundRail(vRails, h.t0 - ORTHOGONAL_EPSILON);
      for (let vi = loIdx; vi < vRails.length; vi += 1) {
        const v = vRails[vi];
        if (v.track > hT1) {
          break;
        }
        if (hTrack >= v.t0 - ORTHOGONAL_EPSILON && hTrack <= v.t1 + ORTHOGONAL_EPSILON) {
          hs.push(v.track);
          vSplits[vi].push(hTrack);
        }
      }
    }

    // Inject terminal attachment coordinates onto their matching rails.
    const faceAttachMap = new Map<string, FaceAttachNode[]>();
    const faceAttachDedup = new Set<string>();
    const wideActiveFaces = new Map<
      string,
      {
        readonly key: string;
        readonly entityIndex: number;
        readonly face: Direction;
        readonly inward: boolean;
        readonly plane: number;
        readonly outDir: 0 | 1 | 2 | 3;
      }
    >();
    for (let pi = 0; pi < pendingFaces.length; pi += 1) {
      const pf = pendingFaces[pi];
      if (!pf.pinned && !wideActiveFaces.has(pf.key)) {
        const ent = scene.entities[pf.entityIndex];
        if (ent) {
          const span = faceCrossSpan(ent, pf.face);
          const fLen = span[1] - span[0];
          const deg = faceDegree.get(`${pf.entityIndex}:${pf.face}`) ?? 1;
          if (fLen >= 400 && deg >= 3) {
            wideActiveFaces.set(pf.key, {
              key: pf.key,
              entityIndex: pf.entityIndex,
              face: pf.face,
              inward: pf.inward,
              plane: pf.plane,
              outDir: pf.outDir,
            });
          }
        }
      }
      const isX = faceNormalAxis(pf.face) === 'x';
      const rails = isX ? hRails : vRails;
      const splits = isX ? hSplits : vSplits;
      const startIdx = lowerBoundRail(rails, pf.track - 0.11);
      let bestIdx = -1;
      let bestDist = 0.105;
      for (let i = startIdx; i < rails.length; i += 1) {
        const r = rails[i];
        if (r.track > pf.track + 0.11) {
          break;
        }
        const d = Math.abs(r.track - pf.track);
        if (
          d < bestDist &&
          pf.plane >= r.t0 - ORTHOGONAL_EPSILON &&
          pf.plane <= r.t1 + ORTHOGONAL_EPSILON
        ) {
          bestDist = d;
          bestIdx = i;
        }
      }
      if (bestIdx >= 0) {
        const r = rails[bestIdx];
        splits[bestIdx].push(pf.plane);
        const vid = getOrCreateVertex(isX ? pf.plane : r.track, isX ? r.track : pf.plane);
        vertIsTerminalFace[vid] = 1;
        vertTerminalEntity[vid] = pf.entityIndex;
        const dk = `${pf.key}:${vid}`;
        if (!faceAttachDedup.has(dk)) {
          faceAttachDedup.add(dk);
          const list = faceAttachMap.get(pf.key);
          const node: FaceAttachNode = {
            vertexId: vid,
            outDir: pf.outDir,
            track: r.track,
            interval: pf.interval,
            centerPenalty: pf.centerPenalty,
            pinned: pf.pinned,
          };
          if (list) {
            list.push(node);
          } else {
            faceAttachMap.set(pf.key, [node]);
          }
        }
      }
    }

    // On wide multi-port banners and wide containers, allow existing perpendicular MER channels
    // that reach the face directly to attach without adding an unnecessary Z-jog before the face.
    for (const wf of wideActiveFaces.values()) {
      const ent = scene.entities[wf.entityIndex];
      const fSpan = faceCrossSpan(ent, wf.face);
      const fCenter = midpoint(fSpan);
      const fHalf = Math.max(1, (fSpan[1] - fSpan[0]) * 0.5);
      const pad = Math.min(24, fHalf * 0.15);
      const safeLo = fSpan[0] + pad;
      const safeHi = fSpan[1] - pad;
      const isX = faceNormalAxis(wf.face) === 'x';
      const sign = wf.inward ? -outwardSign(wf.face) : outwardSign(wf.face);
      const rails = isX ? hRails : vRails;
      const splits = isX ? hSplits : vSplits;
      const startIdx = lowerBoundRail(rails, safeLo);
      for (let i = startIdx; i < rails.length; i += 1) {
        const r = rails[i];
        if (r.track > safeHi) {
          break;
        }
        // Require the rail to reach `wf.plane` and extend outward into free space in `sign`.
        const reachesOut =
          sign > 0
            ? wf.plane >= r.t0 - ORTHOGONAL_EPSILON && r.t1 > wf.plane + 6
            : wf.plane <= r.t1 + ORTHOGONAL_EPSILON && r.t0 < wf.plane - 6;
        if (!reachesOut) {
          continue;
        }
        const vid = getOrCreateVertex(isX ? wf.plane : r.track, isX ? r.track : wf.plane);
        const dk = `${wf.key}:${vid}`;
        if (faceAttachDedup.has(dk)) {
          continue;
        }
        splits[i].push(wf.plane);
        vertIsTerminalFace[vid] = 1;
        vertTerminalEntity[vid] = wf.entityIndex;
        faceAttachDedup.add(dk);
        const dev = Math.abs(r.track - fCenter) / fHalf;
        const interval: AxisSpan = [
          Math.max(fSpan[0], r.clearLow),
          Math.min(fSpan[1], r.clearHigh),
        ];
        const node: FaceAttachNode = {
          vertexId: vid,
          outDir: wf.outDir,
          track: r.track,
          interval: interval[1] > interval[0] + ORTHOGONAL_EPSILON ? interval : fSpan,
          centerPenalty: dev * dev * 14,
          pinned: false,
        };
        const list = faceAttachMap.get(wf.key);
        if (list) {
          list.push(node);
        } else {
          faceAttachMap.set(wf.key, [node]);
        }
      }
    }

    const pointVertexByKey = new Map<number, number>();
    for (const [pk, pt] of requestedPoints) {
      const vid = getOrCreateVertex(pt.x, pt.y);
      pointVertexByKey.set(pk, vid);
      for (let i = lowerBoundRail(hRails, pt.y - 0.55); i < hRails.length; i += 1) {
        if (hRails[i].track > pt.y + 0.55) {
          break;
        }
        if (pt.x >= hRails[i].t0 && pt.x <= hRails[i].t1) {
          hSplits[i].push(pt.x);
        }
      }
      for (let i = lowerBoundRail(vRails, pt.x - 0.55); i < vRails.length; i += 1) {
        if (vRails[i].track > pt.x + 0.55) {
          break;
        }
        if (pt.y >= vRails[i].t0 && pt.y <= vRails[i].t1) {
          vSplits[i].push(pt.y);
        }
      }
    }

    // Precompute container borders for fast crossing & parallel-wall checks.
    interface ContainerBorder {
      readonly coord: number;
      readonly minCross: number;
      readonly maxCross: number;
      readonly entityIndex: number;
    }
    const xCrossBorders: ContainerBorder[] = [];
    const yCrossBorders: ContainerBorder[] = [];
    for (let i = 0; i < scene.containers.length; i += 1) {
      const cid = scene.containers[i];
      const c = scene.entities[cid];
      if (roiBounds && !rectsOverlap(c, roiBounds)) {
        continue;
      }
      xCrossBorders.push(
        { coord: c.x, minCross: c.y, maxCross: c.y + c.height, entityIndex: cid },
        { coord: c.x + c.width, minCross: c.y, maxCross: c.y + c.height, entityIndex: cid },
      );
      yCrossBorders.push(
        { coord: c.y, minCross: c.x, maxCross: c.x + c.width, entityIndex: cid },
        { coord: c.y + c.height, minCross: c.x, maxCross: c.x + c.width, entityIndex: cid },
      );
    }
    xCrossBorders.sort((a, b) => a.coord - b.coord);
    yCrossBorders.sort((a, b) => a.coord - b.coord);

    // Flat SoA edge arrays (grown dynamically).
    let eCap = Math.max(512, vCap * 2);
    let edgeAxis = new Uint8Array(eCap);
    let edgeU = new Int32Array(eCap);
    let edgeV = new Int32Array(eCap);
    let edgeTrack = new Float64Array(eCap);
    let edgeLo = new Float64Array(eCap);
    let edgeHi = new Float64Array(eCap);
    let edgeLength = new Float64Array(eCap);
    let edgeClearWidth = new Float64Array(eCap);
    let edgeStraightRunLen = new Float64Array(eCap);
    let edgeNarrowPenalty = new Float64Array(eCap);
    let edgeWallHalfCap = new Float64Array(eCap);
    let edgeTitlePenalty = new Float64Array(eCap);
    let edgeEnclosingContainer = new Int32Array(eCap);
    let edgeTerminalEntity = new Int32Array(eCap);
    const edgeCrossedContainers: (readonly number[] | undefined)[] = [];
    let edgeCount = 0;

    const growEdges = (): void => {
      const next = eCap * 2;
      const gU8 = (a: Uint8Array) => {
        const b = new Uint8Array(next);
        b.set(a);
        return b;
      };
      const gI32 = (a: Int32Array) => {
        const b = new Int32Array(next);
        b.set(a);
        return b;
      };
      const gF64 = (a: Float64Array) => {
        const b = new Float64Array(next);
        b.set(a);
        return b;
      };
      edgeAxis = gU8(edgeAxis);
      edgeU = gI32(edgeU);
      edgeV = gI32(edgeV);
      edgeTrack = gF64(edgeTrack);
      edgeLo = gF64(edgeLo);
      edgeHi = gF64(edgeHi);
      edgeLength = gF64(edgeLength);
      edgeClearWidth = gF64(edgeClearWidth);
      edgeStraightRunLen = gF64(edgeStraightRunLen);
      edgeNarrowPenalty = gF64(edgeNarrowPenalty);
      edgeWallHalfCap = gF64(edgeWallHalfCap);
      edgeTitlePenalty = gF64(edgeTitlePenalty);
      edgeEnclosingContainer = gI32(edgeEnclosingContainer);
      edgeTerminalEntity = gI32(edgeTerminalEntity);
      eCap = next;
    };

    const hasContainers = scene.containers.length > 0;
    const hasTitles = scene.groupTitles.length > 0;
    const lazyEncInit = hasContainers ? -2 : -1;

    const buildAxisEdges = (
      rails: readonly MergedRail[],
      splits: number[][],
      axisNum: 0 | 1,
    ): void => {
      const isX = axisNum === 0;
      const posDir = isX ? 0 : 1;
      const negDir = isX ? 2 : 3;
      const crossBorders = isX ? xCrossBorders : yCrossBorders;
      const parallelBorders = isX ? yCrossBorders : xCrossBorders;
      const activeCrossBorders: ContainerBorder[] = [];
      const nearParallelWalls: ContainerBorder[] = [];
      const unpinnedSources: RawRail[] = [];
      const activeSources: RawRail[] = [];

      for (let ri = 0; ri < rails.length; ri += 1) {
        const rail = rails[ri];
        const coordsLen = uniqueSortedCoordsInPlace(splits[ri]);
        if (coordsLen < 2) {
          continue;
        }
        const coords = splits[ri];
        const rTrack = rail.track;
        const straightRunLen = rail.t1 - rail.t0;

        // Pre-check whole rail once against group titles & obstacle clearance (skips ~95% of per-edge R-tree queries!).
        let railHasTitles = false;
        let railNeedsPerEdgeClearCheck = false;
        if (hasTitles || rail.pinned) {
          const rA = isX ? { x: rail.t0, y: rTrack } : { x: rTrack, y: rail.t0 };
          const rB = isX ? { x: rail.t1, y: rTrack } : { x: rTrack, y: rail.t1 };
          if (hasTitles) {
            railHasTitles = scene.groupTitleOverlap(rA, rB).count > 0;
          }
          if (rail.pinned) {
            railNeedsPerEdgeClearCheck = !scene.segmentClear(rA, rB, -1, -1);
          }
        }

        // Filter perpendicular & parallel container walls once per rail.
        activeCrossBorders.length = 0;
        if (crossBorders.length > 0) {
          for (let bi = 0; bi < crossBorders.length; bi += 1) {
            const b = crossBorders[bi];
            if (b.coord >= rail.t1 - ORTHOGONAL_EPSILON) {
              break;
            }
            if (
              b.coord > rail.t0 + ORTHOGONAL_EPSILON &&
              rTrack > b.minCross + ORTHOGONAL_EPSILON &&
              rTrack < b.maxCross - ORTHOGONAL_EPSILON
            ) {
              activeCrossBorders.push(b);
            }
          }
        }
        nearParallelWalls.length = 0;
        if (parallelBorders.length > 0) {
          for (let bi = 0; bi < parallelBorders.length; bi += 1) {
            const b = parallelBorders[bi];
            const dist = Math.abs(rTrack - b.coord);
            if (
              dist < 48 &&
              Math.min(rail.t1, b.maxCross) > Math.max(rail.t0, b.minCross) + ORTHOGONAL_EPSILON
            ) {
              nearParallelWalls.push(b);
            }
          }
        }

        // Monotonic sweep over non-pinned MER sources (already sorted by t0 from mergeRails!).
        unpinnedSources.length = 0;
        for (let si = 0; si < rail.sources.length; si += 1) {
          const src = rail.sources[si];
          if (!src.pinned) {
            unpinnedSources.push(src);
          }
        }
        activeSources.length = 0;
        let nextSrcIdx = 0;
        let crossPtr = 0;

        // Track vertex ID across consecutive segments along the rail (cuts vertex lookups in half!).
        let prevCoord = coords[0];
        let u = getOrCreateVertex(isX ? prevCoord : rTrack, isX ? rTrack : prevCoord);

        for (let ci = 0; ci + 1 < coordsLen; ci += 1) {
          const a = prevCoord;
          const b = coords[ci + 1];
          prevCoord = b;
          const v = getOrCreateVertex(isX ? b : rTrack, isX ? rTrack : b);
          const len = b - a;
          if (len <= ORTHOGONAL_EPSILON || u === v) {
            u = v;
            continue;
          }
          if (vertDirs[u * 4 + posDir] >= 0) {
            u = v;
            continue;
          }

          const termEntU = vertTerminalEntity[u];
          const termEntV = vertTerminalEntity[v];
          if (railNeedsPerEdgeClearCheck) {
            const ptA = isX ? { x: a, y: rTrack } : { x: rTrack, y: a };
            const ptB = isX ? { x: b, y: rTrack } : { x: rTrack, y: b };
            if (!scene.segmentClear(ptA, ptB, termEntU, termEntV)) {
              u = v;
              continue;
            }
          }

          // Advance monotonic active-source sweep for this edge's midpoint.
          const mid = (a + b) * 0.5;
          while (
            nextSrcIdx < unpinnedSources.length &&
            unpinnedSources[nextSrcIdx].t0 <= mid + ORTHOGONAL_EPSILON
          ) {
            const s = unpinnedSources[nextSrcIdx++];
            if (s.t1 >= mid - ORTHOGONAL_EPSILON) {
              activeSources.push(s);
            }
          }
          let globalW = -1;
          let containerW = -1;
          let writeIdx = 0;
          for (let si = 0; si < activeSources.length; si += 1) {
            const src = activeSources[si];
            if (src.t1 < mid - ORTHOGONAL_EPSILON) {
              continue;
            }
            activeSources[writeIdx++] = src;
            const w = src.clearHigh - src.clearLow;
            if (src.containerIndex >= 0) {
              if (w > containerW) {
                containerW = w;
              }
            } else if (w > globalW) {
              globalW = w;
            }
          }
          activeSources.length = writeIdx;

          // Compute minimum parallel container wall distance (cheap, no R-tree!).
          let wallHalfCap = Infinity;
          for (let wi = 0; wi < nearParallelWalls.length; wi += 1) {
            const pw = nearParallelWalls[wi];
            if (Math.min(b, pw.maxCross) > Math.max(a, pw.minCross) + ORTHOGONAL_EPSILON) {
              const d = Math.abs(rTrack - pw.coord);
              if (d < wallHalfCap) {
                wallHalfCap = d;
              }
            }
          }

          let effectiveClearWidth: number;
          let narrowPenalty: number;
          if (containerW > 0 || globalW > 0) {
            const clearWidth =
              containerW > 0 && globalW > 0
                ? Math.min(containerW, globalW)
                : containerW > 0
                  ? containerW
                  : globalW;
            const halfClear = Math.min(clearWidth * 0.5, wallHalfCap);
            effectiveClearWidth = Math.max(1, Math.min(clearWidth, halfClear * 2));
            const isTerminalEdge = termEntU >= 0 || termEntV >= 0;
            const narrowPerPx =
              !isTerminalEdge && halfClear < 22
                ? ((22 - halfClear) / 22) ** 2 * (halfClear < 8 ? 5.0 : halfClear < 14 ? 2.5 : 1.0)
                : 0;
            const opennessCost =
              !isTerminalEdge && effectiveClearWidth < 96
                ? ((96 - effectiveClearWidth) / 96) * Math.min(len, 120) * 0.14
                : 0;
            narrowPenalty = narrowPerPx * Math.min(len, 160) + opennessCost;
          } else {
            // Pinned-only edge: defer `scene.clearTrackBounds` lazily until A* actually touches this edge!
            effectiveClearWidth = -1;
            narrowPenalty = 0;
          }

          let titlePenalty = 0;
          if (railHasTitles) {
            const ptA = isX ? { x: a, y: rTrack } : { x: rTrack, y: a };
            const ptB = isX ? { x: b, y: rTrack } : { x: rTrack, y: b };
            const titleHit = scene.groupTitleOverlap(ptA, ptB);
            if (titleHit.count > 0) {
              titlePenalty = titleHit.count * 380 + titleHit.length * 2;
            }
          }

          let crossedContainers: number[] | undefined;
          if (activeCrossBorders.length > 0) {
            while (
              crossPtr < activeCrossBorders.length &&
              activeCrossBorders[crossPtr].coord <= a + ORTHOGONAL_EPSILON
            ) {
              crossPtr += 1;
            }
            for (let bi = crossPtr; bi < activeCrossBorders.length; bi += 1) {
              const cb = activeCrossBorders[bi];
              if (cb.coord >= b - ORTHOGONAL_EPSILON) {
                break;
              }
              if (!crossedContainers) {
                crossedContainers = [cb.entityIndex];
              } else {
                crossedContainers.push(cb.entityIndex);
              }
            }
          }

          if (edgeCount >= eCap) {
            growEdges();
          }
          const eid = edgeCount++;
          edgeAxis[eid] = axisNum;
          edgeU[eid] = u;
          edgeV[eid] = v;
          edgeTrack[eid] = rTrack;
          edgeLo[eid] = a;
          edgeHi[eid] = b;
          edgeLength[eid] = len;
          edgeClearWidth[eid] = effectiveClearWidth;
          edgeStraightRunLen[eid] = straightRunLen;
          edgeNarrowPenalty[eid] = narrowPenalty;
          edgeWallHalfCap[eid] = wallHalfCap;
          edgeTitlePenalty[eid] = titlePenalty;
          edgeEnclosingContainer[eid] = lazyEncInit;
          edgeTerminalEntity[eid] = termEntU >= 0 ? termEntU : termEntV;
          edgeCrossedContainers.push(crossedContainers);
          vertDirs[u * 4 + posDir] = eid;
          vertDirs[v * 4 + negDir] = eid;

          u = v;
        }
      }
    };

    buildAxisEdges(hRails, hSplits, 0);
    const hEdgeCount = edgeCount;
    buildAxisEdges(vRails, vSplits, 1);

    // Zero-copy subarray views trimmed to exact count.
    const fVertX = vertX.subarray(0, vertexCount);
    const fVertY = vertY.subarray(0, vertexCount);
    const fVertDirs = vertDirs.subarray(0, vertexCount * 4);
    const fVertIsTerm = vertIsTerminalFace.subarray(0, vertexCount);
    const fVertTermEnt = vertTerminalEntity.subarray(0, vertexCount);

    const fEdgeAxis = edgeAxis.subarray(0, edgeCount);
    const fEdgeU = edgeU.subarray(0, edgeCount);
    const fEdgeV = edgeV.subarray(0, edgeCount);
    const fEdgeTrack = edgeTrack.subarray(0, edgeCount);
    const fEdgeLo = edgeLo.subarray(0, edgeCount);
    const fEdgeHi = edgeHi.subarray(0, edgeCount);
    const fEdgeLength = edgeLength.subarray(0, edgeCount);
    const fEdgeClearWidth = edgeClearWidth.subarray(0, edgeCount);
    const fEdgeStraightRunLen = edgeStraightRunLen.subarray(0, edgeCount);
    const fEdgeNarrowPenalty = edgeNarrowPenalty.subarray(0, edgeCount);
    const fEdgeWallHalfCap = edgeWallHalfCap.subarray(0, edgeCount);
    const fEdgeTitlePenalty = edgeTitlePenalty.subarray(0, edgeCount);
    const fEdgeEnc = edgeEnclosingContainer.subarray(0, edgeCount);
    const fEdgeTermEnt = edgeTerminalEntity.subarray(0, edgeCount);

    // Register adopted incumbent routes directly into static crossing/occupancy tables!
    // Edges `[0, hEdgeCount)` and `[hEdgeCount, edgeCount)` are ALREADY sorted by `edgeTrack`!
    const adoptedVertH = new Int32Array(vertexCount);
    const adoptedVertV = new Int32Array(vertexCount);
    const adoptedEdgeOcc = new Int32Array(edgeCount);
    const adoptedSegs =
      scene.adoptedSegments.length > 0
        ? roiBounds
          ? scene.adoptedInRect(roiBounds)
          : scene.adoptedSegments
        : [];
    if (adoptedSegs.length > 0 && vertexCount > 0) {
      const vertsByY = new Int32Array(vertexCount);
      const vertsByX = new Int32Array(vertexCount);
      for (let i = 0; i < vertexCount; i += 1) {
        vertsByY[i] = i;
        vertsByX[i] = i;
      }
      vertsByY.sort((a, b) => fVertY[a] - fVertY[b]);
      vertsByX.sort((a, b) => fVertX[a] - fVertX[b]);

      for (let si = 0; si < adoptedSegs.length; si += 1) {
        const seg = adoptedSegs[si];
        const isX = seg.axis === 'x';
        const segLo = isX ? Math.min(seg.from.x, seg.to.x) : Math.min(seg.from.y, seg.to.y);
        const segHi = isX ? Math.max(seg.from.x, seg.to.x) : Math.max(seg.from.y, seg.to.y);
        const eStart = isX ? 0 : hEdgeCount;
        const eEnd = isX ? hEdgeCount : edgeCount;
        const trackLo = seg.track - 4;
        const trackHi = seg.track + 4;
        let lo = lowerBoundF64Range(fEdgeTrack, eStart, eEnd, trackLo);
        for (let eid = lo; eid < eEnd; eid += 1) {
          if (fEdgeTrack[eid] > trackHi) {
            break;
          }
          if (Math.min(fEdgeHi[eid], segHi) > Math.max(fEdgeLo[eid], segLo) + ORTHOGONAL_EPSILON) {
            adoptedEdgeOcc[eid] += 1;
          }
        }
        if (isX) {
          lo = lowerBoundIndexed(vertsByY, fVertY, trackLo);
          for (let i = lo; i < vertexCount; i += 1) {
            const vid = vertsByY[i];
            if (fVertY[vid] > trackHi) {
              break;
            }
            const vx = fVertX[vid];
            if (vx >= segLo - 1 && vx <= segHi + 1) {
              adoptedVertH[vid] += 1;
            }
          }
        } else {
          lo = lowerBoundIndexed(vertsByX, fVertX, trackLo);
          for (let i = lo; i < vertexCount; i += 1) {
            const vid = vertsByX[i];
            if (fVertX[vid] > trackHi) {
              break;
            }
            const vy = fVertY[vid];
            if (vy >= segLo - 1 && vy <= segHi + 1) {
              adoptedVertV[vid] += 1;
            }
          }
        }
      }
    }

    return {
      isRoi: roiBounds !== undefined,
      buildMs: performance.now() - started,
      stats: {
        mers: mers.all.length,
        hRails: hRails.length,
        vRails: vRails.length,
        vertices: vertexCount,
        edges: edgeCount,
      },
      vertexCount,
      edgeCount,
      hEdgeCount,
      vertX: fVertX,
      vertY: fVertY,
      vertDirs: fVertDirs,
      vertIsTerminalFace: fVertIsTerm,
      vertTerminalEntity: fVertTermEnt,
      edgeAxis: fEdgeAxis,
      edgeU: fEdgeU,
      edgeV: fEdgeV,
      edgeTrack: fEdgeTrack,
      edgeLo: fEdgeLo,
      edgeHi: fEdgeHi,
      edgeLength: fEdgeLength,
      edgeClearWidth: fEdgeClearWidth,
      edgeStraightRunLen: fEdgeStraightRunLen,
      edgeNarrowPenalty: fEdgeNarrowPenalty,
      edgeWallHalfCap: fEdgeWallHalfCap,
      edgeTitlePenalty: fEdgeTitlePenalty,
      edgeEnclosingContainer: fEdgeEnc,
      edgeTerminalEntity: fEdgeTermEnt,
      edgeCrossedContainers,
      faceAttachments: faceAttachMap,
      pointVertexByKey,
      adoptedVertH,
      adoptedVertV,
      adoptedEdgeOcc,
      scratch: createSkeletonScratch(vertexCount, edgeCount, scene.entities.length),
    };
  },

  searchBatch(world, scene, requests, families, options): FrontendSearchResult {
    const started = performance.now();
    const n = requests.length;
    const topologies: (RouteTopology | undefined)[] = new Array(n);
    const failures: { requestIndex: number; reason: string }[] = [];

    const sc = world.scratch;
    const edgeOcc = sc.occEdge;
    const vertH = sc.occVertH;
    const vertV = sc.occVertV;
    const vertTurn = sc.occVertTurn;
    const historyEdge = sc.histEdge;
    const historyVert = sc.histVert;
    edgeOcc.set(world.adoptedEdgeOcc);
    vertH.set(world.adoptedVertH);
    vertV.set(world.adoptedVertV);
    vertTurn.fill(0);
    historyEdge.fill(0);
    historyVert.fill(0);

    const routeWalks: (readonly number[] | undefined)[] = new Array(n);
    const familySpineByGroup = new Map<number, { readonly axis: 0 | 1; readonly track: number }>();

    const edgeU = world.edgeU;
    const edgeV = world.edgeV;
    const edgeAxis = world.edgeAxis;
    const edgeTrack = world.edgeTrack;

    const addWalk = (routeIndex: number, walk: readonly number[]): void => {
      routeWalks[routeIndex] = walk;
      for (let i = 0; i < walk.length; i += 1) {
        const eid = walk[i];
        edgeOcc[eid] += 1;
        if (i + 1 < walk.length) {
          const nextEid = walk[i + 1];
          const eu = edgeU[eid];
          const sharedV = eu === edgeU[nextEid] || eu === edgeV[nextEid] ? eu : edgeV[eid];
          if (edgeAxis[eid] === edgeAxis[nextEid]) {
            if (edgeAxis[eid] === 0) {
              vertH[sharedV] += 1;
            } else {
              vertV[sharedV] += 1;
            }
          } else {
            vertTurn[sharedV] += 1;
          }
        }
      }
      const gids = families.groupsByRoute[routeIndex];
      if (gids) {
        for (let gi = 0; gi < gids.length; gi += 1) {
          const gid = gids[gi];
          const group = families.groups[gid];
          if (!group.spineAxis || !group.spineBand || familySpineByGroup.has(gid)) {
            continue;
          }
          const wantAxis: 0 | 1 = group.spineAxis === 'x' ? 0 : 1;
          const bLo = group.spineBand[0] - 4;
          const bHi = group.spineBand[1] + 4;
          for (let i = 0; i < walk.length; i += 1) {
            const eid = walk[i];
            if (edgeAxis[eid] === wantAxis && edgeTrack[eid] >= bLo && edgeTrack[eid] <= bHi) {
              familySpineByGroup.set(gid, { axis: wantAxis, track: edgeTrack[eid] });
              break;
            }
          }
        }
      }
    };

    const removeWalk = (routeIndex: number): void => {
      const walk = routeWalks[routeIndex];
      if (!walk) {
        return;
      }
      routeWalks[routeIndex] = undefined;
      for (let i = 0; i < walk.length; i += 1) {
        const eid = walk[i];
        if (edgeOcc[eid] > 0) {
          edgeOcc[eid] -= 1;
        }
        if (i + 1 < walk.length) {
          const nextEid = walk[i + 1];
          const eu = edgeU[eid];
          const sharedV = eu === edgeU[nextEid] || eu === edgeV[nextEid] ? eu : edgeV[eid];
          if (edgeAxis[eid] === edgeAxis[nextEid]) {
            if (edgeAxis[eid] === 0) {
              if (vertH[sharedV] > 0) {
                vertH[sharedV] -= 1;
              }
            } else if (vertV[sharedV] > 0) {
              vertV[sharedV] -= 1;
            }
          } else if (vertTurn[sharedV] > 0) {
            vertTurn[sharedV] -= 1;
          }
        }
      }
    };

    // Seed adopted incumbents verbatim.
    for (let i = 0; i < n; i += 1) {
      const req = requests[i];
      if (req.adoptedPoints && req.adoptedPoints.length >= 2) {
        const pts: XYPoint[] = new Array(req.adoptedPoints.length);
        for (let k = 0; k < req.adoptedPoints.length; k += 1) {
          pts[k] = { x: req.adoptedPoints[k][0], y: req.adoptedPoints[k][1] };
        }
        topologies[i] = {
          requestIndex: req.requestIndex,
          from: req.from,
          to: req.to,
          points: pts,
          adopted: true,
        };
      }
    }

    // Deterministic canonical routing order: direct/family members & shorter routes first!
    const routeOrder: number[] = [];
    for (let i = 0; i < n; i += 1) {
      if (!requests[i].adoptedPoints) {
        routeOrder.push(i);
      }
    }
    const approxDist = new Float64Array(n);
    for (let i = 0; i < routeOrder.length; i += 1) {
      const r = routeOrder[i];
      approxDist[r] = requestApproxDist(scene, requests[r]);
    }
    routeOrder.sort((a, b) => {
      const famA = families.groupsByRoute[a].length > 0 ? 0 : 1;
      const famB = families.groupsByRoute[b].length > 0 ? 0 : 1;
      if (famA !== famB) {
        return famA - famB;
      }
      return approxDist[a] - approxDist[b] || a - b;
    });

    let expandedStates = 0;
    const totalPasses = Math.max(1, options.negotiationPasses);

    // Pass 0: Initial crossing-aware & family-aware routing of all connections.
    for (let oi = 0; oi < routeOrder.length; oi += 1) {
      const r = routeOrder[oi];
      const spineEdges = collectFamilySpineEdges(families, familySpineByGroup, r);
      const res = searchSingleRouteOnSkeleton(
        world,
        scene,
        requests[r],
        edgeOcc,
        vertH,
        vertV,
        vertTurn,
        historyEdge,
        historyVert,
        spineEdges,
        undefined,
        options.allowFaceFlexibility,
      );
      expandedStates += res.expanded;
      if (res.topology) {
        topologies[r] = res.topology;
        if (res.topology.planarWalk) {
          addWalk(r, res.topology.planarWalk);
        }
      } else {
        failures.push({
          requestIndex: requests[r].requestIndex,
          reason: res.reason ?? 'unreachable',
        });
      }
    }

    // Passes 1..totalPasses-1: Monotonic PathFinder Negotiated Congestion rip-up & reroute!
    let passesRun = 1;
    for (let pass = 1; pass < totalPasses; pass += 1) {
      const contested: { routeIndex: number; score: number }[] = [];
      for (let oi = 0; oi < routeOrder.length; oi += 1) {
        const r = routeOrder[oi];
        const walk = routeWalks[r];
        if (!walk || walk.length === 0) {
          continue;
        }
        let score = 0;
        for (let i = 0; i < walk.length; i += 1) {
          const eid = walk[i];
          if (world.edgeClearWidth[eid] < 0) {
            ensureEdgeClearance(world, scene, eid);
          }
          const tp = world.edgeTitlePenalty[eid];
          if (tp > 0) {
            score += tp;
          }
          const demand = edgeOcc[eid] * 8;
          if (
            edgeOcc[eid] >= 2 &&
            world.edgeTerminalEntity[eid] < 0 &&
            demand > world.edgeClearWidth[eid] + 4
          ) {
            score += (demand - world.edgeClearWidth[eid]) * 6;
            historyEdge[eid] = Math.min(70, historyEdge[eid] + 18);
          }
          if (i + 1 < walk.length) {
            const nextEid = walk[i + 1];
            const eu = edgeU[eid];
            const v = eu === edgeU[nextEid] || eu === edgeV[nextEid] ? eu : edgeV[eid];
            const perpCount = edgeAxis[eid] === 0 ? vertV[v] : vertH[v];
            if (edgeAxis[eid] === edgeAxis[nextEid] && perpCount > 0) {
              score += CROSSING_COST * perpCount;
              historyVert[v] = Math.min(110, historyVert[v] + 45);
            }
          }
        }
        if (score > 0) {
          contested.push({ routeIndex: r, score });
        }
      }

      if (contested.length === 0) {
        break;
      }
      passesRun += 1;
      contested.sort((a, b) => b.score - a.score || a.routeIndex - b.routeIndex);
      const ripCount = Math.min(contested.length, options.mode === 'commit' ? 24 : 8);
      let improvedAny = false;
      for (let k = 0; k < ripCount; k += 1) {
        const r = contested[k].routeIndex;
        const prevTopo = topologies[r];
        const prevWalk = routeWalks[r];
        if (!prevTopo || !prevWalk) {
          continue;
        }
        removeWalk(r);
        const prevCost = evaluateWalkTrueCost(
          world,
          scene,
          requests[r],
          prevTopo,
          prevWalk,
          edgeOcc,
          vertH,
          vertV,
          vertTurn,
        );
        const spineEdges = collectFamilySpineEdges(families, familySpineByGroup, r);
        const res = searchSingleRouteOnSkeleton(
          world,
          scene,
          requests[r],
          edgeOcc,
          vertH,
          vertV,
          vertTurn,
          historyEdge,
          historyVert,
          spineEdges,
          undefined,
          options.allowFaceFlexibility,
        );
        expandedStates += res.expanded;
        if (res.topology?.planarWalk) {
          const nextCost = evaluateWalkTrueCost(
            world,
            scene,
            requests[r],
            res.topology,
            res.topology.planarWalk,
            edgeOcc,
            vertH,
            vertV,
            vertTurn,
          );
          if (nextCost < prevCost - 1) {
            topologies[r] = res.topology;
            addWalk(r, res.topology.planarWalk);
            improvedAny = true;
            continue;
          }
        }
        topologies[r] = prevTopo;
        addWalk(r, prevWalk);
      }
      if (!improvedAny) {
        break;
      }
    }

    return {
      topologies,
      failures,
      metrics: {
        passes: passesRun,
        expandedStates,
        searchMs: performance.now() - started,
      },
    };
  },

  rerouteSubset(
    world,
    scene,
    requests,
    _families,
    current,
    routeIndexes,
    penalties,
  ): FrontendSearchResult {
    const started = performance.now();
    const sc = world.scratch;
    const edgeOcc = sc.occEdge;
    const vertH = sc.occVertH;
    const vertV = sc.occVertV;
    const vertTurn = sc.occVertTurn;
    edgeOcc.set(world.adoptedEdgeOcc);
    vertH.set(world.adoptedVertH);
    vertV.set(world.adoptedVertV);
    vertTurn.fill(0);

    const ripSingle = routeIndexes.length === 1 ? routeIndexes[0] : -1;
    const ripSet = ripSingle >= 0 ? undefined : new Set(routeIndexes);
    const edgeU = world.edgeU;
    const edgeV = world.edgeV;
    const edgeAxis = world.edgeAxis;

    for (let r = 0; r < current.length; r += 1) {
      if (ripSingle >= 0 ? r === ripSingle : ripSet!.has(r)) {
        continue;
      }
      const walk = current[r]?.planarWalk;
      if (!walk) {
        continue;
      }
      for (let i = 0; i < walk.length; i += 1) {
        const eid = walk[i];
        edgeOcc[eid] += 1;
        if (i + 1 < walk.length) {
          const nextEid = walk[i + 1];
          const eu = edgeU[eid];
          const v = eu === edgeU[nextEid] || eu === edgeV[nextEid] ? eu : edgeV[eid];
          if (edgeAxis[eid] === edgeAxis[nextEid]) {
            if (edgeAxis[eid] === 0) {
              vertH[v] += 1;
            } else {
              vertV[v] += 1;
            }
          } else {
            vertTurn[v] += 1;
          }
        }
      }
    }

    const topologies = [...current];
    const failures: { requestIndex: number; reason: string }[] = [];
    let expandedStates = 0;

    for (let ri = 0; ri < routeIndexes.length; ri += 1) {
      const r = routeIndexes[ri];
      const res = searchSingleRouteOnSkeleton(
        world,
        scene,
        requests[r],
        edgeOcc,
        vertH,
        vertV,
        vertTurn,
        sc.zeroHistEdge,
        sc.zeroHistVert,
        undefined,
        penalties,
        penalties.allowAltFaces === true,
      );
      expandedStates += res.expanded;
      if (res.topology) {
        topologies[r] = res.topology;
      } else {
        failures.push({
          requestIndex: requests[r].requestIndex,
          reason: res.reason ?? 'unreachable',
        });
      }
    }

    return {
      topologies,
      failures,
      metrics: {
        passes: 1,
        expandedStates,
        searchMs: performance.now() - started,
      },
    };
  },
};

function collectFamilySpineEdges(
  families: FamilyPlan,
  spineByGroup: ReadonlyMap<number, { readonly axis: 0 | 1; readonly track: number }>,
  routeIndex: number,
): readonly { readonly axis: 0 | 1; readonly track: number }[] | undefined {
  const gids = families.groupsByRoute[routeIndex];
  if (!gids || gids.length === 0) {
    return undefined;
  }
  let out: { readonly axis: 0 | 1; readonly track: number }[] | undefined;
  for (let i = 0; i < gids.length; i += 1) {
    const s = spineByGroup.get(gids[i]);
    if (s) {
      if (!out) {
        out = [s];
      } else {
        out.push(s);
      }
    }
  }
  return out;
}

function requestApproxDist(scene: RoutingScene, req: OrthogonalRoutingRequest): number {
  let ax: number;
  let ay: number;
  if (isPointEndpoint(req.from)) {
    ax = req.from.x;
    ay = req.from.y;
  } else {
    const e = scene.entities[req.from.entityIndex];
    ax = e.x + e.width * 0.5;
    ay = e.y + e.height * 0.5;
  }
  let bx: number;
  let by: number;
  if (isPointEndpoint(req.to)) {
    bx = req.to.x;
    by = req.to.y;
  } else {
    const e = scene.entities[req.to.entityIndex];
    bx = e.x + e.width * 0.5;
    by = e.y + e.height * 0.5;
  }
  return Math.abs(ax - bx) + Math.abs(ay - by);
}

function searchSingleRouteOnSkeleton(
  world: ChannelSkeletonWorld,
  scene: RoutingScene,
  req: OrthogonalRoutingRequest,
  edgeOcc: Int32Array,
  vertH: Int32Array,
  vertV: Int32Array,
  vertTurn: Int32Array,
  historyEdge: Float64Array,
  historyVert: Float64Array,
  familySpineTracks: readonly { readonly axis: 0 | 1; readonly track: number }[] | undefined,
  penalties: RepairPenalties | undefined,
  allowAltFaces: boolean,
): { topology?: RouteTopology; reason?: string; expanded: number } {
  const sc = world.scratch;
  sc.stamp += 1;
  const stamp = sc.stamp;
  sc.allowedStamp += 1;
  const aStamp = sc.allowedStamp;

  const fromInward = scene.isInwardContainerConnection(req.from, req.to);
  const toInward = scene.isInwardContainerConnection(req.to, req.from);
  const fromEnt = isPointEndpoint(req.from) ? -1 : req.from.entityIndex;
  const toEnt = isPointEndpoint(req.to) ? -1 : req.to.entityIndex;
  const fromParent = fromEnt >= 0 ? scene.parentIndex[fromEnt] : -1;
  const toParent = toEnt >= 0 ? scene.parentIndex[toEnt] : -1;
  const crossContainer = fromParent !== toParent;
  const toNormalAxisNum = isPointEndpoint(req.to)
    ? -1
    : faceNormalAxis(req.to.face) === 'x'
      ? 0
      : 1;

  // Stamp allowed ancestor containers in O(|ancestors|) without allocating a Set!
  const allowedContStamp = sc.allowedContStamp;
  if (fromEnt >= 0) {
    allowedContStamp[fromEnt] = aStamp;
    for (const anc of scene.ancestorSets[fromEnt]) {
      allowedContStamp[anc] = aStamp;
    }
  }
  if (toEnt >= 0) {
    allowedContStamp[toEnt] = aStamp;
    for (const anc of scene.ancestorSets[toEnt]) {
      allowedContStamp[anc] = aStamp;
    }
  }

  // Resolve candidate start attachments.
  const startCandidates: {
    readonly vertexId: number;
    readonly requiredOutDir: number;
    readonly face: Direction | undefined;
    readonly interval: AxisSpan | undefined;
    readonly initCost: number;
  }[] = [];

  const vertDirs = world.vertDirs;
  const hasIncidentEdge = (vid: number): boolean => {
    const base = vid * 4;
    return (
      vertDirs[base] >= 0 ||
      vertDirs[base + 1] >= 0 ||
      vertDirs[base + 2] >= 0 ||
      vertDirs[base + 3] >= 0
    );
  };

  if (isPointEndpoint(req.from)) {
    const vid = world.pointVertexByKey.get(coordKey(req.from.x, req.from.y));
    if (vid !== undefined && hasIncidentEdge(vid)) {
      startCandidates.push({
        vertexId: vid,
        requiredOutDir: 4,
        face: undefined,
        interval: undefined,
        initCost: 0,
      });
    }
  } else {
    const fromEp = req.from;
    const pin = fromEp.authoredTrack ?? fromEp.repairPinTrack;
    const portRange = pin === undefined ? fromEp.portRange : undefined;
    const usableRange = portRange ? portRangeUsableSpan(portRange) : undefined;
    const facesToTry: readonly Direction[] =
      allowAltFaces && pin === undefined && portRange === undefined ? ALL_FACES : [fromEp.face];
    for (let fi = 0; fi < facesToTry.length; fi += 1) {
      const face = facesToTry[fi];
      const list = world.faceAttachments.get(faceKey(fromEp.entityIndex, face, fromInward));
      if (!list) {
        continue;
      }
      const altPen = face === fromEp.face ? 0 : ALT_FACE_PENALTY;
      for (let ai = 0; ai < list.length; ai += 1) {
        const att = list[ai];
        if (pin !== undefined && Math.abs(att.track - pin) > 0.1) {
          continue;
        }
        if (usableRange && (att.track < usableRange[0] - 0.1 || att.track > usableRange[1] + 0.1)) {
          continue;
        }
        const iv: AxisSpan = portRange
          ? (() => {
              const lo = Math.max(att.interval[0], portRange[0]);
              const hi = Math.min(att.interval[1], portRange[1]);
              return hi >= lo ? [lo, hi] : portRange;
            })()
          : att.interval;
        startCandidates.push({
          vertexId: att.vertexId,
          requiredOutDir: att.outDir,
          face,
          interval: iv,
          initCost: (portRange ? (att.pinned ? att.centerPenalty : 1) : att.centerPenalty) + altPen,
        });
      }
    }
  }

  // Resolve candidate goal attachments directly into stamped typed arrays!
  const goalStamp = sc.goalStamp;
  const goalArriveDir = sc.goalArriveDir;
  const goalExtraCost = sc.goalExtraCost;
  const goalFace = sc.goalFace;
  const goalInterval = sc.goalInterval;
  const vertX = world.vertX;
  const vertY = world.vertY;

  let gMinX = Infinity;
  let gMaxX = -Infinity;
  let gMinY = Infinity;
  let gMaxY = -Infinity;
  let goalCount = 0;

  if (isPointEndpoint(req.to)) {
    const vid = world.pointVertexByKey.get(coordKey(req.to.x, req.to.y));
    if (vid !== undefined && hasIncidentEdge(vid)) {
      goalStamp[vid] = stamp;
      goalArriveDir[vid] = -1;
      goalExtraCost[vid] = 0;
      goalFace[vid] = undefined;
      goalInterval[vid] = undefined;
      gMinX = gMaxX = vertX[vid];
      gMinY = gMaxY = vertY[vid];
      goalCount = 1;
    }
  } else {
    const toEp = req.to;
    const pin = toEp.authoredTrack ?? toEp.repairPinTrack;
    const portRange = pin === undefined ? toEp.portRange : undefined;
    const usableRange = portRange ? portRangeUsableSpan(portRange) : undefined;
    const facesToTry: readonly Direction[] =
      allowAltFaces && pin === undefined && portRange === undefined ? ALL_FACES : [toEp.face];
    for (let fi = 0; fi < facesToTry.length; fi += 1) {
      const face = facesToTry[fi];
      const list = world.faceAttachments.get(faceKey(toEp.entityIndex, face, toInward));
      if (!list) {
        continue;
      }
      const altPen = face === toEp.face ? 0 : ALT_FACE_PENALTY;
      for (let ai = 0; ai < list.length; ai += 1) {
        const att = list[ai];
        if (pin !== undefined && Math.abs(att.track - pin) > 0.1) {
          continue;
        }
        if (usableRange && (att.track < usableRange[0] - 0.1 || att.track > usableRange[1] + 0.1)) {
          continue;
        }
        const vid = att.vertexId;
        const extraCost =
          (portRange ? (att.pinned ? att.centerPenalty : 1) : att.centerPenalty) + altPen;
        const iv: AxisSpan = portRange
          ? (() => {
              const lo = Math.max(att.interval[0], portRange[0]);
              const hi = Math.min(att.interval[1], portRange[1]);
              return hi >= lo ? [lo, hi] : portRange;
            })()
          : att.interval;
        if (goalStamp[vid] !== stamp || extraCost < goalExtraCost[vid]) {
          if (goalStamp[vid] !== stamp) {
            goalStamp[vid] = stamp;
            goalCount += 1;
            const vx = vertX[vid];
            const vy = vertY[vid];
            if (vx < gMinX) {
              gMinX = vx;
            }
            if (vx > gMaxX) {
              gMaxX = vx;
            }
            if (vy < gMinY) {
              gMinY = vy;
            }
            if (vy > gMaxY) {
              gMaxY = vy;
            }
          }
          goalArriveDir[vid] = oppositeDir(att.outDir);
          goalExtraCost[vid] = extraCost;
          goalFace[vid] = face;
          goalInterval[vid] = iv;
        }
      }
    }
  }

  if (startCandidates.length === 0 || goalCount === 0) {
    return { reason: 'no-skeleton-attachment', expanded: 0 };
  }

  const needsLabel = req.labelSize !== undefined;
  const labelW = req.labelSize?.width ?? 0;
  const labelH = req.labelSize?.height ?? 0;
  const needLenX = labelW + 20;
  const needCrossX = labelH + 6;
  const needLenY = labelH + 20;
  const needCrossY = labelW + 6;
  const isSelfLoop = fromEnt >= 0 && fromEnt === toEnt;

  const bestCost = sc.bestCost;
  const bestCostStamp = sc.bestCostStamp;
  const vertIsTerm = world.vertIsTerminalFace;
  const vertTermEnt = world.vertTerminalEntity;
  const edgeAxis = world.edgeAxis;
  const edgeU = world.edgeU;
  const edgeV = world.edgeV;
  const edgeTrack = world.edgeTrack;
  const edgeLo = world.edgeLo;
  const edgeHi = world.edgeHi;
  const edgeLength = world.edgeLength;
  const edgeClearWidth = world.edgeClearWidth;
  const edgeStraightRunLen = world.edgeStraightRunLen;
  const edgeNarrowPenalty = world.edgeNarrowPenalty;
  const edgeTitlePenalty = world.edgeTitlePenalty;
  const edgeTermEnt = world.edgeTerminalEntity;
  const edgeCrossed = world.edgeCrossedContainers;

  // Pre-extract avoided segments for fast loop when repair penalties are active.
  let avoidedAxis: Uint8Array | undefined;
  let avoidedTrack: Float64Array | undefined;
  let avoidedLo: Float64Array | undefined;
  let avoidedHi: Float64Array | undefined;
  let avoidedCost: Float64Array | undefined;
  let avoidedCount = 0;
  if (penalties?.avoidedSegments && penalties.avoidedSegments.length > 0) {
    avoidedCount = penalties.avoidedSegments.length;
    avoidedAxis = new Uint8Array(avoidedCount);
    avoidedTrack = new Float64Array(avoidedCount);
    avoidedLo = new Float64Array(avoidedCount);
    avoidedHi = new Float64Array(avoidedCount);
    avoidedCost = new Float64Array(avoidedCount);
    for (let i = 0; i < avoidedCount; i += 1) {
      const seg = penalties.avoidedSegments[i];
      const isX = Math.abs(seg.from.y - seg.to.y) <= 1;
      avoidedAxis[i] = isX ? 0 : 1;
      avoidedTrack[i] = isX ? seg.from.y : seg.from.x;
      avoidedLo[i] = isX ? Math.min(seg.from.x, seg.to.x) : Math.min(seg.from.y, seg.to.y);
      avoidedHi[i] = isX ? Math.max(seg.from.x, seg.to.x) : Math.max(seg.from.y, seg.to.y);
      avoidedCost[i] = seg.cost;
    }
  }
  const regionPenalties =
    penalties && penalties.regionPenalties.length > 0 ? penalties.regionPenalties : undefined;

  let stCount = 0;
  let heapLen = 0;

  const pushState = (
    vid: number,
    dir: number,
    prevAxisDir: number,
    host: number,
    bends: number,
    runLen: number,
    cost: number,
    eid: number,
    parentSid: number,
    startCandIdx: number,
    priority: number,
  ): void => {
    if (stCount >= sc.stCap) {
      growStatePool(sc);
    }
    const sid = stCount++;
    sc.stVert[sid] = vid;
    sc.stDir[sid] = dir;
    sc.stPrevAxisDir[sid] = prevAxisDir;
    sc.stHost[sid] = host;
    sc.stBends[sid] = bends;
    sc.stRunLen[sid] = runLen;
    sc.stCost[sid] = cost;
    sc.stEdge[sid] = eid;
    sc.stParent[sid] = parentSid;
    sc.stStartCand[sid] = startCandIdx;

    if (heapLen >= sc.heapCap) {
      growHeap(sc);
    }
    const hPrio = sc.heapPrio;
    const hState = sc.heapState;
    const stCostArr = sc.stCost;
    let idx = heapLen++;
    while (idx > 0) {
      const parent = (idx - 1) >> 1;
      const pPrio = hPrio[parent];
      if (priority > pPrio) {
        break;
      }
      if (priority === pPrio && cost <= stCostArr[hState[parent]]) {
        break;
      }
      hPrio[idx] = pPrio;
      hState[idx] = hState[parent];
      idx = parent;
    }
    hPrio[idx] = priority;
    hState[idx] = sid;
  };

  let forbidStraightRangePinch = false;
  if (
    !isPointEndpoint(req.from) &&
    !isPointEndpoint(req.to) &&
    req.from.authoredTrack === undefined &&
    req.to.authoredTrack === undefined &&
    req.from.portRange !== undefined &&
    req.to.portRange !== undefined
  ) {
    const [fLo, fHi] = portRangeUsableSpan(req.from.portRange);
    const [tLo, tHi] = portRangeUsableSpan(req.to.portRange);
    if (Math.min(fHi, tHi) - Math.max(fLo, tLo) < 8) {
      forbidStraightRangePinch = true;
    }
  }

  const initHost = needsLabel ? 0 : 1;
  for (let ci = 0; ci < startCandidates.length; ci += 1) {
    const cand = startCandidates[ci];
    const vid = cand.vertexId;
    const dir = cand.requiredOutDir;
    const sk = (vid * 5 + dir) * 2 + initHost;
    if (bestCostStamp[sk] !== stamp || cand.initCost < bestCost[sk]) {
      bestCostStamp[sk] = stamp;
      bestCost[sk] = cand.initCost;
      const vx = vertX[vid];
      const vy = vertY[vid];
      const dx = vx < gMinX ? gMinX - vx : vx > gMaxX ? vx - gMaxX : 0;
      const dy = vy < gMinY ? gMinY - vy : vy > gMaxY ? vy - gMaxY : 0;
      pushState(
        vid,
        dir,
        4,
        initHost,
        0,
        0,
        cand.initCost,
        -1,
        -1,
        ci,
        cand.initCost + (dx + dy) * 0.75,
      );
    }
  }

  let bestGoalSid = -1;
  let bestGoalTotal = Infinity;
  let expanded = 0;

  while (heapLen > 0 && expanded < MAX_EXPANSIONS) {
    const topPrio = sc.heapPrio[0];
    // Admissible heuristic: once minimum f = g + h >= bestGoalTotal, no remaining state can beat it!
    if (topPrio >= bestGoalTotal) {
      break;
    }
    // Pop min from inline binary heap.
    const curSid = sc.heapState[0];
    heapLen -= 1;
    if (heapLen > 0) {
      const hPrio = sc.heapPrio;
      const hState = sc.heapState;
      const stCostArr = sc.stCost;
      const lastSid = hState[heapLen];
      const lastPrio = hPrio[heapLen];
      const lastCost = stCostArr[lastSid];
      let idx = 0;
      let child = 1;
      while (child < heapLen) {
        const right = child + 1;
        if (right < heapLen) {
          const lp = hPrio[child];
          const rp = hPrio[right];
          if (rp < lp || (rp === lp && stCostArr[hState[right]] >= stCostArr[hState[child]])) {
            child = right;
          }
        }
        const cp = hPrio[child];
        if (lastPrio < cp || (lastPrio === cp && lastCost >= stCostArr[hState[child]])) {
          break;
        }
        hPrio[idx] = cp;
        hState[idx] = hState[child];
        idx = child;
        child = (child << 1) + 1;
      }
      hPrio[idx] = lastPrio;
      hState[idx] = lastSid;
    }

    const curCost = sc.stCost[curSid];
    if (curCost >= bestGoalTotal) {
      break;
    }
    const curVert = sc.stVert[curSid];
    const curDir = sc.stDir[curSid];
    const curHost = sc.stHost[curSid];
    const curKey = (curVert * 5 + curDir) * 2 + curHost;
    if (bestCostStamp[curKey] === stamp && curCost > bestCost[curKey] + ORTHOGONAL_EPSILON) {
      continue;
    }
    expanded += 1;

    const curEdge = sc.stEdge[curSid];
    const curBends = sc.stBends[curSid];
    const curRunLen = sc.stRunLen[curSid];

    // Check goal arrival (must have traversed at least 1 edge).
    if (curEdge >= 0 && goalStamp[curVert] === stamp) {
      const reqArr = goalArriveDir[curVert];
      if (
        (reqArr < 0 || reqArr === curDir) &&
        (!isSelfLoop || curBends >= 2) &&
        (!forbidStraightRangePinch || curBends >= 1)
      ) {
        const labelPenalty = needsLabel && curHost === 0 ? NO_LABEL_HOST_PENALTY : 0;
        const parSid = sc.stParent[curSid];
        const alreadyChargedAtTurn =
          parSid >= 0 && sc.stEdge[parSid] >= 0 && curDir !== sc.stDir[parSid];
        const arrivalStubPenalty =
          !alreadyChargedAtTurn && curBends > 0 && curRunLen < 24 ? (24 - curRunLen) * 5.0 : 0;
        const total = curCost + goalExtraCost[curVert] + labelPenalty + arrivalStubPenalty;
        if (total < bestGoalTotal) {
          bestGoalTotal = total;
          bestGoalSid = curSid;
        }
        continue;
      }
    }

    // Never walk THROUGH another solid leaf entity's terminal face vertex as an intermediate point.
    // On a transparent container's face vertex, allow straight pass-through (`nextDir === curDir`)
    // so routes crossing a container border aren't blocked by an unrelated container port, while
    // still forbidding turning directly on the container wall (which would create a touching-cap).
    let mustContinueStraight = false;
    if (
      curEdge >= 0 &&
      vertIsTerm[curVert] === 1 &&
      vertTermEnt[curVert] !== fromEnt &&
      vertTermEnt[curVert] !== toEnt
    ) {
      const termEnt = scene.entities[vertTermEnt[curVert]];
      if (!termEnt || termEnt.isContainer !== true) {
        continue;
      }
      mustContinueStraight = true;
    }

    const curPrevAxisDir = sc.stPrevAxisDir[curSid];
    const curStartCand = sc.stStartCand[curSid];
    const dirBase = curVert * 4;
    const revCurDir = (curDir + 2) & 3;
    const revPrevAxis = curPrevAxisDir !== 4 ? (curPrevAxisDir + 2) & 3 : -1;

    for (let nextDir = 0; nextDir < 4; nextDir += 1) {
      if (mustContinueStraight && nextDir !== curDir) {
        continue;
      }
      if (curEdge === -1 && curDir !== 4 && nextDir !== curDir) {
        continue;
      }
      if (curEdge >= 0 && nextDir === revCurDir) {
        continue;
      }
      const eid = vertDirs[dirBase + nextDir];
      if (eid < 0) {
        continue;
      }
      if (edgeClearWidth[eid] < 0) {
        ensureEdgeClearance(world, scene, eid);
      }

      const eu = edgeU[eid];
      const nextVert = eu === curVert ? edgeV[eid] : eu;
      const eLen = edgeLength[eid];
      const eAxis = edgeAxis[eid];

      const turned = curEdge >= 0 && nextDir !== curDir;
      const nextBends = curBends + (turned ? 1 : 0);
      const nextRunLen = turned ? eLen : curRunLen + eLen;
      const nextPrevAxisDir = turned ? curDir : curPrevAxisDir;
      let bendInc = 0;
      if (turned) {
        bendInc = curBends === 0 ? BEND_COST : EXTRA_BEND_COST;
        if (curBends === 0 && curRunLen < 24) {
          bendInc += (24 - curRunLen) * 5.0;
        } else if (curBends > 0 && curRunLen < 16) {
          bendInc += (16 - curRunLen) * 6.0;
        }
        if (nextDir === revPrevAxis) {
          bendInc += U_TURN_PENALTY;
        }
        if (crossContainer && eAxis !== toNormalAxisNum && edgeTermEnt[eid] < 0) {
          const enc = getEdgeEnclosingContainer(world, scene, eid);
          if (enc >= 0 && (enc === fromParent || enc === toParent)) {
            bendInc += CONTAINER_MARGIN_TURN_COST;
          }
        }
        if (eLen < 24 && goalStamp[nextVert] === stamp) {
          bendInc += (24 - eLen) * 5.0;
        }
      }

      let crossCost = 0;
      if (curEdge >= 0) {
        const perpOcc = (nextDir & 1) === 0 ? vertV[curVert] : vertH[curVert];
        const turnOcc = vertTurn[curVert];
        if (!turned) {
          if (perpOcc > 0) {
            crossCost += CROSSING_COST * perpOcc + historyVert[curVert];
          }
          if (turnOcc > 0) {
            crossCost += TURN_VERTEX_COST * turnOcc;
          }
        } else {
          if (perpOcc > 0) {
            crossCost += 30 * perpOcc + historyVert[curVert] * 0.2;
          }
          if (turnOcc > 0) {
            crossCost += 12 * turnOcc;
          }
        }
      }

      const occ = edgeOcc[eid];
      let congCost = historyEdge[eid];
      const eClearW = edgeClearWidth[eid];
      if (occ > 0) {
        const pressure = ((occ + 1) * 8) / (eClearW > 1 ? eClearW : 1);
        congCost +=
          pressure > 0.9
            ? (pressure - 0.5) * eLen * 2.0 + 70
            : occ * (eLen < 60 ? eLen : 60) * 0.03;
      }

      let contCost = 0;
      const crossed = edgeCrossed[eid];
      if (crossed !== undefined) {
        for (let ci = 0; ci < crossed.length; ci += 1) {
          if (allowedContStamp[crossed[ci]] !== aStamp) {
            contCost += CONTAINER_CROSSING_COST;
          }
        }
      }

      let spineDiscount = 0;
      if (familySpineTracks !== undefined) {
        const eTrack = edgeTrack[eid];
        for (let fi = 0; fi < familySpineTracks.length; fi += 1) {
          const sp = familySpineTracks[fi];
          if (eAxis === sp.axis && Math.abs(eTrack - sp.track) <= 1.5) {
            spineDiscount = turned ? 24 : eLen * 0.22 < 16 ? eLen * 0.22 : 16;
            break;
          }
        }
      }

      let repairCost = 0;
      if (regionPenalties !== undefined) {
        const ax = vertX[eu];
        const ay = vertY[eu];
        const bx = vertX[edgeV[eid]];
        const by = vertY[edgeV[eid]];
        const minX = ax < bx ? ax : bx;
        const maxX = ax > bx ? ax : bx;
        const minY = ay < by ? ay : by;
        const maxY = ay > by ? ay : by;
        for (let ri = 0; ri < regionPenalties.length; ri += 1) {
          const rp = regionPenalties[ri];
          const rect = rp.rect;
          if (
            maxX >= rect.x &&
            minX <= rect.x + rect.width &&
            maxY >= rect.y &&
            minY <= rect.y + rect.height
          ) {
            repairCost += rp.cost;
          }
        }
      }
      if (avoidedCount > 0) {
        const eTrack = edgeTrack[eid];
        const eLo = edgeLo[eid];
        const eHi = edgeHi[eid];
        for (let ai = 0; ai < avoidedCount; ai += 1) {
          if (avoidedAxis![ai] === eAxis && Math.abs(avoidedTrack![ai] - eTrack) <= 10) {
            const ovHi = avoidedHi![ai] < eHi ? avoidedHi![ai] : eHi;
            const ovLo = avoidedLo![ai] > eLo ? avoidedLo![ai] : eLo;
            if (ovHi > ovLo) {
              repairCost += avoidedCost![ai];
            }
          }
        }
      }

      let nextHost = curHost;
      if (needsLabel && nextHost === 0) {
        const needLen = eAxis === 0 ? needLenX : needLenY;
        const needCross = eAxis === 0 ? needCrossX : needCrossY;
        if (edgeStraightRunLen[eid] >= needLen && eClearW >= needCross) {
          nextHost = 1;
        }
      }

      const rawStep =
        eLen -
        spineDiscount +
        bendInc +
        edgeNarrowPenalty[eid] +
        edgeTitlePenalty[eid] +
        contCost +
        crossCost +
        congCost +
        repairCost;
      const nextCost = curCost + (rawStep > 0.5 ? rawStep : 0.5);
      if (nextCost >= bestGoalTotal) {
        continue;
      }

      const nk = (nextVert * 5 + nextDir) * 2 + nextHost;
      if (bestCostStamp[nk] !== stamp || nextCost < bestCost[nk] - ORTHOGONAL_EPSILON) {
        const nvx = vertX[nextVert];
        const nvy = vertY[nextVert];
        const dx = nvx < gMinX ? gMinX - nvx : nvx > gMaxX ? nvx - gMaxX : 0;
        const dy = nvy < gMinY ? gMinY - nvy : nvy > gMaxY ? nvy - gMaxY : 0;
        const nextF = nextCost + (dx + dy) * 0.75;
        if (nextF >= bestGoalTotal) {
          continue;
        }
        bestCostStamp[nk] = stamp;
        bestCost[nk] = nextCost;
        pushState(
          nextVert,
          nextDir,
          nextPrevAxisDir,
          nextHost,
          nextBends,
          nextRunLen,
          nextCost,
          eid,
          curSid,
          curStartCand,
          nextF,
        );
      }
    }
  }

  if (bestGoalSid < 0) {
    return { reason: expanded >= MAX_EXPANSIONS ? 'search-budget' : 'unreachable', expanded };
  }

  // Reconstruct exact polyline & planar edge walk.
  const revPts: XYPoint[] = [];
  const revWalk: number[] = [];
  for (let sid = bestGoalSid; sid >= 0; sid = sc.stParent[sid]) {
    const vid = sc.stVert[sid];
    revPts.push({ x: vertX[vid], y: vertY[vid] });
    const eid = sc.stEdge[sid];
    if (eid >= 0) {
      revWalk.push(eid);
    }
  }
  revPts.reverse();
  revWalk.reverse();

  const startCand = startCandidates[sc.stStartCand[bestGoalSid]];
  const goalVert = sc.stVert[bestGoalSid];
  const gFace = goalFace[goalVert];
  const gInterval = goalInterval[goalVert];

  const resolvedFrom: RouteEndpoint =
    !isPointEndpoint(req.from) && startCand.face && startCand.face !== req.from.face
      ? ({ ...req.from, face: startCand.face } satisfies EntityRouteEndpoint)
      : req.from;
  const resolvedTo: RouteEndpoint =
    !isPointEndpoint(req.to) && gFace && gFace !== req.to.face
      ? ({ ...req.to, face: gFace } satisfies EntityRouteEndpoint)
      : req.to;

  const rawSimplified = simplifyOrthogonalPoints(revPts);
  const collapsedPts = collapseSkeletonMicroJogs(scene, rawSimplified, resolvedFrom, resolvedTo);

  return {
    topology: {
      requestIndex: req.requestIndex,
      from: resolvedFrom,
      to: resolvedTo,
      points: collapsedPts,
      fromInterval: startCand.interval,
      toInterval: gInterval,
      planarWalk: revWalk,
    },
    expanded,
  };
}

const MAX_MICRO_JOG_PX = 28;

/** Count how many container borders a polyline crosses strictly interior to the container span. */
function countPolylineContainerCrossings(scene: RoutingScene, pts: readonly XYPoint[]): number {
  if (scene.containers.length === 0) {
    return 0;
  }
  let count = 0;
  for (let i = 0; i + 1 < pts.length; i += 1) {
    const a = pts[i];
    const b = pts[i + 1];
    const isH = Math.abs(a.y - b.y) <= ORTHOGONAL_EPSILON;
    const lo = isH ? Math.min(a.x, b.x) : Math.min(a.y, b.y);
    const hi = isH ? Math.max(a.x, b.x) : Math.max(a.y, b.y);
    const tr = isH ? a.y : a.x;
    for (let ci = 0; ci < scene.containers.length; ci += 1) {
      const c = scene.entities[scene.containers[ci]];
      const cLo = isH ? c.x : c.y;
      const cHi = isH ? c.x + c.width : c.y + c.height;
      const crossLo = isH ? c.y : c.x;
      const crossHi = isH ? c.y + c.height : c.x + c.width;
      if (tr <= crossLo + ORTHOGONAL_EPSILON || tr >= crossHi - ORTHOGONAL_EPSILON) {
        continue;
      }
      if (lo < cLo - ORTHOGONAL_EPSILON && hi > cLo + ORTHOGONAL_EPSILON) {
        count += 1;
      }
      if (lo < cHi - ORTHOGONAL_EPSILON && hi > cHi + ORTHOGONAL_EPSILON) {
        count += 1;
      }
    }
  }
  return count;
}

/**
 * Collapse unnecessary monotone staircase jogs (`<= 120px`) between two parallel same-direction
 * skeleton rails (e.g. where a MER channel midpoint rail terminates above a shorter table or where
 * stacked tables differ slightly in width) into a single straight segment whenever strictly
 * obstacle-free, terminal-constraint safe, and non-increasing in container border crossings.
 */
function collapseSkeletonMicroJogs(
  scene: RoutingScene,
  initialPoints: readonly XYPoint[],
  from: RouteEndpoint,
  to: RouteEndpoint,
): XYPoint[] {
  let pts = initialPoints.map((p) => ({ x: p.x, y: p.y }));
  if (pts.length < 6) {
    return pts;
  }
  const fromEnt = isPointEndpoint(from) ? -1 : from.entityIndex;
  const toEnt = isPointEndpoint(to) ? -1 : to.entityIndex;
  let curContainerCrossings = countPolylineContainerCrossings(scene, pts);

  const segAxisDir = (a: XYPoint, b: XYPoint): { axis: Axis; dir: 1 | -1; len: number } | null => {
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

  let progress = true;
  let guard = 0;
  while (progress && guard < 8 && pts.length >= 6) {
    progress = false;
    guard += 1;
    // Only collapse strictly interior micro-jogs (leaving terminal face ports untouched).
    for (let k = 2; k + 3 < pts.length; k += 1) {
      const sPrev = segAxisDir(pts[k - 1], pts[k]);
      const sJog = segAxisDir(pts[k], pts[k + 1]);
      const sNext = segAxisDir(pts[k + 1], pts[k + 2]);
      if (!sPrev || !sJog || !sNext) {
        continue;
      }
      if (sPrev.axis !== sNext.axis || sPrev.dir !== sNext.dir || sJog.axis === sPrev.axis) {
        continue;
      }
      if (sJog.len < 0.5 || sJog.len > MAX_MICRO_JOG_PX) {
        continue;
      }

      const mainAxis = sPrev.axis;
      const trackPrev = mainAxis === 'x' ? pts[k].y : pts[k].x;
      const trackNext = mainAxis === 'x' ? pts[k + 1].y : pts[k + 1].x;

      // Try collapsing onto `trackNext` (moving `sPrev`) or onto `trackPrev` (moving `sNext`).
      const tryCollapse = (targetTrack: number, movePrev: boolean): XYPoint[] | null => {
        const cand = pts.map((p) => ({ x: p.x, y: p.y }));
        if (movePrev) {
          const beforeSeg = segAxisDir(pts[k - 2], pts[k - 1]);
          if (!beforeSeg) {
            return null;
          }
          const beforeStart = mainAxis === 'x' ? pts[k - 2].y : pts[k - 2].x;
          if ((targetTrack - beforeStart) * beforeSeg.dir < (k === 2 ? 4 : 2)) {
            return null;
          }
          if (mainAxis === 'x') {
            cand[k - 1].y = targetTrack;
          } else {
            cand[k - 1].x = targetTrack;
          }
          cand.splice(k, 2);
        } else {
          const afterSeg = segAxisDir(pts[k + 2], pts[k + 3]);
          if (!afterSeg) {
            return null;
          }
          const afterEnd = mainAxis === 'x' ? pts[k + 3].y : pts[k + 3].x;
          if ((afterEnd - targetTrack) * afterSeg.dir < (k + 3 === pts.length - 1 ? 4 : 2)) {
            return null;
          }
          if (mainAxis === 'x') {
            cand[k + 2].y = targetTrack;
          } else {
            cand[k + 2].x = targetTrack;
          }
          cand.splice(k, 2);
        }

        const simp = simplifyOrthogonalPoints(cand);
        if (simp.length >= pts.length) {
          return null;
        }
        // Verify every segment is obstacle-free and no interior bend touches any face.
        for (let i = 0; i + 1 < simp.length; i += 1) {
          const ignA = i === 0 ? fromEnt : -1;
          const ignB = i + 1 === simp.length - 1 ? toEnt : -1;
          if (!scene.segmentClear(simp[i], simp[i + 1], ignA, ignB)) {
            return null;
          }
        }
        for (let bi = 1; bi + 1 < simp.length; bi += 1) {
          if (scene.bendTouchesAnyFace(simp[bi])) {
            return null;
          }
        }
        if (countPolylineContainerCrossings(scene, simp) > curContainerCrossings) {
          return null;
        }
        return simp;
      };

      const optA = tryCollapse(trackNext, true);
      const optB = tryCollapse(trackPrev, false);
      const chosen = optA ?? optB;
      if (chosen) {
        pts = chosen;
        curContainerCrossings = countPolylineContainerCrossings(scene, pts);
        progress = true;
        break;
      }
    }
  }
  return pts;
}

function splitRailAroundObstacles(
  scene: RoutingScene,
  axis: Axis,
  track: number,
  t0: number,
  t1: number,
): [number, number][] {
  const blocked: [number, number][] = [];
  const rect: PositionProps =
    axis === 'x'
      ? { x: t0, y: track - 0.5, width: t1 - t0, height: 1 }
      : { x: track - 0.5, y: t0, width: 1, height: t1 - t0 };
  for (const obs of scene.obstaclesInRect(rect)) {
    const o0 = axis === 'x' ? obs.x : obs.y;
    const o1 = o0 + (axis === 'x' ? obs.width : obs.height);
    blocked.push([Math.max(t0, o0), Math.min(t1, o1)]);
  }
  if (blocked.length === 0) {
    return t1 > t0 + ORTHOGONAL_EPSILON ? [[t0, t1]] : [];
  }
  blocked.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const out: [number, number][] = [];
  let cursor = t0;
  for (let i = 0; i < blocked.length; i += 1) {
    const b0 = blocked[i][0];
    const b1 = blocked[i][1];
    if (b0 > cursor + ORTHOGONAL_EPSILON) {
      out.push([cursor, b0]);
    }
    if (b1 > cursor) {
      cursor = b1;
    }
  }
  if (cursor < t1 - ORTHOGONAL_EPSILON) {
    out.push([cursor, t1]);
  }
  return out;
}

/** True uninflated walk cost used by PathFinder to accept ONLY monotonically improving rip-ups. */
function evaluateWalkTrueCost(
  world: ChannelSkeletonWorld,
  scene: RoutingScene,
  req: OrthogonalRoutingRequest,
  topo: RouteTopology,
  walk: readonly number[],
  edgeOcc: Int32Array,
  vertH: Int32Array,
  vertV: Int32Array,
  vertTurn: Int32Array,
): number {
  const sc = world.scratch;
  sc.allowedStamp += 1;
  const aStamp = sc.allowedStamp;
  const allowedContStamp = sc.allowedContStamp;
  const fromEnt = isPointEndpoint(req.from) ? -1 : req.from.entityIndex;
  const toEnt = isPointEndpoint(req.to) ? -1 : req.to.entityIndex;
  if (fromEnt >= 0) {
    allowedContStamp[fromEnt] = aStamp;
    for (const anc of scene.ancestorSets[fromEnt]) {
      allowedContStamp[anc] = aStamp;
    }
  }
  if (toEnt >= 0) {
    allowedContStamp[toEnt] = aStamp;
    for (const anc of scene.ancestorSets[toEnt]) {
      allowedContStamp[anc] = aStamp;
    }
  }

  const edgeAxis = world.edgeAxis;
  const edgeU = world.edgeU;
  const edgeV = world.edgeV;
  const edgeLength = world.edgeLength;
  const edgeClearWidth = world.edgeClearWidth;
  const edgeNarrowPenalty = world.edgeNarrowPenalty;
  const edgeTitlePenalty = world.edgeTitlePenalty;
  const edgeCrossed = world.edgeCrossedContainers;

  let total = 0;
  let routeLen = 0;
  let bends = 0;
  let runLen = 0;

  for (let i = 0; i < walk.length; i += 1) {
    const eid = walk[i];
    if (edgeClearWidth[eid] < 0) {
      ensureEdgeClearance(world, scene, eid);
    }
    const len = edgeLength[eid];
    routeLen += len;
    total += len + edgeNarrowPenalty[eid] + edgeTitlePenalty[eid];

    const crossed = edgeCrossed[eid];
    if (crossed !== undefined) {
      for (let ci = 0; ci < crossed.length; ci += 1) {
        if (allowedContStamp[crossed[ci]] !== aStamp) {
          total += CONTAINER_CROSSING_COST;
        }
      }
    }

    const occ = edgeOcc[eid];
    if (occ > 0) {
      const cw = edgeClearWidth[eid];
      const pressure = ((occ + 1) * 8) / (cw > 1 ? cw : 1);
      total += pressure > 0.9 ? (pressure - 0.5) * len * 2.0 + 70 : occ * 3;
    }

    if (i === 0) {
      runLen = len;
    } else {
      const prevEid = walk[i - 1];
      const eu = edgeU[eid];
      const sharedV = eu === edgeU[prevEid] || eu === edgeV[prevEid] ? eu : edgeV[eid];
      const turned = edgeAxis[eid] !== edgeAxis[prevEid];
      const perpOcc = edgeAxis[eid] === 0 ? vertV[sharedV] : vertH[sharedV];
      const turnOcc = vertTurn[sharedV];
      if (turned) {
        total += bends === 0 ? BEND_COST : EXTRA_BEND_COST;
        if (bends === 0 && runLen < 24) {
          total += (24 - runLen) * 5.0;
        } else if (bends > 0 && runLen < 16) {
          total += (16 - runLen) * 6.0;
        }
        bends += 1;
        runLen = len;
        if (perpOcc > 0) {
          total += 30 * perpOcc;
        }
        if (turnOcc > 0) {
          total += 12 * turnOcc;
        }
      } else {
        runLen += len;
        if (perpOcc > 0) {
          total += CROSSING_COST * perpOcc;
        }
        if (turnOcc > 0) {
          total += TURN_VERTEX_COST * turnOcc;
        }
      }
    }
  }

  if (bends > 0 && runLen < 24) {
    total += (24 - runLen) * 5.0;
  }

  if (topo.points.length >= 2) {
    const p0 = topo.points[0];
    const p1 = topo.points[topo.points.length - 1];
    const direct = Math.abs(p1.x - p0.x) + Math.abs(p1.y - p0.y);
    if (direct > 16) {
      const ratio = routeLen / direct;
      if (ratio > 1.3) {
        total += (ratio - 1.3) * 260;
      }
    }
  }
  return total;
}

/**
 * Safely coalesce wide non-pinned MER rails onto nearby canonical tracks (preferring pinned
 * face rays, strictly inside obstacle-free bounds and off container borders), then merge all
 * overlapping/touching rails per exact track (`Math.round(track * 10)`) so pinned and MER
 * rails on the same track NEVER sever each other!
 */
function mergeRails(rails: RawRail[], parallelContainerWalls: readonly number[]): MergedRail[] {
  if (rails.length === 0) {
    return [];
  }

  const nearWall = (t: number): boolean => {
    for (let i = 0; i < parallelContainerWalls.length; i += 1) {
      if (Math.abs(t - parallelContainerWalls[i]) < 4) {
        return true;
      }
    }
    return false;
  };

  const canonicalTracks: number[] = [];
  const seenCanon = new Set<number>();
  const unpinnedWide: RawRail[] = [];
  for (let i = 0; i < rails.length; i += 1) {
    const r = rails[i];
    if (r.pinned) {
      const tk = Math.round(r.track * 10);
      if (!seenCanon.has(tk)) {
        seenCanon.add(tk);
        canonicalTracks.push(r.track);
      }
    } else if (r.clearHigh - r.clearLow >= 28) {
      unpinnedWide.push(r);
    }
  }
  canonicalTracks.sort((a, b) => a - b);
  unpinnedWide.sort((a, b) => a.track - b.track);

  const extraCanon: number[] = [];
  for (let ui = 0; ui < unpinnedWide.length; ui += 1) {
    const r = unpinnedWide[ui];
    const w = r.clearHigh - r.clearLow;
    const isVeryWide = !r.isWallOffset && w >= 96;
    const wallMargin = isVeryWide ? 24 : r.isWallOffset ? 4 : 10;
    const snapTol = isVeryWide ? Math.min(36, (w - 48) * 0.4) : r.isWallOffset ? 4 : 6;
    const safeLo = r.clearLow + wallMargin;
    const safeHi = r.clearHigh - wallMargin;
    let snapped: number | undefined;
    let bestDist = snapTol + 0.0001;

    const idx = lowerBoundNum(canonicalTracks, r.track - snapTol);
    for (let i = idx; i < canonicalTracks.length; i += 1) {
      const c = canonicalTracks[i];
      if (c > r.track + snapTol) {
        break;
      }
      const d = Math.abs(c - r.track);
      if (d < bestDist && c >= safeLo && c <= safeHi && !nearWall(c)) {
        bestDist = d;
        snapped = c;
      }
    }
    if (snapped === undefined && extraCanon.length > 0) {
      for (let i = extraCanon.length - 1; i >= 0; i -= 1) {
        const c = extraCanon[i];
        if (r.track - c > snapTol) {
          break;
        }
        const d = Math.abs(c - r.track);
        if (d < bestDist && c >= safeLo && c <= safeHi && !nearWall(c)) {
          bestDist = d;
          snapped = c;
        }
      }
    }
    if (snapped !== undefined) {
      r.track = snapped;
    } else {
      extraCanon.push(r.track);
    }
  }

  const byTrack = new Map<number, RawRail[]>();
  for (let i = 0; i < rails.length; i += 1) {
    const r = rails[i];
    const key = Math.round(r.track * 10);
    const list = byTrack.get(key);
    if (list) {
      list.push(r);
    } else {
      byTrack.set(key, [r]);
    }
  }

  const merged: MergedRail[] = [];
  for (const group of byTrack.values()) {
    group.sort((a, b) => a.t0 - b.t0 || a.t1 - b.t1);
    let curT0 = group[0].t0;
    let curT1 = group[0].t1;
    let curTrack = group[0].track;
    let curClearLow = group[0].clearLow;
    let curClearHigh = group[0].clearHigh;
    let curContainer = group[0].containerIndex;
    let curPinned = group[0].pinned;
    let curSources: RawRail[] = [group[0]];

    for (let i = 1; i < group.length; i += 1) {
      const next = group[i];
      if (next.t0 <= curT1 + ORTHOGONAL_EPSILON) {
        if (next.pinned && !curPinned) {
          curTrack = next.track;
        }
        if (next.t1 > curT1) {
          curT1 = next.t1;
        }
        if (next.clearHigh - next.clearLow > curClearHigh - curClearLow) {
          curClearLow = next.clearLow;
          curClearHigh = next.clearHigh;
        }
        if (curContainer < 0 && next.containerIndex >= 0) {
          curContainer = next.containerIndex;
        }
        curPinned = curPinned || next.pinned;
        curSources.push(next);
      } else {
        merged.push({
          axis: group[0].axis,
          track: curTrack,
          t0: curT0,
          t1: curT1,
          clearLow: curClearLow,
          clearHigh: curClearHigh,
          containerIndex: curContainer,
          pinned: curPinned,
          sources: curSources,
        });
        curT0 = next.t0;
        curT1 = next.t1;
        curTrack = next.track;
        curClearLow = next.clearLow;
        curClearHigh = next.clearHigh;
        curContainer = next.containerIndex;
        curPinned = next.pinned;
        curSources = [next];
      }
    }
    merged.push({
      axis: group[0].axis,
      track: curTrack,
      t0: curT0,
      t1: curT1,
      clearLow: curClearLow,
      clearHigh: curClearHigh,
      containerIndex: curContainer,
      pinned: curPinned,
      sources: curSources,
    });
  }
  return merged;
}

function lowerBoundNum(sorted: readonly number[], target: number): number {
  let lo = 0;
  let hi = sorted.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (sorted[mid] < target) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  return lo;
}

function lowerBoundRail(
  sorted: readonly { readonly track: number }[],
  targetTrack: number,
): number {
  let lo = 0;
  let hi = sorted.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (sorted[mid].track < targetTrack) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  return lo;
}

function lowerBoundF64Range(arr: Float64Array, start: number, end: number, target: number): number {
  let lo = start;
  let hi = end;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (arr[mid] < target) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  return lo;
}

function lowerBoundIndexed(sortedIds: Int32Array, values: Float64Array, target: number): number {
  let lo = 0;
  let hi = sortedIds.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (values[sortedIds[mid]] < target) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  return lo;
}

function uniqueSortedCoordsInPlace(values: number[]): number {
  if (values.length <= 1) {
    return values.length;
  }
  values.sort((a, b) => a - b);
  let write = 1;
  let prev = values[0];
  for (let i = 1; i < values.length; i += 1) {
    const v = values[i];
    if (v - prev > 1e-4) {
      values[write++] = v;
      prev = v;
    }
  }
  values.length = write;
  return write;
}
