import { isHorizontal } from '../directionUtils.js';
import type { LayoutManager } from '../LayoutManager.js';
import type { AxisSpan, Direction, LayoutEntity, NewConnection } from '../types.js';
import {
  isPointEndpoint,
  MIN_PORT_RANGE_GAP_PX,
  portRangeInset,
  portRangeUsableSpan,
  type EntityRouteEndpoint,
  type RouteEndpoint,
} from './contract.js';
import { isDirectConnection } from './directLine.js';
import { faceCrossSpan } from './geometry.js';
import { absolutePoint, storedEndpoint } from './points.js';
import type { ConnectionRoutingRequest, EndpointPins } from './routeConnections.js';
import type { Point } from './types.js';

/** The port a table-level attachment uses when the connection stores no port. */
export const HEADER_PORT_ID = 'header';
export { portRangeInset, portRangeUsableSpan };

/**
 * Normalize an explicit `EndpointPins` range argument (`[min, max]` or symmetric `±buffer` px
 * around the pin coordinate) clamped to the entity face's cross-span. Returns `undefined` when
 * absent or degenerate.
 */
export function normalizePinRange(
  pin: Point,
  face: Direction,
  range: AxisSpan | number | undefined,
  entity: LayoutEntity,
): AxisSpan | undefined {
  if (range === undefined) {
    return undefined;
  }
  const fSpan = faceCrossSpan(entity, face);
  let lo: number;
  let hi: number;
  if (typeof range === 'number') {
    if (!Number.isFinite(range) || range <= 0) {
      return undefined;
    }
    const track = isHorizontal(face) ? pin[1] : pin[0];
    lo = Math.max(fSpan[0], track - range);
    hi = Math.min(fSpan[1], track + range);
  } else {
    if (!Number.isFinite(range[0]) || !Number.isFinite(range[1])) {
      return undefined;
    }
    lo = Math.max(fSpan[0], Math.min(range[0], range[1]));
    hi = Math.min(fSpan[1], Math.max(range[0], range[1]));
  }
  return hi - lo > 1e-6 ? [lo, hi] : undefined;
}

/**
 * Pin each side whose entity declares ports to its left or right wall: the named port's
 * mid-row (with its row band as `fromRange`/`toRange` for elbow connections), else the header's
 * for a new table-level attachment (with the header band as its range), else the stored height
 * fraction (exact pin, no range). The wall is the stored one, else the one facing the other end
 * (its entity, or a free end's stored point), and, when its port allows crossover, turns to face
 * the other entity once the two clear horizontally. Stored top/bottom attachments stay exact.
 * A new unnamed end keeps the face it was authored on: a left or right face is its wall, and a
 * top or bottom one is left to the router. A straight or arc line keeps no stored attachment and
 * carries no range, so each of its ends lands squarely at mid-row/mid-header.
 */
export function resolvePortPins(
  layoutManager: LayoutManager,
  connection: NewConnection,
): EndpointPins | undefined {
  const direct = isDirectConnection(connection);
  let pins: EndpointPins | undefined;
  for (const side of ['from', 'to'] as const) {
    const entity = layoutManager.getEntityById(connection[side]);
    if (!entity?.ports) {
      continue;
    }
    const portId = side === 'from' ? connection.fromPortId : connection.toPortId;
    const port = portId ? entity.ports.find(({ id }) => id === portId) : undefined;
    const relativePort = direct
      ? undefined
      : side === 'from'
        ? connection.relativeFromPort
        : connection.relativeToPort;
    const authoredFace =
      !port && !relativePort
        ? side === 'from'
          ? connection.authoredFromFace
          : connection.authoredToFace
        : undefined;
    if (authoredFace === 'up' || authoredFace === 'down') {
      continue;
    }
    pins ??= {};

    // Table-level attachments may be authored on the top or bottom face.
    if (!port && relativePort && relativePort[0] !== 0 && relativePort[0] !== 1) {
      pins[side] = absolutePoint(entity, relativePort);
      continue;
    }

    const header = entity.ports.find(({ id }) => id === HEADER_PORT_ID);
    const otherSide = side === 'from' ? 'to' : 'from';
    const opposite = layoutManager.getEntityById(connection[otherSide]);
    const otherX = opposite
      ? opposite.x + opposite.width / 2
      : storedEndpoint(connection, otherSide)?.[0];
    let useRight = authoredFace
      ? authoredFace === 'right'
      : relativePort?.[0] === 1 ||
        (relativePort?.[0] !== 0 &&
          (otherX === undefined ||
            opposite?.id === entity.id ||
            otherX >= entity.x + entity.width / 2));
    if (
      !authoredFace &&
      (port ?? header)?.allowCrossover &&
      opposite &&
      opposite.id !== entity.id
    ) {
      const buffer = layoutManager.options.marginBetweenEntities;
      if (entity.x + entity.width + buffer < opposite.x) {
        useRight = true;
      } else if (opposite.x + opposite.width + buffer < entity.x) {
        useRight = false;
      }
    }

    const row = port ?? (!relativePort ? header : undefined);
    pins[side] = [
      entity.x + (useRight ? entity.width : 0),
      entity.y + (row ? row.y + row.height / 2 : entity.height * (relativePort?.[1] ?? 0.5)),
    ];
    if (!direct && row && row.height > 0) {
      const lo = Math.max(entity.y, entity.y + row.y);
      const hi = Math.min(entity.y + entity.height, entity.y + row.y + row.height);
      if (hi - lo > 1e-6) {
        if (side === 'from') {
          pins.fromRange = [lo, hi];
        } else {
          pins.toRange = [lo, hi];
        }
      }
    }
  }
  // A self-relationship pinned to one point on both ends has no loop to draw; unpinned, the
  // router draws it as any other self-loop.
  if (
    connection.from === connection.to &&
    pins?.from &&
    pins.to &&
    pins.from[0] === pins.to[0] &&
    pins.from[1] === pins.to[1]
  ) {
    return undefined;
  }
  return pins;
}

