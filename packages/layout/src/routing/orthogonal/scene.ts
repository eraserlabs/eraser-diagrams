import { OPPOSITE_DIRECTION } from '../../directionUtils.js';
import { LayoutManager } from '../../LayoutManager.js';
import { LayoutTree } from '../../LayoutTree.js';
import { clipFacePointToOutline } from '../../outline.js';
import {
  addBufferToRange,
  axisOrthMin,
  axisStart,
  combineRanges,
  makePropsFromRange,
  makeRangeForEntityTextPlacement,
} from '../../rangeUtils.js';
import type {
  Axis,
  AxisSpan,
  Direction,
  LayoutEntity,
  PositionProps,
  XYPoint,
} from '../../types.js';
import { isPointEndpoint, type RouteEndpoint } from '../contract.js';
import { buildExternalTextEntities } from '../externalTextGeometry.js';
import {
  faceCrossSpan,
  faceNormalAxis,
  facePlane,
  outwardSign,
  segmentAxis,
  snapEntitiesToGrid,
  terminalFacePlane,
} from '../geometry.js';
import { terminalDirectionViolation } from '../measure/terminalDirection.js';
import type {
  FaceVisibilityInterval,
  OrthogonalRoutingRequest,
  RoutingSceneView,
  SceneAdoptedSegment,
  SceneGroupTitle,
  SceneObstacle,
} from './types.js';

export const ORTHOGONAL_EPSILON = 1e-6;
const ROOT_BOUNDS_MARGIN_PX = 40;
const FACE_VISIBILITY_LOOKAHEAD_PX = 160;
const MIN_VISIBILITY_INTERVAL_PX = 2;

/**
 * Unpadded physical world shared by all routing frontends and the coupled QP backend.
 * Obstacles are exact whole-pixel body + external-text rectangles (never hard-padded),
 * so narrow legal gaps always stay navigable while clearance is optimized smoothly.
 */
export class RoutingScene implements RoutingSceneView {
  readonly bounds: PositionProps;
  readonly entities: readonly LayoutEntity[];
  readonly sourceEntities: readonly LayoutEntity[];
  readonly obstacles: readonly SceneObstacle[];
  readonly containers: readonly number[];
  readonly groupTitles: readonly SceneGroupTitle[];
  readonly adoptedSegments: readonly SceneAdoptedSegment[];
  readonly parentIndex: Int32Array;
  readonly ancestorSets: readonly ReadonlySet<number>[];

  private readonly obstacleTree = new LayoutTree<SceneObstacle>();
  private readonly titleTree = new LayoutTree<SceneGroupTitle>();
  private readonly adoptedTree = new LayoutTree<SceneAdoptedSegment>();
  private readonly containerTree = new LayoutTree<
    PositionProps & { readonly entityIndex: number }
  >();
  private readonly visibilityCache = new Map<string, readonly FaceVisibilityInterval[]>();

