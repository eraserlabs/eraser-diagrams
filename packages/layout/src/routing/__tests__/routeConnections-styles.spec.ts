import { vi } from 'vitest';
import { LayoutManager } from '../../LayoutManager.js';
import type { LayoutConnection, LayoutEntity, NewConnection } from '../../types.js';
import { COMMIT_REPAIR, routeConnections } from '../routeConnections.js';
import * as execution from '../orthogonal/execute.js';
import { anchorFromStored, resolveManualLabel } from '../manualLabelAnchor.js';
import { absoluteConnectionPoints as absolute } from '../points.js';

/**
 * routeConnections reads each connection's style: elbow connections go to the corridor router,
 * straight and arc connections are one direct segment.
 */
const box = (id: string, x: number, y: number, width = 100, height = 60): LayoutEntity => ({
  id,
  x,
  y,
  width,
  height,
});

function layoutWith(entities: LayoutEntity[], connections: LayoutConnection[] = []) {
  return new LayoutManager({ entities, connections, primaryDirection: 'right' });
}

afterEach(() => vi.restoreAllMocks());

describe('routeConnections style dispatch', () => {
  it('routes a connection with no style as an elbow line', () => {
    const layout = layoutWith([box('a', 0, 0), box('b', 300, 200)]);
    const input: NewConnection = { id: 'l', from: 'a', to: 'b' };
    const { updates } = routeConnections({
      layoutManager: layout,
      repair: COMMIT_REPAIR,
      connectionsToRoute: [input],
    });
    const points = absolute(updates.get('l') as LayoutConnection);
    for (let i = 1; i < points.length; i++) {
      const [x0, y0] = points[i - 1]!;
      const [x1, y1] = points[i]!;
      expect(x0 === x1 || y0 === y1).toBe(true);
    }
  });

  it('a straight connection with no path runs centre to centre and never enters orthogonal search', () => {
    const orthogonal = vi.spyOn(execution, 'executeOrthogonalRouting');
    const layout = layoutWith([box('a', 0, 0), box('b', 300, 0)]);
    const { updates, fallbacks } = routeConnections({
      layoutManager: layout,
      repair: COMMIT_REPAIR,
      connectionsToRoute: [{ id: 's', from: 'a', to: 'b', connectorStyle: 'straight' }],
    });
    expect(absolute(updates.get('s') as LayoutConnection)).toEqual([
      [100, 30],
      [300, 30],
    ]);
    expect(fallbacks.size).toBe(0);
    expect(orthogonal).not.toHaveBeenCalled();
  });

  it("an arc's bound ends keep their fixed anchors when an entity moves, and its bend is kept", () => {
    const arc: LayoutConnection = {
      id: 'arc',
      from: 'a',
      to: 'b',
      x: 100,
      y: 15,
      points: [
        [0, 0],
        [200, 30],
      ],
      connectorStyle: 'arc',
      bend: 40,
    };
    const layout = layoutWith([box('a', 0, 0), box('b', 300, 0)], [arc]);
    layout.initiateChanges();
    layout.updateEntity('b', { deltaX: 50, deltaY: 120 });
    const { updates } = routeConnections({
      layoutManager: layout,
      repair: COMMIT_REPAIR,
      updates: new Map([['b', { deltaX: 50, deltaY: 120 }]]),
    });
    expect(absolute(updates.get('arc') as LayoutConnection)).toEqual([
      [100, 15],
      [350, 165],
    ]);
    expect(layout.getConnectionById('arc')?.bend).toBe(40);
  });

  it("a straight connection's label centres on its middle", () => {
    const layout = layoutWith([box('a', 0, 0), box('b', 300, 0)]);
    const { updates } = routeConnections({
      layoutManager: layout,
      repair: COMMIT_REPAIR,
      connectionsToRoute: [
        {
          id: 's',
          from: 'a',
          to: 'b',
          connectorStyle: 'straight',
          textPlacement: { x: 0, y: 0, width: 40, height: 16 },
        },
      ],
    });
    const label = (updates.get('s') as LayoutConnection).textPlacement!;
    expect(label.x).toBeCloseTo(180, 4);
    expect(label.width).toBe(40);
  });

  it('a manual label on a straight line keeps its place along the line when the line moves', () => {
    const line: LayoutConnection = {
      id: 's',
      from: 'a',
      to: 'b',
      x: 100,
      y: 30,
      points: [
        [0, 0],
        [200, 0],
      ],
      connectorStyle: 'straight',
      textPlacement: { x: 110, y: 0, width: 40, height: 16 },
      textLineOffset: 24,
    };
    const layout = layoutWith([box('a', 0, 0), box('b', 300, 0)], [line]);
    layout.initiateChanges();
    layout.updateEntity('a', { deltaY: 100 });
    layout.updateEntity('b', { deltaY: 100 });
    const { updates } = routeConnections({
      layoutManager: layout,
      repair: COMMIT_REPAIR,
      updates: new Map([
        ['a', { deltaY: 100 }],
        ['b', { deltaY: 100 }],
      ]),
    });
    const label = (updates.get('s') as LayoutConnection).textPlacement!;
    expect(label.x).toBeCloseTo(110, 0);
    expect(label.y).toBeLessThan(130 - 16);
  });

  it('an elbow line routes normally next to a diagonal straight line', () => {
    const diagonal: LayoutConnection = {
      id: 'd',
      from: 'a',
      to: 'c',
      x: 100,
      y: 60,
      points: [
        [0, 0],
        [200, 140],
      ],
      connectorStyle: 'straight',
    };
    const layout = layoutWith([box('a', 0, 0), box('b', 300, 0), box('c', 300, 200)], [diagonal]);
    const { updates, fallbacks } = routeConnections({
      layoutManager: layout,
      repair: COMMIT_REPAIR,
      connectionsToRoute: [{ id: 'e', from: 'a', to: 'b' }],
    });
    expect(fallbacks.size).toBe(0);
    expect(updates.has('e')).toBe(true);
    expect(layout.getConnectionById('d')?.points).toEqual(diagonal.points);
  });

  it('a manual elbow label keeps its place along the line through a fresh route', () => {
    const elbow: LayoutConnection = {
      id: 'e',
      from: 'a',
      to: 'b',
      x: 100,
      y: 30,
      points: [
        [0, 0],
        [200, 0],
      ],
      textPlacement: { x: 130, y: -2, width: 40, height: 16 },
      textLineOffset: 24,
    };
    const layout = layoutWith([box('a', 0, 0), box('b', 300, 0)], [elbow]);
    layout.initiateChanges();
    layout.updateEntity('b', { deltaY: 200 });
    const { updates } = routeConnections({
      layoutManager: layout,
      repair: COMMIT_REPAIR,
      updates: new Map([['b', { deltaY: 200 }]]),
      allowShift: false,
    });
    const label = (updates.get('e') as LayoutConnection).textPlacement!;
    const route = absolute(layout.getConnectionById('e')!) as [number, number][];
    const anchor = anchorFromStored(
      [
        [100, 30],
        [300, 30],
      ],
      [150, 6],
      24,
    )!;
    const expected = resolveManualLabel(route, anchor, { width: 40, height: 16 })!;
    expect(label.x + 20).toBeCloseTo(expected.center[0], 6);
    expect(label.y + 8).toBeCloseTo(expected.center[1], 6);
  });

  it('a manual elbow label follows the fallback route when orthogonal routing fails', () => {
    vi.spyOn(execution, 'executeOrthogonalRouting').mockImplementation(() => {
      throw new Error('routing failure');
    });
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const elbow: LayoutConnection = {
      id: 'e',
      from: 'a',
      to: 'b',
      x: 100,
      y: 30,
      points: [
        [0, 0],
        [200, 0],
      ],
      textPlacement: { x: 130, y: -2, width: 40, height: 16 },
      textLineOffset: 24,
    };
    const layout = layoutWith([box('a', 0, 0), box('b', 300, 0)], [elbow]);
    layout.initiateChanges();
    layout.updateEntity('b', { deltaY: 200 });
    const { updates, fallbacks } = routeConnections({
      layoutManager: layout,
      repair: COMMIT_REPAIR,
      updates: new Map([['b', { deltaY: 200 }]]),
      allowShift: false,
    });
    expect(fallbacks.has('e')).toBe(true);
    const route = absolute(layout.getConnectionById('e')!) as [number, number][];
    const anchor = anchorFromStored(
      [
        [100, 30],
        [300, 30],
      ],
      [150, 6],
      24,
    )!;
    const expected = resolveManualLabel(route, anchor, { width: 40, height: 16 })!;
    const label = (updates.get('e') as LayoutConnection).textPlacement!;
    expect(label.x + 20).toBeCloseTo(expected.center[0], 6);
    expect(label.y + 8).toBeCloseTo(expected.center[1], 6);
  });

  it('a manual elbow label keeps its place along the line when the line is stretched (shift path)', () => {
    const elbow: LayoutConnection = {
      id: 'e',
      from: 'a',
      to: 'b',
      x: 100,
      y: 30,
      points: [
        [0, 0],
        [200, 0],
      ],
      textPlacement: { x: 90, y: -2, width: 40, height: 16 },
      textLineOffset: 24,
    };
    const layout = layoutWith([box('a', 0, 0), box('b', 300, 0)], [elbow]);
    layout.initiateChanges();
    layout.updateEntity('b', { deltaX: 120 });
    const { updates } = routeConnections({
      layoutManager: layout,
      repair: COMMIT_REPAIR,
      updates: new Map([['b', { deltaX: 120 }]]),
    });
    const route = absolute(layout.getConnectionById('e')!);
    expect(route).toEqual([
      [100, 30],
      [420, 30],
    ]);
    const anchor = anchorFromStored(
      [
        [100, 30],
        [300, 30],
      ],
      [110, 6],
      24,
    )!;
    const expected = resolveManualLabel(route, anchor, { width: 40, height: 16 })!;
    const label = (updates.get('e') as LayoutConnection).textPlacement!;
    expect(label.x + 20).toBeCloseTo(expected.center[0], 6);
    expect(label.y + 8).toBeCloseTo(expected.center[1], 6);
  });

  it('an existing direct connection keeps the style and bend a caller passes', () => {
    const line: LayoutConnection = {
      id: 's',
      from: 'a',
      to: 'b',
      x: 100,
      y: 30,
      points: [
        [0, 0],
        [200, 0],
      ],
      connectorStyle: 'straight',
    };
    const layout = layoutWith([box('a', 0, 0), box('b', 300, 0)], [line]);
    routeConnections({
      layoutManager: layout,
      repair: COMMIT_REPAIR,
      connectionsToRoute: [{ ...line, connectorStyle: 'arc', bend: 70 }],
    });
    const stored = layout.getConnectionById('s')!;
    expect(stored.connectorStyle).toBe('arc');
    expect(stored.bend).toBe(70);
  });

  it('a manual label on a straight connection stays where it is when the path does not change', () => {
    const line: LayoutConnection = {
      id: 's',
      from: 'a',
      to: 'b',
      x: 100,
      y: 30,
      points: [
        [0, 0],
        [200, 0],
      ],
      connectorStyle: 'straight',
      textPlacement: { x: 110, y: -2, width: 40, height: 16 },
      textLineOffset: 24,
    };
    const layout = layoutWith([box('a', 0, 0), box('b', 300, 0)], [line]);
    routeConnections({
      layoutManager: layout,
      repair: COMMIT_REPAIR,
      connectionsToRoute: [{ connection: line, endpointPins: { from: [100, 30], to: [300, 30] } }],
    });
    expect(layout.getConnectionById('s')!.textPlacement).toEqual({
      x: 110,
      y: -2,
      width: 40,
      height: 16,
    });
  });

  it('starts a straight line below a node hanging caption and clips to an entity outline', () => {
    const icon: LayoutEntity = {
      id: 'icon',
      x: 0,
      y: 0,
      width: 60,
      height: 60,
      textPlacement: { relativeX: -20, relativeY: 66, width: 100, height: 20 },
    };
    const diamond: LayoutEntity = {
      id: 'diamond',
      x: 0,
      y: 200,
      width: 100,
      height: 100,
      outline: {
        kind: 'polygon',
        vertices: [
          [50, 0],
          [100, 50],
          [50, 100],
          [0, 50],
        ],
      },
    };
    const layout = layoutWith([icon, diamond]);
    const { updates } = routeConnections({
      layoutManager: layout,
      repair: COMMIT_REPAIR,
      connectionsToRoute: [{ id: 's', from: 'icon', to: 'diamond', connectorStyle: 'straight' }],
    });
    const [start, end] = absolute(updates.get('s') as LayoutConnection);
    expect(start[1]).toBeCloseTo(86, 4);
    expect(Math.abs(end[0] - 50) / 50 + Math.abs(end[1] - 250) / 50).toBeCloseTo(1, 5);
  });
});