/**
 * Resolve port pins for a routing batch. Named row ports and fresh unnamed table-level left/right
 * attachments carry their row/header band (`fromRange`/`toRange`) so the router spreads them
 * strictly inside that band (or collapses overflowing bands to mid) rather than drifting table-level
 * connections onto field rows.
 */
export function resolveBatchPortPins(
  layout: LayoutManager,
  selected: ReadonlyMap<string, ConnectionRoutingRequest>,
): ConnectionRoutingRequest[] {
  const requests: ConnectionRoutingRequest[] = [];
  for (const request of selected.values()) {
    const previous = layout.getConnectionById(request.connection.id);
    const connection = previous ? { ...previous, ...request.connection } : request.connection;
    const pins = request.endpointPins ?? resolvePortPins(layout, connection);
    requests.push({ connection, endpointPins: pins });
  }
  return requests;
}

interface MutableRangeRef {
  readonly reqIndex: number;
  readonly side: 'from' | 'to';
  readonly endpoint: EntityRouteEndpoint;
}

/**
 * Finalize `portRange` / `portGroup` assignments across a routing batch:
 * - When `groupedPinnedPorts` is true: collapse ranged endpoints to band center and group all
 *   coincident pinned endpoints on the same `(entityIndex, face, track)` into one `portGroup`.
 * - When `groupedPinnedPorts` is false:
 *   - A lone endpoint in a `portRange` (with no fixed/incumbent neighbor inside the band) pins
 *     cleanly to the exact band center (preserving fractional mid-rows).
 *   - Multiple endpoints in a `portRange` spread inside `[lo + inset, hi - inset]` whenever
 *     `usable >= (k - 1) * MIN_PORT_RANGE_GAP_PX` (and any overlapping fixed track leaves room).
 *   - Overcrowded bands (too many lines to fit at `MIN_PORT_RANGE_GAP_PX`) collapse all mutable
 *     endpoints in that band to exact band center with a shared `portGroup`.
 */
export function finalizePortRangesAndGroups<
  T extends {
    readonly from: RouteEndpoint;
    readonly to: RouteEndpoint;
    readonly adoptedPoints?: readonly (readonly [number, number])[];
  },