  constructor(layoutManager: LayoutManager, requests: readonly OrthogonalRoutingRequest[]) {
    this.sourceEntities = layoutManager.getEntities();
    this.entities = snapEntitiesToGrid(this.sourceEntities);

    const idToIndex = new Map<string, number>();
    for (let i = 0; i < this.entities.length; i += 1) {
      idToIndex.set(this.entities[i].id, i);
    }

    const parentIndex = new Int32Array(this.entities.length).fill(-1);
    for (let i = 0; i < this.entities.length; i += 1) {
      const cid = this.entities[i].containerId;
      if (cid) {
        const parent = idToIndex.get(cid);
        if (parent !== undefined && parent !== i) {
          parentIndex[i] = parent;
        }
      }
    }
    this.parentIndex = parentIndex;

    const ancestorSets: ReadonlySet<number>[] = new Array(this.entities.length);
    for (let i = 0; i < this.entities.length; i += 1) {
      const set = new Set<number>();
      let cur = parentIndex[i];
      let guard = 0;
      while (cur >= 0 && guard < 64 && !set.has(cur)) {
        set.add(cur);
        cur = parentIndex[cur];
        guard += 1;
      }
      ancestorSets[i] = set;
    }
    this.ancestorSets = ancestorSets;

    const pointRanges = requests
      .flatMap((request) => [request.from, request.to])
      .filter(isPointEndpoint)
      .map(({ x, y }) => ({ minX: x, maxX: x, minY: y, maxY: y }));
    const adoptedRanges = requests.flatMap((request) =>
      (request.adoptedPoints ?? []).map(([x, y]) => ({ minX: x, maxX: x, minY: y, maxY: y })),
    );
    const entityRanges = this.entities.map((e) => ({
      minX: e.x,
      maxX: e.x + e.width,
      minY: e.y,
      maxY: e.y + e.height,
    }));
    const rawBounds =
      entityRanges.length + pointRanges.length + adoptedRanges.length > 0
        ? combineRanges(...entityRanges, ...pointRanges, ...adoptedRanges)
        : { minX: 0, maxX: 0, minY: 0, maxY: 0 };
    this.bounds = makePropsFromRange(addBufferToRange(rawBounds, ROOT_BOUNDS_MARGIN_PX));

    const obstacles: SceneObstacle[] = [];
    const containers: number[] = [];
    const containerRects: (PositionProps & { readonly entityIndex: number })[] = [];
    const groupTitles: SceneGroupTitle[] = [];

    for (let entityIndex = 0; entityIndex < this.entities.length; entityIndex += 1) {
      const entity = this.entities[entityIndex];
      if (entity.width <= 0 || entity.height <= 0) {
        continue;
      }
      if (entity.isContainer === true) {
        containers.push(entityIndex);
        containerRects.push({
          entityIndex,
          x: entity.x,
          y: entity.y,
          width: entity.width,
          height: entity.height,
        });
        const titleRange = makeRangeForEntityTextPlacement(entity);
        if (titleRange && titleRange.maxX > titleRange.minX && titleRange.maxY > titleRange.minY) {
          groupTitles.push({ ...makePropsFromRange(titleRange), entityIndex });
        }
      } else {
        obstacles.push({
          obstacleIndex: obstacles.length,
          entityIndex,
          isExternalText: false,
          x: entity.x,
          y: entity.y,
          width: entity.width,
          height: entity.height,
        });
      }
    }

    const externalTexts = buildExternalTextEntities(this.entities);
    for (const ext of externalTexts) {
      if (ext.isContainer === true || ext.width <= 0 || ext.height <= 0) {
        continue;
      }
      obstacles.push({
        obstacleIndex: obstacles.length,
        entityIndex: ext.entityIndex,
        isExternalText: true,
        x: ext.x,
        y: ext.y,
        width: ext.width,
        height: ext.height,
      });
    }

    this.obstacles = obstacles;
    this.containers = containers;
    this.groupTitles = groupTitles;
    this.obstacleTree.load(obstacles);
    this.containerTree.load(containerRects);
    this.titleTree.load(groupTitles);

    const adoptedSegments: SceneAdoptedSegment[] = [];
    for (const req of requests) {
      if (!req.adoptedPoints || req.adoptedPoints.length < 2) {
        continue;
      }
      for (let i = 0; i + 1 < req.adoptedPoints.length; i += 1) {
        const from: XYPoint = { x: req.adoptedPoints[i][0], y: req.adoptedPoints[i][1] };
        const to: XYPoint = { x: req.adoptedPoints[i + 1][0], y: req.adoptedPoints[i + 1][1] };
        const axis = segmentAxis(from, to);
        if (!axis) {
          continue;
        }
        adoptedSegments.push({
          requestIndex: req.requestIndex,
          from,
          to,
          axis,
          track: axisOrthMin(from, axis),
          x: Math.min(from.x, to.x),
          y: Math.min(from.y, to.y),
          width: Math.abs(to.x - from.x),
          height: Math.abs(to.y - from.y),
        });
      }
    }
    this.adoptedSegments = adoptedSegments;
    this.adoptedTree.load(adoptedSegments);
  }

  /** True if entityA is a strict ancestor container of entityB. */
  isAncestor(ancestorIndex: number, descendantIndex: number): boolean {
    return this.ancestorSets[descendantIndex]?.has(ancestorIndex) ?? false;
  }

  /** Whether an endpoint on `entityIndex` should connect from inside that container (child-to-ancestor). */
  isInwardContainerConnection(endpoint: RouteEndpoint, opposite: RouteEndpoint): boolean {
    if (isPointEndpoint(endpoint)) {
      return false;
    }
    const entity = this.entities[endpoint.entityIndex];
    if (entity?.isContainer !== true) {
      return false;
    }
    if (isPointEndpoint(opposite)) {
      return (
        opposite.x > entity.x + ORTHOGONAL_EPSILON &&
        opposite.x < entity.x + entity.width - ORTHOGONAL_EPSILON &&
        opposite.y > entity.y + ORTHOGONAL_EPSILON &&
        opposite.y < entity.y + entity.height - ORTHOGONAL_EPSILON
      );
    }
    return this.isAncestor(endpoint.entityIndex, opposite.entityIndex);
  }

  /** Deepest container strictly enclosing a point, or -1 if outside all containers. */
  deepestContainerAtPoint(x: number, y: number): number {
    if (this.containers.length === 0) {
      return -1;
    }
    let best = -1;
    let bestArea = Infinity;
    this.containerTree.forEachIntersectingBounds(x, y, x, y, (c) => {
      if (
        x > c.x + ORTHOGONAL_EPSILON &&
        x < c.x + c.width - ORTHOGONAL_EPSILON &&
        y > c.y + ORTHOGONAL_EPSILON &&
        y < c.y + c.height - ORTHOGONAL_EPSILON
      ) {
        const area = c.width * c.height;
        if (area < bestArea) {
          bestArea = area;
          best = c.entityIndex;
        }
      }
    });
    return best;
  }

  /** Deepest container strictly enclosing the interior of a segment, or -1. */
  enclosingContainerForSegment(from: XYPoint, to: XYPoint): number {
    if (this.containers.length === 0) {
      return -1;
    }
    const minX = Math.min(from.x, to.x);
    const maxX = Math.max(from.x, to.x);
    const minY = Math.min(from.y, to.y);
    const maxY = Math.max(from.y, to.y);
    let best = -1;
    let bestArea = Infinity;
    this.containerTree.forEachIntersectingBounds(minX, minY, maxX, maxY, (c) => {
      if (
        minX >= c.x - ORTHOGONAL_EPSILON &&
        maxX <= c.x + c.width + ORTHOGONAL_EPSILON &&
        minY >= c.y - ORTHOGONAL_EPSILON &&
        maxY <= c.y + c.height + ORTHOGONAL_EPSILON
      ) {
        const area = c.width * c.height;
        if (area < bestArea) {
          bestArea = area;
          best = c.entityIndex;
        }
      }
    });
    return best;
  }

