import { describe, expect, it } from 'vitest';
import {
  poolLaneDividers,
  type SwimlaneBox,
  swimlaneHeaderLines,
  swimlaneHeaderSize,
} from '../poolLaneDividers.js';

const pool = (box: Partial<SwimlaneBox> = {}): SwimlaneBox => ({
  id: 'pool',
  tag: 'Pool',
  x: 100,
  y: 200,
  width: 600,
  height: 300,
  headerSize: 42,
  ...box,
});
const lane = (id: string, box: Partial<SwimlaneBox> = {}): SwimlaneBox => ({
  id,
  tag: 'Lane',
  containerId: 'pool',
  x: 144,
  y: 200,
  width: 556,
  height: 150,
  headerSize: 40,
  ...box,
});
const lines = (...elements: SwimlaneBox[]) => Object.fromEntries(swimlaneHeaderLines(elements));
/** The same boxes with the page's axes swapped. */
const turned = (elements: SwimlaneBox[]): SwimlaneBox[] =>
  elements.map(({ x, y, width, height, ...box }) => ({
    ...box,
    x: y,
    y: x,
    width: height,
    height: width,
    orientation: 'vertical',
  }));

describe('swimlaneHeaderLines', () => {
  it('rules off the pool name and the lane names down the whole pool', () => {
    expect(lines(pool(), lane('a'), lane('b', { y: 350 }))).toEqual({
      pool: { borderOf: 'pool', start: [42, 0], end: [42, 300] },
      a: { borderOf: 'pool', start: [40, 0], end: [40, 150] },
      b: { borderOf: 'pool', start: [40, 0], end: [40, 150] },
    });
  });

  it('draws the same lines under the header bands of a vertical pool', () => {
    expect(lines(...turned([pool(), lane('a'), lane('b', { y: 350 })]))).toEqual({
      pool: { borderOf: 'pool', start: [0, 42], end: [300, 42] },
      a: { borderOf: 'pool', start: [0, 40], end: [150, 40] },
      b: { borderOf: 'pool', start: [0, 40], end: [150, 40] },
    });
  });

  it('keeps one straight line past the deepest lane name, also beside a lane with none', () => {
    const { a, b, c } = lines(
      pool({ height: 450 }),
      lane('a', { headerSize: 64 }),
      lane('b', { x: 150, y: 350 }),
      lane('c', { y: 500, headerSize: undefined }),
    );
    // page x: 144 + 64 = 208 for all three
    expect([a.start[0], b.start[0], c.start[0]]).toEqual([64, 58, 64]);
  });

  it('reaches both ends of the pool and across gaps when the lanes do not fill it', () => {
    const { a, b } = lines(pool({ height: 400 }), lane('b', { y: 380 }), lane('a', { y: 220 }));
    expect([a.start[1], a.end[1]]).toEqual([-20, 155]);
    expect([b.start[1], b.end[1]]).toEqual([-5, 220]);
  });

  it('gives a pool with no lanes and a lane outside a pool only the line after its own name', () => {
    expect(
      lines(pool(), lane('lone', { containerId: null }), lane('grouped', { containerId: 'group' })),
    ).toEqual({
      pool: { borderOf: 'pool', start: [42, 0], end: [42, 300] },
      lone: { borderOf: 'lone', start: [40, 0], end: [40, 150] },
      grouped: { borderOf: 'grouped', start: [40, 0], end: [40, 150] },
    });
  });

  it('draws nothing where there is no name, or no room past it', () => {
    expect(lines(pool({ headerSize: undefined }), lane('a', { headerSize: 0 }))).toEqual({});
    expect(lines(pool({ width: 40 }))).toEqual({});
  });
});

describe('poolLaneDividers', () => {
  it('starts the dashed lines at the line after the pool name', () => {
    const lanes = (x: number) => [
      lane('a', { x, width: 700 - x }),
      lane('b', { x, width: 700 - x, y: 350 }),
    ];
    for (const x of [140, 144, 170]) {
      expect(poolLaneDividers([pool(), ...lanes(x)]).get('pool')).toEqual([
        { start: [42, 150], end: [600, 150] },
      ]);
    }
    expect(poolLaneDividers([pool({ headerSize: undefined }), ...lanes(144)]).get('pool')).toEqual([
      { start: [44, 150], end: [600, 150] },
    ]);
  });
});

describe('swimlaneHeaderSize', () => {
  it('ends at the edge of a full band, and past a title that hugs its text by its margin', () => {
    const band = { x: 2, y: 2, width: 40, height: 296 };
    expect(swimlaneHeaderSize(band, undefined)).toBe(42);
    const chip = { x: 9.5, y: 100, width: 30, height: 90 };
    expect(swimlaneHeaderSize(chip, 'horizontal', 'snug')).toBe(49);
    expect(swimlaneHeaderSize(chip, 'horizontal', 'none')).toBe(49);
    const top = { x: 2, y: 2, width: 296, height: 40 };
    expect(swimlaneHeaderSize(top, 'vertical', 'full')).toBe(42);
  });
});