>(requests: readonly (T | undefined)[], groupedPinnedPorts: boolean): (T | undefined)[] {
  if (groupedPinnedPorts) {
    const portGroups = new Map<string, number>();
    const groupEndpoint = (endpoint: RouteEndpoint): RouteEndpoint => {
      if (isPointEndpoint(endpoint)) {
        return endpoint;
      }
      const track =
        endpoint.authoredTrack ??
        (endpoint.portRange !== undefined
          ? (endpoint.portRange[0] + endpoint.portRange[1]) / 2
          : undefined);
      if (track === undefined) {
        return endpoint;
      }
      const key = `${endpoint.entityIndex}:${endpoint.face}:${track}`;
      let portGroup = portGroups.get(key);
      if (portGroup === undefined) {
        portGroup = portGroups.size;
        portGroups.set(key, portGroup);
      }
      return { ...endpoint, authoredTrack: track, portRange: undefined, portGroup };
    };
    return requests.map((req) =>
      req ? { ...req, from: groupEndpoint(req.from), to: groupEndpoint(req.to) } : undefined,
    );
  }

  // Collect fixed/adopted tracks per `(entityIndex, face)` so range capacity accounts for saved
  // or incumbent attachments sitting inside a port band (e.g. a saved header pin plus a new link).
  const fixedTracksByFace = new Map<string, number[]>();
  const recordFixed = (entityIndex: number, face: Direction, track: number): void => {
    const key = `${entityIndex}:${face}`;
    let list = fixedTracksByFace.get(key);
    if (!list) {
      list = [];
      fixedTracksByFace.set(key, list);
    }
    list.push(track);
  };

  const buckets = new Map<
    string,
    { entityIndex: number; face: Direction; range: AxisSpan; refs: MutableRangeRef[] }
  >();

  for (let i = 0; i < requests.length; i += 1) {
    const req = requests[i];
    if (!req) {
      continue;
    }
    const adopted = req.adoptedPoints;
    for (const side of ['from', 'to'] as const) {
      const ep = req[side];
      if (isPointEndpoint(ep)) {
        continue;
      }
      if (adopted && adopted.length >= 2) {
        const pt = side === 'from' ? adopted[0] : adopted[adopted.length - 1];
        recordFixed(ep.entityIndex, ep.face, isHorizontal(ep.face) ? pt[1] : pt[0]);
        continue;
      }
      if (ep.authoredTrack !== undefined && ep.portRange === undefined) {
        recordFixed(ep.entityIndex, ep.face, ep.authoredTrack);
        continue;
      }
      if (ep.portRange !== undefined) {
        const [rLo, rHi] = ep.portRange;
        const bKey = `${ep.entityIndex}:${ep.face}:${rLo.toFixed(1)}:${rHi.toFixed(1)}`;
        let bucket = buckets.get(bKey);
        if (!bucket) {
          bucket = { entityIndex: ep.entityIndex, face: ep.face, range: ep.portRange, refs: [] };
          buckets.set(bKey, bucket);
        }
        bucket.refs.push({ reqIndex: i, side, endpoint: ep });
      }
    }
  }

  const overrides = new Map<string, RouteEndpoint>();
  let nextPortGroup = 0;

  for (const { entityIndex, face, range, refs } of buckets.values()) {
    const [rLo, rHi] = range;
    const mid = (rLo + rHi) / 2;
    const fixedOnFace = fixedTracksByFace.get(`${entityIndex}:${face}`) ?? [];
    const fixedInBand = fixedOnFace.filter((t) => t >= rLo - 1 && t <= rHi + 1);
    const totalCount = refs.length + fixedInBand.length;

    if (totalCount <= 1) {
      // Single connection in this row/header: land cleanly at the exact pin/midpoint (preserving fractional mid-rows).
      const ref = refs[0];
      overrides.set(`${ref.reqIndex}:${ref.side}`, {
        ...ref.endpoint,
        authoredTrack: ref.endpoint.authoredTrack ?? mid,
        portRange: undefined,
      });
      continue;
    }

    const [uLo, uHi] = portRangeUsableSpan(range);
    const usable = uHi - uLo;
    let fits = usable + 1e-6 >= (totalCount - 1) * MIN_PORT_RANGE_GAP_PX;
    if (fits && fixedInBand.length > 0 && refs.length === 1) {
      // Ensure at least one side of the fixed track(s) inside the usable band has room for a gap.
      const sortedFixed = [...fixedInBand].sort((a, b) => a - b);
      let maxSlotRoom = Math.max(sortedFixed[0] - uLo, uHi - sortedFixed[sortedFixed.length - 1]);
      for (let f = 0; f + 1 < sortedFixed.length; f += 1) {
        maxSlotRoom = Math.max(maxSlotRoom, (sortedFixed[f + 1] - sortedFixed[f]) / 2);
      }
      fits = maxSlotRoom + 1e-6 >= MIN_PORT_RANGE_GAP_PX;
    }

    if (fits) {
      // Keep `portRange` unpinned so the router spreads all connections inside the band.
      for (const ref of refs) {
        overrides.set(`${ref.reqIndex}:${ref.side}`, {
          ...ref.endpoint,
          authoredTrack: undefined,
          portRange: range,
          portGroup: undefined,
        });
      }
    } else {
      // Too many lines for this row/header band: collapse all mutable endpoints cleanly to mid.
      const portGroup = nextPortGroup;
      nextPortGroup += 1;
      for (const ref of refs) {
        overrides.set(`${ref.reqIndex}:${ref.side}`, {
          ...ref.endpoint,
          authoredTrack: ref.endpoint.authoredTrack ?? mid,
          portRange: undefined,
          portGroup,
        });
      }
    }
  }

  return requests.map((req, i) => {
    if (!req) {
      return undefined;
    }
    const nextFrom = overrides.get(`${i}:from`);
    const nextTo = overrides.get(`${i}:to`);
    if (!nextFrom && !nextTo) {
      return req;
    }
    return {
      ...req,
      from: nextFrom ?? req.from,
      to: nextTo ?? req.to,
    };
  });
}