  /** Count how many container boundaries a segment crosses (excluding allowed ancestor containers). */
  containerBorderCrossings(
    from: XYPoint,
    to: XYPoint,
    allowedEntityIndexes?: ReadonlySet<number>,
  ): number {
    if (this.containers.length === 0) {
      return 0;
    }
    const minX = Math.min(from.x, to.x);
    const maxX = Math.max(from.x, to.x);
    const minY = Math.min(from.y, to.y);
    const maxY = Math.max(from.y, to.y);
    let crossings = 0;
    this.containerTree.forEachIntersectingBounds(minX, minY, maxX, maxY, (c) => {
      if (allowedEntityIndexes?.has(c.entityIndex)) {
        return;
      }
      if (from.x === to.x) {
        if (from.x > c.x + ORTHOGONAL_EPSILON && from.x < c.x + c.width - ORTHOGONAL_EPSILON) {
          if (minY < c.y - ORTHOGONAL_EPSILON && maxY > c.y + ORTHOGONAL_EPSILON) {
            crossings += 1;
          }
          if (
            minY < c.y + c.height - ORTHOGONAL_EPSILON &&
            maxY > c.y + c.height + ORTHOGONAL_EPSILON
          ) {
            crossings += 1;
          }
        }
      } else if (from.y === to.y) {
        if (from.y > c.y + ORTHOGONAL_EPSILON && from.y < c.y + c.height - ORTHOGONAL_EPSILON) {
          if (minX < c.x - ORTHOGONAL_EPSILON && maxX > c.x + ORTHOGONAL_EPSILON) {
            crossings += 1;
          }
          if (
            minX < c.x + c.width - ORTHOGONAL_EPSILON &&
            maxX > c.x + c.width + ORTHOGONAL_EPSILON
          ) {
            crossings += 1;
          }
        }
      }
    });
    return crossings;
  }

  /** Total overlap length of an orthogonal segment passing through group title rectangles. */
  groupTitleOverlap(from: XYPoint, to: XYPoint): { count: number; length: number } {
    if (this.groupTitles.length === 0) {
      return { count: 0, length: 0 };
    }
    const minX = Math.min(from.x, to.x);
    const maxX = Math.max(from.x, to.x);
    const minY = Math.min(from.y, to.y);
    const maxY = Math.max(from.y, to.y);
    let count = 0;
    let length = 0;
    this.titleTree.forEachIntersectingBounds(minX, minY, maxX, maxY, (title) => {
      if (from.x === to.x) {
        if (
          from.x > title.x + ORTHOGONAL_EPSILON &&
          from.x < title.x + title.width - ORTHOGONAL_EPSILON
        ) {
          const ov = Math.min(maxY, title.y + title.height) - Math.max(minY, title.y);
          if (ov > ORTHOGONAL_EPSILON) {
            count += 1;
            length += ov;
          }
        }
      } else if (from.y === to.y) {
        if (
          from.y > title.y + ORTHOGONAL_EPSILON &&
          from.y < title.y + title.height - ORTHOGONAL_EPSILON
        ) {
          const ov = Math.min(maxX, title.x + title.width) - Math.max(minX, title.x);
          if (ov > ORTHOGONAL_EPSILON) {
            count += 1;
            length += ov;
          }
        }
      }
    });
    return { count, length };
  }

  /** True when the orthogonal segment does not pierce the strict interior of any non-excluded hard obstacle. */
  segmentClear(from: XYPoint, to: XYPoint, excludedEntityA = -1, excludedEntityB = -1): boolean {
    if (from.x !== to.x && from.y !== to.y) {
      return false;
    }
    const minX = Math.min(from.x, to.x);
    const maxX = Math.max(from.x, to.x);
    const minY = Math.min(from.y, to.y);
    const maxY = Math.max(from.y, to.y);
    let clear = true;
    this.obstacleTree.forEachIntersectingBounds(minX, minY, maxX, maxY, (obs) => {
      if (!clear) {
        return;
      }
      if (obs.entityIndex === excludedEntityA || obs.entityIndex === excludedEntityB) {
        return;
      }
      if (segmentPiercesRectStrict(from, to, obs)) {
        clear = false;
      }
    });
    return clear;
  }

  /**
   * True when the orthogonal segment neither pierces nor runs flush along the face of any
   * non-excluded hard obstacle (touching at an endpoint face is excluded via entity IDs).
   */
  segmentClearNoTouch(
    from: XYPoint,
    to: XYPoint,
    excludedEntityA = -1,
    excludedEntityB = -1,
  ): boolean {
    if (from.x !== to.x && from.y !== to.y) {
      return false;
    }
    const minX = Math.min(from.x, to.x);
    const maxX = Math.max(from.x, to.x);
    const minY = Math.min(from.y, to.y);
    const maxY = Math.max(from.y, to.y);
    let clear = true;
    this.obstacleTree.forEachIntersectingBounds(minX, minY, maxX, maxY, (obs) => {
      if (!clear) {
        return;
      }
      if (obs.entityIndex === excludedEntityA || obs.entityIndex === excludedEntityB) {
        return;
      }
      if (segmentTouchesOrPiercesRect(from, to, obs)) {
        clear = false;
      }
    });
    return clear;
  }

