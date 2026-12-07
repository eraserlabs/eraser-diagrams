import type { LayoutEntity, RelativePositionProps } from '../types.js';
import type { Point } from './types.js';

export function simpleEntity(id: string, pos: { x?: number; y?: number }) {
  return {
    id,
    x: pos.x ?? 0,
    y: pos.y ?? 0,
    width: 50,
    height: 50,
  };
}

export function entWithTextBelow(
  id: string,
  pos: { x?: number; y?: number },
  placement: Partial<RelativePositionProps> = {},
): LayoutEntity {
  return {
    ...simpleEntity(id, pos),
    textPlacement: {
      relativeX: 10,
      relativeY: 50,
      width: 30,
      height: 10,
      ...placement,
    },
  };
}

export function leaf(
  id: string,
  x: number,
  y: number,
  width: number,
  height: number,
): LayoutEntity {
  return { id, x, y, width, height };
}

/** Asserts a finite polyline of at least two points whose every segment is horizontal or vertical. */
export function expectOrthogonal(points: readonly Readonly<Point>[]) {
  expect(points.length).toBeGreaterThanOrEqual(2);
  expect(points.every((point) => point.every(Number.isFinite))).toBe(true);
  expect(
    points.slice(1).every(([x, y], index) => x === points[index][0] || y === points[index][1]),
  ).toBe(true);
}
