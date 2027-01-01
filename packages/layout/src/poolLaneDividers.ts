import type { PositionProps } from './types.js';

/** A decorative segment in the local coordinate system of the pool or lane that draws it. */
export interface LaneDivider {
  start: [number, number];
  end: [number, number];
}

/** The solid line after the name of a pool or a lane. */
export interface SwimlaneHeaderLine extends LaneDivider {
  /** The element whose border colors the line: the pool for its lanes, else the element itself. */
  borderOf: string;
}

export interface SwimlaneBox extends PositionProps {
  id: string;
  tag: string;
  containerId?: string | null;
  orientation?: 'horizontal' | 'vertical';
  /** How deep the name column is as drawn (`swimlaneHeaderSize`); none without a name. */
  headerSize?: number;
}

/**
 * How deep a name column is, from the drawn title's box in its pool or lane: to the edge of a full
 * band (the default `titleWidth`), or past a title that hugs its text by that title's own margin.
 */
export function swimlaneHeaderSize(
  title: PositionProps,
  orientation: SwimlaneBox['orientation'],
  titleWidth = 'full',
): number {
  const { across, span } = axesOf(orientation);
  return title[across] + title[span] + (titleWidth === 'full' ? 0 : title[across]);
}

/**
 * Direct child lanes partition each pool in spatial order, independently of their paint order.
 * Dividers start at the line after the pool's name, or where the lanes do when it has no name.
 */
export function poolLaneDividers(elements: readonly SwimlaneBox[]): Map<string, LaneDivider[]> {
  const lanesByPool = lanesByContainer(elements);
  const result = new Map<string, LaneDivider[]>();
  for (const pool of elements) {
    if (pool.tag === 'Pool') {
      result.set(pool.id, divide(pool, lanesByPool.get(pool.id) ?? []));
    }
  }
  return result;
}

/**
 * The line after each name. The lanes of a pool share one line, past the deepest of their names and
 * as long as the pool: each lane draws the part beside it, over its own fill.
 */
export function swimlaneHeaderLines(
  elements: readonly SwimlaneBox[],
): Map<string, SwimlaneHeaderLine> {
  const result = new Map<string, SwimlaneHeaderLine>();
  const draw = (box: SwimlaneBox, borderOf: string, at: number, from: number, to: number) => {
    if (at > 0 && at < box[axesOf(box.orientation).span]) {
      result.set(box.id, {
        borderOf,
        ...(box.orientation === 'vertical'
          ? { start: [from, at], end: [to, at] }
          : { start: [at, from], end: [at, to] }),
      });
    }
  };
  for (const box of elements) {
    if (box.tag === 'Pool' || box.tag === 'Lane') {
      draw(box, box.id, box.headerSize ?? 0, 0, box[axesOf(box.orientation).length]);
    }
  }
  const lanesByPool = lanesByContainer(elements);
  for (const pool of elements) {
    if (pool.tag !== 'Pool') {
      continue;
    }
    const { along, across, length } = axesOf(pool.orientation);
    const lanes = inOrder(lanesByPool.get(pool.id) ?? [], along).filter(
      (lane) => (lane.orientation === 'vertical') === (pool.orientation === 'vertical'),
    );
    const edge = Math.max(
      ...lanes.map((lane) => (lane.headerSize ? lane[across] + lane.headerSize : -Infinity)),
    );
    lanes.forEach((lane, i) => {
      const before = lanes[i - 1];
      const after = lanes[i + 1];
      const from = before ? boundary(before, lane, along, length) : pool[along];
      const to = after ? boundary(lane, after, along, length) : pool[along] + pool[length];
      draw(lane, pool.id, edge - lane[across], from - lane[along], to - lane[along]);
    });
  }
  return result;
}

type Axis = 'x' | 'y';
type Size = 'width' | 'height';

/** Lanes follow each other `along` the pool; a name and its steps are laid out `across` it. */
function axesOf(orientation: SwimlaneBox['orientation']): {
  along: Axis;
  across: Axis;
  length: Size;
  span: Size;
} {
  return orientation === 'vertical'
    ? { along: 'x', across: 'y', length: 'width', span: 'height' }
    : { along: 'y', across: 'x', length: 'height', span: 'width' };
}

function lanesByContainer(elements: readonly SwimlaneBox[]): Map<string, SwimlaneBox[]> {
  const result = new Map<string, SwimlaneBox[]>();
  for (const lane of elements) {
    if (lane.tag === 'Lane' && lane.containerId) {
      const lanes = result.get(lane.containerId) ?? [];
      lanes.push(lane);
      result.set(lane.containerId, lanes);
    }
  }
  return result;
}

function inOrder(lanes: readonly SwimlaneBox[], along: Axis): SwimlaneBox[] {
  return [...lanes].sort((a, b) => a[along] - b[along]);
}

/** Where one lane ends and the next begins: halfway across any gap between them. */
function boundary(before: PositionProps, after: PositionProps, along: Axis, length: Size): number {
  return (before[along] + before[length] + after[along]) / 2;
}

function divide(pool: SwimlaneBox, lanes: readonly SwimlaneBox[]): LaneDivider[] {
  const { along, across, length, span } = axesOf(pool.orientation);
  const ordered = inOrder(lanes, along);
  const dividers: LaneDivider[] = [];
  for (let i = 1; i < ordered.length; i++) {
    const before = ordered[i - 1]!;
    const after = ordered[i]!;
    const at = boundary(before, after, along, length) - pool[along];
    const from =
      pool.headerSize || Math.max(pool[across], before[across], after[across]) - pool[across];
    const to =
      Math.min(
        pool[across] + pool[span],
        before[across] + before[span],
        after[across] + after[span],
      ) - pool[across];
    if (from < to && at > 0 && at < pool[length]) {
      dividers.push(
        pool.orientation === 'vertical'
          ? { start: [at, from], end: [at, to] }
          : { start: [from, at], end: [to, at] },
      );
    }
  }
  return dividers;
}

/** A single SVG path for the lines, empty when there are none. */
export function poolLaneDividerPath(dividers: readonly LaneDivider[]): string {
  return dividers.map(({ start, end }) => `M${start.join(' ')}L${end.join(' ')}`).join(' ');
}