  /**
   * Exact connected obstacle-free cross-axis bounds `[lo, hi]` for a run along `axis`
   * spanning `[travelLow, travelHigh]` at `track`. Also returns optional container-clipped
   * bounds `[innerLo, innerHi]` if the run stays strictly inside a container.
   */
  clearTrackBounds(
    axis: Axis,
    travelStart: number,
    travelEnd: number,
    track: number,
    excludedEntityA = -1,
    excludedEntityB = -1,
    respectContainerWalls = false,
  ):
    | {
        readonly lower: number;
        readonly upper: number;
        readonly lowIsWall: boolean;
        readonly highIsWall: boolean;
        readonly containerLower: number;
        readonly containerUpper: number;
        readonly containerLowIsWall: boolean;
        readonly containerHighIsWall: boolean;
      }
    | undefined {
    const lowTravel = Math.min(travelStart, travelEnd);
    const highTravel = Math.max(travelStart, travelEnd);
    const worldLow = axis === 'x' ? this.bounds.y : this.bounds.x;
    const worldHigh = worldLow + (axis === 'x' ? this.bounds.height : this.bounds.width);
    let lower = worldLow;
    let upper = worldHigh;
    let lowIsWall = false;
    let highIsWall = false;
    let blocked = false;

    // Slight +/-2px travel slack catches corner-adjacent leaf faces (matching SPAN_SLACK_PX=2 wall-touch check).
    const slackLow = lowTravel - 2;
    const slackHigh = highTravel + 2;

    this.obstacleTree.forEachIntersectingBounds(
      axis === 'x' ? slackLow : worldLow,
      axis === 'x' ? worldLow : slackLow,
      axis === 'x' ? slackHigh : worldHigh,
      axis === 'x' ? worldHigh : slackHigh,
      (obs) => {
        if (blocked) {
          return;
        }
        if (obs.entityIndex === excludedEntityA || obs.entityIndex === excludedEntityB) {
          return;
        }
        const t0 = axis === 'x' ? obs.x : obs.y;
        const t1 = t0 + (axis === 'x' ? obs.width : obs.height);
        const strictOverlap =
          highTravel - lowTravel <= ORTHOGONAL_EPSILON
            ? lowTravel > t0 + ORTHOGONAL_EPSILON && lowTravel < t1 - ORTHOGONAL_EPSILON
            : Math.min(t1, highTravel) - Math.max(t0, lowTravel) > ORTHOGONAL_EPSILON;
        const slackOverlap = Math.min(t1, slackHigh) - Math.max(t0, slackLow) > ORTHOGONAL_EPSILON;
        if (!slackOverlap) {
          return;
        }
        const c0 = axis === 'x' ? obs.y : obs.x;
        const c1 = c0 + (axis === 'x' ? obs.height : obs.width);
        if (c1 <= track + ORTHOGONAL_EPSILON) {
          if (c1 > lower) {
            lower = c1;
            lowIsWall = true;
          }
        } else if (c0 >= track - ORTHOGONAL_EPSILON) {
          if (c0 < upper) {
            upper = c0;
            highIsWall = true;
          }
        } else if (strictOverlap) {
          blocked = true;
        }
      },
    );

    if (blocked || track < lower - ORTHOGONAL_EPSILON || track > upper + ORTHOGONAL_EPSILON) {
      return undefined;
    }

    let containerLower = lower;
    let containerUpper = upper;
    let containerLowIsWall = lowIsWall;
    let containerHighIsWall = highIsWall;
    if (respectContainerWalls && this.containers.length > 0) {
      this.containerTree.forEachIntersectingBounds(
        axis === 'x' ? slackLow : lower,
        axis === 'x' ? lower : slackLow,
        axis === 'x' ? slackHigh : upper,
        axis === 'x' ? upper : slackHigh,
        (c) => {
          const t0 = axis === 'x' ? c.x : c.y;
          const t1 = t0 + (axis === 'x' ? c.width : c.height);
          const overlapsTravel =
            Math.min(t1, slackHigh) - Math.max(t0, slackLow) > ORTHOGONAL_EPSILON;
          if (!overlapsTravel) {
            return;
          }
          const c0 = axis === 'x' ? c.y : c.x;
          const c1 = c0 + (axis === 'x' ? c.height : c.width);
          if (c0 <= track + ORTHOGONAL_EPSILON && c0 > containerLower) {
            containerLower = c0;
            containerLowIsWall = true;
          }
          if (c0 >= track - ORTHOGONAL_EPSILON && c0 < containerUpper) {
            containerUpper = c0;
            containerHighIsWall = true;
          }
          if (c1 <= track + ORTHOGONAL_EPSILON && c1 > containerLower) {
            containerLower = c1;
            containerLowIsWall = true;
          }
          if (c1 >= track - ORTHOGONAL_EPSILON && c1 < containerUpper) {
            containerUpper = c1;
            containerHighIsWall = true;
          }
        },
      );
    }

    return {
      lower,
      upper,
      lowIsWall,
      highIsWall,
      containerLower,
      containerUpper,
      containerLowIsWall,
      containerHighIsWall,
    };
  }

