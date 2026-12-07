import type { AxisSpan, Direction } from '../types.js';

export const LABEL_LINE_CLEARANCE_PX = 4;
export const MIN_TRACK_SEPARATION_PX = 8;
/** Minimum straight runway off a terminal face before a first bend (also used by layered layout column gaps). */
export const TERMINAL_LEAD_PX = 40;
/** Inset from a named port band's top/bottom edges so spread lines stay clear of row dividers. */
export const PORT_RANGE_INSET_PX = 4;
/** Minimum pitch between spread lines inside a port band before collapsing the whole band to mid. */
export const MIN_PORT_RANGE_GAP_PX = 8;

/** Inset inside a port band `[lo, hi]` so spread lines clear the band's top/bottom borders. */
export function portRangeInset(range: AxisSpan): number {
  return Math.min(PORT_RANGE_INSET_PX, Math.max(0, range[1] - range[0]) * 0.15);
}

/** Usable interior interval `[lo + inset, hi - inset]` of a port band. */
export function portRangeUsableSpan(range: AxisSpan): AxisSpan {
  const inset = portRangeInset(range);
  return [range[0] + inset, range[1] - inset];
}

export interface LabelSize {
  readonly width: number;
  readonly height: number;
}

/** Fixed endpoint facts supplied before orthogonal route search. */
export interface EntityRouteEndpoint {
  readonly kind?: 'entity';
  readonly entityIndex: number;
  readonly face: Direction;
  /** Whether this endpoint needs extra clearance for a rendered arrowhead. */
  readonly hasArrowhead?: boolean;
  /** Absolute coordinate on the face's varying axis when the port is hard-pinned to one track. */
  readonly authoredTrack?: number;
  /**
   * Allowable track band `[min, max]` along the face's varying axis (e.g. a named ERD row or
   * header band) when `groupedPinnedPorts` is false and multiple lines fit without collapsing.
   */
  readonly portRange?: AxisSpan;
  /** Hard track constraint used during repair or pin enforcement. */
  readonly repairPinTrack?: number;
  /** Endpoints on the same entity face with this group share one track. */
  readonly portGroup?: number;
}

/**
 * A terminal that is just a point in space — a dragged endpoint mid-gesture or a
 * free ('') connection end anchored by its stored geometry. Fully pinned: search
 * may approach along any direction; emission lands exactly on the point.
 */
export interface PointRouteEndpoint {
  readonly kind: 'point';
  readonly x: number;
  readonly y: number;
  /** Whether this endpoint needs extra clearance for a rendered arrowhead. */
  readonly hasArrowhead?: boolean;
}

export type RouteEndpoint = EntityRouteEndpoint | PointRouteEndpoint;

export function isPointEndpoint(endpoint: RouteEndpoint): endpoint is PointRouteEndpoint {
  return endpoint.kind === 'point';
}

/** One routing job. Human-readable connection identity remains in the batch context. */
export interface RouteSearchRequest {
  readonly requestIndex: number;
  readonly from: RouteEndpoint;
  readonly to: RouteEndpoint;
}
