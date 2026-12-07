import { describe, expect, it } from 'vitest';
import { solveCoupledQp } from '../orthogonal/qp.js';

describe('orthogonal coupled convex QP solver', () => {
  it('solves box bounds, DAG separation, and integer quantization cleanly', () => {
    const sol = solveCoupledQp({
      variables: [
        { lower: 0, upper: 100, desires: [{ target: 50, weight: 1 }] },
        { lower: 0, upper: 100, desires: [{ target: 50, weight: 1 }] },
        { lower: 0, upper: 100, desires: [{ target: 50, weight: 1 }] },
      ],
      separations: [
        { before: 0, after: 1, gap: 8 },
        { before: 1, after: 2, gap: 8 },
      ],
    });
    expect(sol.converged).toBe(true);
    expect(sol.values[1] - sol.values[0]).toBeGreaterThanOrEqual(8);
    expect(sol.values[2] - sol.values[1]).toBeGreaterThanOrEqual(8);
    expect(Math.abs((sol.values[0] + sol.values[2]) / 2 - 50)).toBeLessThanOrEqual(1);
    for (const v of sol.values) {
      expect(Number.isInteger(v)).toBe(true);
    }
  });

  it('centers and mirrors a 3-port face with mirror + equal-gap springs', () => {
    const sol = solveCoupledQp({
      variables: [
        { lower: 10, upper: 110, desires: [{ target: 25, weight: 1 }] },
        { lower: 10, upper: 110, desires: [{ target: 60, weight: 3 }] },
        { lower: 10, upper: 110, desires: [{ target: 105, weight: 1 }] },
      ],
      separations: [
        { before: 0, after: 1, gap: 8 },
        { before: 1, after: 2, gap: 8 },
      ],
      mirrors: [{ a: 0, b: 2, center: 60, weight: 12 }],
      equalGaps: [{ a: 0, b: 1, c: 2, weight: 10 }],
    });
    expect(Math.abs((sol.values[0] + sol.values[2]) / 2 - 60)).toBeLessThanOrEqual(1);
    expect(Math.abs(sol.values[1] - 60)).toBeLessThanOrEqual(1);
    expect(
      Math.abs(sol.values[1] - sol.values[0] - (sol.values[2] - sol.values[1])),
    ).toBeLessThanOrEqual(1);
  });

  it('aligns sibling bends onto the exact same track with alignment springs', () => {
    const sol = solveCoupledQp({
      variables: [
        { lower: 40, upper: 160, desires: [{ target: 80, weight: 1 }] },
        { lower: 40, upper: 160, desires: [{ target: 120, weight: 1 }] },
      ],
      separations: [],
      alignments: [{ a: 0, b: 1, weight: 12 }],
    });
    expect(Math.abs(sol.values[0] - sol.values[1])).toBeLessThanOrEqual(2);
    expect(Math.abs((sol.values[0] + sol.values[1]) / 2 - 100)).toBeLessThanOrEqual(1);
  });

  it('compresses tight physical gaps proportionally without rejecting the component', () => {
    const sol = solveCoupledQp({
      variables: [
        { lower: 0, upper: 15, desires: [{ target: 7.5, weight: 1 }] },
        { lower: 0, upper: 15, desires: [{ target: 7.5, weight: 1 }] },
        { lower: 0, upper: 15, desires: [{ target: 7.5, weight: 1 }] },
        { lower: 0, upper: 15, desires: [{ target: 7.5, weight: 1 }] },
      ],
      separations: [
        { before: 0, after: 1, gap: 8 },
        { before: 1, after: 2, gap: 8 },
        { before: 2, after: 3, gap: 8 },
      ],
    });
    expect(sol.capacityReductions).toBe(1);
    expect(sol.values[0]).toBeGreaterThanOrEqual(0);
    expect(sol.values[3]).toBeLessThanOrEqual(15);
    expect(sol.values[1] - sol.values[0]).toBeGreaterThanOrEqual(4);
    expect(sol.values[2] - sol.values[1]).toBeGreaterThanOrEqual(4);
    expect(sol.values[3] - sol.values[2]).toBeGreaterThanOrEqual(4);
  });

  it('respects exact pinned tracks even inside constrained components', () => {
    const sol = solveCoupledQp({
      variables: [
        { lower: 20, upper: 20, pinned: true, desires: [{ target: 20, weight: 100 }] },
        { lower: 0, upper: 100, desires: [{ target: 22, weight: 2 }] },
      ],
      separations: [{ before: 0, after: 1, gap: 8 }],
    });
    expect(sol.values[0]).toBe(20);
    expect(sol.values[1]).toBeGreaterThanOrEqual(28);
  });

  it('handles pinned variables mixed with equal-gap springs and tight pinned bottlenecks via RCM skyline Cholesky', () => {
    const vars = Array.from({ length: 14 }, (_, i) =>
      i === 0 || i === 13 || i === 5
        ? { lower: i * 6, upper: i * 6, pinned: true, desires: [{ target: i * 6, weight: 100 }] }
        : { lower: 0, upper: 90, desires: [{ target: i * 6 + 2, weight: 2 }] },
    );
    const seps = Array.from({ length: 13 }, (_, i) => ({ before: i, after: i + 1, gap: 8 }));
    const sol = solveCoupledQp({
      variables: vars,
      separations: seps,
      equalGaps: [
        { a: 0, b: 1, c: 2, weight: 8 },
        { a: 4, b: 5, c: 6, weight: 8 },
        { a: 11, b: 12, c: 13, weight: 8 },
      ],
      mirrors: [{ a: 2, b: 11, center: 40, weight: 6 }],
    });
    expect(sol.values[0]).toBe(0);
    expect(sol.values[5]).toBe(30);
    expect(sol.values[13]).toBe(78);
    for (let i = 0; i < 13; i += 1) {
      expect(sol.values[i + 1]).toBeGreaterThanOrEqual(sol.values[i] - 1e-6);
    }
  });
});