  /**
   * Maximum obstacle-free distance along a cardinal ray from `origin` in `direction`,
   * up to the world bounds.
   */
  rayDistance(
    origin: XYPoint,
    direction: Direction,
    excludedEntityA = -1,
    excludedEntityB = -1,
  ): number {
    const axis = faceNormalAxis(direction);
    const sign = outwardSign(direction);
    const startCoord = axisStart(origin, axis);
    const crossCoord = axisOrthMin(origin, axis);
    const boundLow = axis === 'x' ? this.bounds.x : this.bounds.y;
    const boundHigh = boundLow + (axis === 'x' ? this.bounds.width : this.bounds.height);
    let best = sign > 0 ? boundHigh - startCoord : startCoord - boundLow;
    if (best <= 0) {
      return 0;
    }

    const qMinX =
      axis === 'x' ? (sign > 0 ? startCoord : boundLow) : crossCoord - ORTHOGONAL_EPSILON;
    const qMaxX =
      axis === 'x' ? (sign > 0 ? boundHigh : startCoord) : crossCoord + ORTHOGONAL_EPSILON;
    const qMinY =
      axis === 'y' ? (sign > 0 ? startCoord : boundLow) : crossCoord - ORTHOGONAL_EPSILON;
    const qMaxY =
      axis === 'y' ? (sign > 0 ? boundHigh : startCoord) : crossCoord + ORTHOGONAL_EPSILON;

    this.obstacleTree.forEachIntersectingBounds(qMinX, qMinY, qMaxX, qMaxY, (obs) => {
      if (obs.entityIndex === excludedEntityA || obs.entityIndex === excludedEntityB) {
        return;
      }
      const c0 = axis === 'x' ? obs.y : obs.x;
      const c1 = c0 + (axis === 'x' ? obs.height : obs.width);
      if (crossCoord <= c0 + ORTHOGONAL_EPSILON || crossCoord >= c1 - ORTHOGONAL_EPSILON) {
        return;
      }
      const t0 = axis === 'x' ? obs.x : obs.y;
      const t1 = t0 + (axis === 'x' ? obs.width : obs.height);
      if (sign > 0) {
        if (t1 > startCoord + ORTHOGONAL_EPSILON) {
          const dist = Math.max(0, t0 - startCoord);
          if (dist < best) {
            best = dist;
          }
        }
      } else if (t0 < startCoord - ORTHOGONAL_EPSILON) {
        const dist = Math.max(0, startCoord - t1);
        if (dist < best) {
          best = dist;
        }
      }
    });
    return Math.max(0, best);
  }

  /** Query all hard obstacles strictly overlapping `rect`. */
  obstaclesInRect(
    rect: PositionProps,
    excludedEntityA = -1,
    excludedEntityB = -1,
  ): SceneObstacle[] {
    const out: SceneObstacle[] = [];
    this.obstacleTree.forEachIntersectingBounds(
      rect.x,
      rect.y,
      rect.x + rect.width,
      rect.y + rect.height,
      (obs) => {
        if (obs.entityIndex === excludedEntityA || obs.entityIndex === excludedEntityB) {
          return;
        }
        if (
          Math.min(rect.x + rect.width, obs.x + obs.width) >
            Math.max(rect.x, obs.x) + ORTHOGONAL_EPSILON &&
          Math.min(rect.y + rect.height, obs.y + obs.height) >
            Math.max(rect.y, obs.y) + ORTHOGONAL_EPSILON
        ) {
          out.push(obs);
        }
      },
    );
    return out;
  }

  /** Count hard obstacles strictly overlapping `rect` without allocating a result array. */
  countObstaclesInRect(rect: PositionProps, excludedEntityA = -1, excludedEntityB = -1): number {
    let count = 0;
    const rx2 = rect.x + rect.width;
    const ry2 = rect.y + rect.height;
    this.obstacleTree.forEachIntersectingBounds(rect.x, rect.y, rx2, ry2, (obs) => {
      if (obs.entityIndex === excludedEntityA || obs.entityIndex === excludedEntityB) {
        return;
      }
      if (
        Math.min(rx2, obs.x + obs.width) > Math.max(rect.x, obs.x) + ORTHOGONAL_EPSILON &&
        Math.min(ry2, obs.y + obs.height) > Math.max(rect.y, obs.y) + ORTHOGONAL_EPSILON
      ) {
        count += 1;
      }
    });
    return count;
  }

  /** Fast early-exit check for whether any hard obstacle strictly overlaps `rect`. */
  hasObstacleInRect(rect: PositionProps, excludedEntityA = -1, excludedEntityB = -1): boolean {
    let hit = false;
    const rx2 = rect.x + rect.width;
    const ry2 = rect.y + rect.height;
    this.obstacleTree.forEachIntersectingBounds(rect.x, rect.y, rx2, ry2, (obs) => {
      if (hit || obs.entityIndex === excludedEntityA || obs.entityIndex === excludedEntityB) {
        return;
      }
      if (
        Math.min(rx2, obs.x + obs.width) > Math.max(rect.x, obs.x) + ORTHOGONAL_EPSILON &&
        Math.min(ry2, obs.y + obs.height) > Math.max(rect.y, obs.y) + ORTHOGONAL_EPSILON
      ) {
        hit = true;
      }
    });
    return hit;
  }

