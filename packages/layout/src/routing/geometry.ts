import type { Axis, AxisSpan, Direction, LayoutEntity, PositionProps, XYPoint } from '../types.js';
import {
  axisOrthMax,
  axisOrthMin,
  makePropsFromRange,
  roundPositionPropsToGrid,
} from '../rangeUtils.js';
import { makeExternalTextRange } from './textPlacements.js';
import type { EntityRouteEndpoint } from './contract.js';

/** Shared geometric tolerance for orthogonal routing span/rect comparisons. */
export const ROUTING_EPSILON = 1e-6;

/**
 * Routing views the world on a whole-pixel grid. Snapping happens once, where entity
 * geometry enters scene construction: edges quantize independently (x and x+w; y and
 * y+h round to the grid) and sizes derive from the snapped edges, so touching entities
 * stay touching and every downstream span/cut comparison is exact integer arithmetic.
 * Container title rects snap by their absolute edges for the same reason. Returns the
 * caller's array untouched when already on-grid.
 */
export function snapEntitiesToGrid<T extends LayoutEntity>(entities: readonly T[]): readonly T[] {
  let snapped: T[] | undefined;

  for (const [entityIndex, entity] of entities.entries()) {
    if (isEntityOnGrid(entity)) {
      continue;
    }
    snapped ??= [...entities];
    snapped[entityIndex] = snapEntityToGrid(entity);
  }

  return snapped ?? entities;
}

function isEntityOnGrid(entity: LayoutEntity): boolean {
  const title = entity.textPlacement;
  return (
    Number.isInteger(entity.x) &&
    Number.isInteger(entity.y) &&
    Number.isInteger(entity.width) &&
    Number.isInteger(entity.height) &&
    (title === undefined ||
      (Number.isInteger(title.relativeX) &&
        Number.isInteger(title.relativeY) &&
        Number.isInteger(title.width) &&
        Number.isInteger(title.height)))
  );
}

function snapEntityToGrid<T extends LayoutEntity>(entity: T): T {
  const snapped = roundPositionPropsToGrid(entity);
  const title = entity.textPlacement;
  if (title !== undefined) {
    const titleBox = roundPositionPropsToGrid({
      x: entity.x + title.relativeX,
      y: entity.y + title.relativeY,
      width: title.width,
      height: title.height,
    });
    snapped.textPlacement = {
      relativeX: titleBox.x - snapped.x,
      relativeY: titleBox.y - snapped.y,
      width: titleBox.width,
      height: titleBox.height,
    };
  }
  return snapped;
}

export function facePlane(entity: PositionProps, face: Direction): number {
  if (face === 'left') {
    return entity.x;
  }
  if (face === 'right') {
    return entity.x + entity.width;
  }
  return face === 'up' ? entity.y : entity.y + entity.height;
}

export function faceCrossSpan(entity: PositionProps, face: Direction): AxisSpan {
  return face === 'left' || face === 'right'
    ? [entity.y, entity.y + entity.height]
    : [entity.x, entity.x + entity.width];
}

/**
 * External text overlapping a face's cross-span moves that terminal plane to the text's far edge.
 * The terminal cross-span remains the body face, so side ports still center on the icon.
 */
export function terminalFacePlane(entity: LayoutEntity, face: Direction): number {
  const bodyPlane = facePlane(entity, face);
  const textRange = makeExternalTextRange(entity);
  if (!textRange) {
    return bodyPlane;
  }
  const text = makePropsFromRange(textRange);
  const axis = faceNormalAxis(face);
  if (
    Math.min(axisOrthMax(entity, axis), axisOrthMax(text, axis)) <=
    Math.max(axisOrthMin(entity, axis), axisOrthMin(text, axis))
  ) {
    return bodyPlane;
  }
  if (face === 'right') {
    return Math.max(bodyPlane, text.x + text.width);
  }
  if (face === 'left') {
    return Math.min(bodyPlane, text.x);
  }
  if (face === 'down') {
    return Math.max(bodyPlane, text.y + text.height);
  }
  return Math.min(bodyPlane, text.y);
}

export function faceNormalAxis(face: Direction): Axis {
  return face === 'left' || face === 'right' ? 'x' : 'y';
}

/** +1 toward increasing coordinates (right/down), -1 toward decreasing (left/up). */
export function outwardSign(face: Direction): -1 | 1 {
  return face === 'left' || face === 'up' ? -1 : 1;
}

/** Travel span of a rect for an axis (x-travel ⇒ width, y-travel ⇒ height). */
export function travelSpanOf(axis: Axis, rect: PositionProps): AxisSpan {
  return axis === 'x' ? [rect.x, rect.x + rect.width] : [rect.y, rect.y + rect.height];
}

export function axisPoint(axis: Axis, travel: number, track: number): XYPoint {
  return axis === 'x' ? { x: travel, y: track } : { x: track, y: travel };
}

export function segmentAxis(from: XYPoint, to: XYPoint): Axis | undefined {
  const dx = Math.abs(from.x - to.x);
  const dy = Math.abs(from.y - to.y);
  if (dx <= ROUTING_EPSILON === dy <= ROUTING_EPSILON) {
    return undefined;
  }
  return dx > ROUTING_EPSILON ? 'x' : 'y';
}

export function samePoint(left: XYPoint, right: XYPoint, epsilon = 0): boolean {
  return Math.abs(left.x - right.x) <= epsilon && Math.abs(left.y - right.y) <= epsilon;
}

export function manhattan(from: XYPoint, to: XYPoint): number {
  return Math.abs(to.x - from.x) + Math.abs(to.y - from.y);
}

/** An axis-aligned segment overlaps the rect's strict interior. */
export function segmentPiercesRect(from: XYPoint, to: XYPoint, rect: PositionProps): boolean {
  if (Math.abs(from.x - to.x) <= ROUTING_EPSILON) {
    return (
      inside(from.x, rect.x, rect.width) &&
      overlapLength(Math.min(from.y, to.y), Math.abs(to.y - from.y), rect.y, rect.height) >
        ROUTING_EPSILON
    );
  }
  return (
    inside(from.y, rect.y, rect.height) &&
    overlapLength(Math.min(from.x, to.x), Math.abs(to.x - from.x), rect.x, rect.width) >
      ROUTING_EPSILON
  );
}

export function rectsOverlap(left: PositionProps, right: PositionProps): boolean {
  return (
    overlapLength(left.x, left.width, right.x, right.width) > ROUTING_EPSILON &&
    overlapLength(left.y, left.height, right.y, right.height) > ROUTING_EPSILON
  );
}

/** Signed 1D overlap of [a, a+aLength] and [b, b+bLength]; negative when disjoint. */
export function overlapLength(a: number, aLength: number, b: number, bLength: number): number {
  return Math.min(a + aLength, b + bLength) - Math.max(a, b);
}

/** Value lies strictly inside [start, start+length], beyond epsilon of both edges. */
export function inside(value: number, start: number, length: number): boolean {
  return value > start + ROUTING_EPSILON && value < start + length - ROUTING_EPSILON;
}

/** Cross-axis coordinate of an entity endpoint: its authored track, port-range center, else face center. */
export function endpointTrackCoordinate(
  entity: PositionProps,
  endpoint: EntityRouteEndpoint,
): number {
  if (endpoint.authoredTrack !== undefined) {
    return endpoint.authoredTrack;
  }
  if (endpoint.portRange !== undefined) {
    return (endpoint.portRange[0] + endpoint.portRange[1]) / 2;
  }
  return endpoint.face === 'left' || endpoint.face === 'right'
    ? entity.y + entity.height / 2
    : entity.x + entity.width / 2;
}
