import type { Direction } from '../types.js';

export const LABEL_LINE_CLEARANCE_PX = 4;
export const MIN_TRACK_SEPARATION_PX = 8;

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
  /** Absolute coordinate on the face's varying axis when the port is authored. */
  readonly authoredTrack?: number;
  /** Hard track constraint used during repair or pin enforcement. */
  readonly repairPinTrack?: number;
  /** Soft attachment ideal derived from entity-owned port geometry after face selection. */
  readonly preferredTrack?: number;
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