  /** Query all container boxes whose border intersects `rect` (used for label containment). */
  rectCrossesContainerBorder(rect: PositionProps): boolean {
    if (this.containers.length === 0) {
      return false;
    }
    let crosses = false;
    this.containerTree.forEachIntersectingBounds(
      rect.x,
      rect.y,
      rect.x + rect.width,
      rect.y + rect.height,
      (c) => {
        if (crosses) {
          return;
        }
        const rx2 = rect.x + rect.width;
        const ry2 = rect.y + rect.height;
        const cx2 = c.x + c.width;
        const cy2 = c.y + c.height;
        const overlapsX = Math.min(rx2, cx2) > Math.max(rect.x, c.x) + ORTHOGONAL_EPSILON;
        const overlapsY = Math.min(ry2, cy2) > Math.max(rect.y, c.y) + ORTHOGONAL_EPSILON;
        if (!overlapsX || !overlapsY) {
          return;
        }
        const strictlyInside =
          rect.x > c.x + ORTHOGONAL_EPSILON &&
          rx2 < cx2 - ORTHOGONAL_EPSILON &&
          rect.y > c.y + ORTHOGONAL_EPSILON &&
          ry2 < cy2 - ORTHOGONAL_EPSILON;
        if (!strictlyInside) {
          crosses = true;
        }
      },
    );
    return crosses;
  }

  /** Query adopted incumbent segments intersecting `rect`. */
  adoptedInRect(rect: PositionProps): SceneAdoptedSegment[] {
    const out: SceneAdoptedSegment[] = [];
    this.adoptedTree.forEachIntersectingBounds(
      rect.x,
      rect.y,
      rect.x + rect.width,
      rect.y + rect.height,
      (seg) => out.push(seg),
    );
    return out;
  }

  /**
   * Partition an entity face into maximal unobstructed visibility intervals based on
   * nearby obstacles in the outward (or inward for child-to-ancestor container edges) direction.
   * Directly solves the "tall shape with blocked middle" problem without pixel sampling.
   */
  faceVisibilityIntervals(
    entityIndex: number,
    face: Direction,
    inward = false,
  ): readonly FaceVisibilityInterval[] {
    const cacheKey = `${entityIndex}:${face}:${inward ? 1 : 0}`;
    const cached = this.visibilityCache.get(cacheKey);
    if (cached) {
      return cached;
    }

    const entity = this.entities[entityIndex];
    const axis = faceNormalAxis(face);
    const sign = (inward ? -outwardSign(face) : outwardSign(face)) as 1 | -1;
    const plane = inward ? facePlane(entity, face) : terminalFacePlane(entity, face);
    const [faceLo, faceHi] = faceCrossSpan(entity, face);

    const boundLow = axis === 'x' ? this.bounds.x : this.bounds.y;
    const boundHigh = boundLow + (axis === 'x' ? this.bounds.width : this.bounds.height);
    const maxDist = sign > 0 ? boundHigh - plane : plane - boundLow;
    const lookahead = Math.min(maxDist, FACE_VISIBILITY_LOOKAHEAD_PX);

    // Collect cross-axis split cuts from obstacles lying in front of the face.
    const cuts = new Set<number>([faceLo, faceHi]);
    const qTravelLo = sign > 0 ? plane : plane - lookahead;
    const qTravelHi = sign > 0 ? plane + lookahead : plane;

    const nearObs: { c0: number; c1: number; dist: number }[] = [];
    this.obstacleTree.forEachIntersectingBounds(
      axis === 'x' ? qTravelLo : faceLo,
      axis === 'x' ? faceLo : qTravelLo,
      axis === 'x' ? qTravelHi : faceHi,
      axis === 'x' ? faceHi : qTravelHi,
      (obs) => {
        if (obs.entityIndex === entityIndex) {
          return;
        }
        const c0 = axis === 'x' ? obs.y : obs.x;
        const c1 = c0 + (axis === 'x' ? obs.height : obs.width);
        if (c1 <= faceLo + ORTHOGONAL_EPSILON || c0 >= faceHi - ORTHOGONAL_EPSILON) {
          return;
        }
        const t0 = axis === 'x' ? obs.x : obs.y;
        const t1 = t0 + (axis === 'x' ? obs.width : obs.height);
        let dist: number;
        if (sign > 0) {
          if (t1 <= plane + ORTHOGONAL_EPSILON) {
            return;
          }
          dist = Math.max(0, t0 - plane);
        } else {
          if (t0 >= plane - ORTHOGONAL_EPSILON) {
            return;
          }
          dist = Math.max(0, plane - t1);
        }
        nearObs.push({ c0: Math.max(faceLo, c0), c1: Math.min(faceHi, c1), dist });
        if (c0 > faceLo + MIN_VISIBILITY_INTERVAL_PX && c0 < faceHi - MIN_VISIBILITY_INTERVAL_PX) {
          cuts.add(c0);
        }
        if (c1 > faceLo + MIN_VISIBILITY_INTERVAL_PX && c1 < faceHi - MIN_VISIBILITY_INTERVAL_PX) {
          cuts.add(c1);
        }
      },
    );

    const sortedCuts = [...cuts].sort((a, b) => a - b);
    const raw: FaceVisibilityInterval[] = [];
    for (let i = 0; i + 1 < sortedCuts.length; i += 1) {
      const lo = sortedCuts[i];
      const hi = sortedCuts[i + 1];
      if (hi - lo <= ORTHOGONAL_EPSILON) {
        continue;
      }
      const mid = (lo + hi) / 2;
      let clearDepth = maxDist;
      for (const obs of nearObs) {
        if (mid > obs.c0 + ORTHOGONAL_EPSILON && mid < obs.c1 - ORTHOGONAL_EPSILON) {
          if (obs.dist < clearDepth) {
            clearDepth = obs.dist;
          }
        }
      }
      if (clearDepth > ORTHOGONAL_EPSILON) {
        raw.push({ span: [lo, hi], clearDepth, inward });
      }
    }

    // Merge adjacent intervals whose clear depths are essentially identical (e.g. both open).
    const merged: FaceVisibilityInterval[] = [];
    for (const item of raw) {
      const prev = merged[merged.length - 1];
      if (
        prev &&
        Math.abs(prev.span[1] - item.span[0]) <= ORTHOGONAL_EPSILON &&
        (Math.abs(prev.clearDepth - item.clearDepth) <= 8 ||
          (prev.clearDepth >= 80 && item.clearDepth >= 80))
      ) {
        merged[merged.length - 1] = {
          span: [prev.span[0], item.span[1]],
          clearDepth: Math.min(prev.clearDepth, item.clearDepth),
          inward,
        };
      } else {
        merged.push(item);
      }
    }

    // If completely blocked right at the face, fall back to full face with depth 0 so caller can handle.
    const result =
      merged.length > 0 ? merged : [{ span: [faceLo, faceHi] as AxisSpan, clearDepth: 0, inward }];
    this.visibilityCache.set(cacheKey, result);
    return result;
  }

  /**
   * True when a bend point `(x, y)` sits flush (within 0.5px) on ANY entity face
   * (leaf OR container) within `SPAN_SLACK_PX = 2` of its span. Used to prevent
   * `touching-cap` F failures.
   */
  bendTouchesAnyFace(pt: XYPoint, excludedEntityA = -1, excludedEntityB = -1): boolean {
    const slack = 2.01;
    const minX = pt.x - slack;
    const minY = pt.y - slack;
    const maxX = pt.x + slack;
    const maxY = pt.y + slack;
    let touched = false;
    const checkRect = (e: PositionProps & { readonly entityIndex: number }): void => {
      if (touched || e.entityIndex === excludedEntityA || e.entityIndex === excludedEntityB) {
        return;
      }
      if (
        (Math.abs(pt.x - e.x) <= 0.5 || Math.abs(pt.x - (e.x + e.width)) <= 0.5) &&
        pt.y >= e.y - slack &&
        pt.y <= e.y + e.height + slack
      ) {
        touched = true;
        return;
      }
      if (
        (Math.abs(pt.y - e.y) <= 0.5 || Math.abs(pt.y - (e.y + e.height)) <= 0.5) &&
        pt.x >= e.x - slack &&
        pt.x <= e.x + e.width + slack
      ) {
        touched = true;
      }
    };
    this.obstacleTree.forEachIntersectingBounds(minX, minY, maxX, maxY, (obs) => {
      if (!obs.isExternalText) {
        checkRect(obs);
      }
    });
    if (!touched && this.containers.length > 0) {
      this.containerTree.forEachIntersectingBounds(minX, minY, maxX, maxY, checkRect);
    }
    return touched;
  }

  /** Re-anchor an emitted terminal endpoint to its exact unsnapped source face & outline. */
  emittedEndpointPoint(endpoint: RouteEndpoint, track: number, inward = false): XYPoint {
    if (isPointEndpoint(endpoint)) {
      return { x: endpoint.x, y: endpoint.y };
    }
    const source = this.sourceEntities[endpoint.entityIndex];
    const plane = inward
      ? facePlane(source, endpoint.face)
      : terminalFacePlane(source, endpoint.face);
    const point =
      endpoint.face === 'left' || endpoint.face === 'right'
        ? { x: plane, y: track }
        : { x: track, y: plane };
    if (inward || plane !== facePlane(source, endpoint.face)) {
      return point;
    }
    return clipFacePointToOutline(source, endpoint.face, point);
  }
  /** Count how many container borders an orthogonal polyline crosses strictly interior to the container span. */
  countContainerCrossings(pts: readonly XYPoint[]): number {
    if (this.containers.length === 0) {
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
      for (let ci = 0; ci < this.containers.length; ci += 1) {
        const c = this.entities[this.containers[ci]];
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

  /** Count group-title overlaps along a polyline. */
  countTitleHits(pts: readonly XYPoint[]): number {
    let hits = 0;
    for (let i = 0; i + 1 < pts.length; i += 1) {
      hits += this.groupTitleOverlap(pts[i], pts[i + 1]).count;
    }
    return hits;
  }

  /** True when a polyline obeys terminal directions, clears obstacles, and keeps bends off faces. */
  isRouteGeomValid(pts: readonly XYPoint[], from: RouteEndpoint, to: RouteEndpoint): boolean {
    if (pts.length < 2) {
      return false;
    }
    if (
      (!isPointEndpoint(from) &&
        !this.isInwardContainerConnection(from, to) &&
        terminalDirectionViolation(pts, from.face, 'from')) ||
      (!isPointEndpoint(to) &&
        !this.isInwardContainerConnection(to, from) &&
        terminalDirectionViolation(pts, to.face, 'to'))
    ) {
      return false;
    }
    const fromEnt = isPointEndpoint(from) ? -1 : from.entityIndex;
    const toEnt = isPointEndpoint(to) ? -1 : to.entityIndex;
    for (let i = 0; i + 1 < pts.length; i += 1) {
      if (
        !this.segmentClear(
          pts[i],
          pts[i + 1],
          i === 0 ? fromEnt : -1,
          i + 1 === pts.length - 1 ? toEnt : -1,
        )
      ) {
        return false;
      }
    }
    for (let bi = 1; bi + 1 < pts.length; bi += 1) {
      if (this.bendTouchesAnyFace(pts[bi])) {
        return false;
      }
    }
    return true;
  }

  /** Forward slab `[minBack, maxBack]` along the opposing face axis when `from` and `to` face each other. */
  forwardWrapSlab(
    from: RouteEndpoint,
    to: RouteEndpoint,
  ): { readonly axisNum: 0 | 1; readonly minBack: number; readonly maxBack: number } | undefined {
    if (
      isPointEndpoint(from) ||
      isPointEndpoint(to) ||
      from.entityIndex === to.entityIndex ||
      to.face !== OPPOSITE_DIRECTION[from.face]
    ) {
      return undefined;
    }
    const fEnt = this.entities[from.entityIndex];
    const tEnt = this.entities[to.entityIndex];
    const sign = outwardSign(from.face);
    const fPlane = terminalFacePlane(fEnt, from.face);
    const tPlane = terminalFacePlane(tEnt, to.face);
    if ((tPlane - fPlane) * sign <= ORTHOGONAL_EPSILON) {
      return undefined;
    }
    const axisNum: 0 | 1 = faceNormalAxis(from.face) === 'x' ? 0 : 1;
    const fBack =
      axisNum === 0
        ? sign > 0
          ? fEnt.x
          : fEnt.x + fEnt.width
        : sign > 0
          ? fEnt.y
          : fEnt.y + fEnt.height;
    const tBack =
      axisNum === 0
        ? sign > 0
          ? tEnt.x + tEnt.width
          : tEnt.x
        : sign > 0
          ? tEnt.y + tEnt.height
          : tEnt.y;
    return { axisNum, minBack: Math.min(fBack, tBack), maxBack: Math.max(fBack, tBack) };
  }
}

export function segmentPiercesRectStrict(from: XYPoint, to: XYPoint, rect: PositionProps): boolean {
  if (from.x === to.x && from.y === to.y) {
    return (
      from.x > rect.x + ORTHOGONAL_EPSILON &&
      from.x < rect.x + rect.width - ORTHOGONAL_EPSILON &&
      from.y > rect.y + ORTHOGONAL_EPSILON &&
      from.y < rect.y + rect.height - ORTHOGONAL_EPSILON
    );
  }
  if (from.x === to.x) {
    return (
      from.x > rect.x + ORTHOGONAL_EPSILON &&
      from.x < rect.x + rect.width - ORTHOGONAL_EPSILON &&
      Math.min(Math.max(from.y, to.y), rect.y + rect.height) -
        Math.max(Math.min(from.y, to.y), rect.y) >
        ORTHOGONAL_EPSILON
    );
  }
  return (
    from.y > rect.y + ORTHOGONAL_EPSILON &&
    from.y < rect.y + rect.height - ORTHOGONAL_EPSILON &&
    Math.min(Math.max(from.x, to.x), rect.x + rect.width) -
      Math.max(Math.min(from.x, to.x), rect.x) >
      ORTHOGONAL_EPSILON
  );
}

export function segmentTouchesOrPiercesRect(
  from: XYPoint,
  to: XYPoint,
  rect: PositionProps,
): boolean {
  if (from.x === to.x) {
    return (
      from.x >= rect.x - ORTHOGONAL_EPSILON &&
      from.x <= rect.x + rect.width + ORTHOGONAL_EPSILON &&
      Math.min(Math.max(from.y, to.y), rect.y + rect.height) -
        Math.max(Math.min(from.y, to.y), rect.y) >
        ORTHOGONAL_EPSILON
    );
  }
  return (
    from.y >= rect.y - ORTHOGONAL_EPSILON &&
    from.y <= rect.y + rect.height + ORTHOGONAL_EPSILON &&
    Math.min(Math.max(from.x, to.x), rect.x + rect.width) -
      Math.max(Math.min(from.x, to.x), rect.x) >
      ORTHOGONAL_EPSILON
  );
}
