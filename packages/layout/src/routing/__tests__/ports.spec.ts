/**
 * Entity-declared ports (ports.ts): the wall and row an end on such an entity pins to, and how
 * routeConnections routes those ends.
 */
import { LayoutManager } from '../../LayoutManager.js';
import type { LayoutEntity, LayoutPort, NewConnection } from '../../types.js';
import { absoluteConnectionPoints } from '../points.js';
import { HEADER_PORT_ID, resolvePortPins } from '../ports.js';
import { COMMIT_REPAIR, routeConnections } from '../routeConnections.js';
import { expectOrthogonal } from '../routingTestUtils.js';

/** A 30 px header port above the given rows, each `[y, height]` within the entity. */
function rows(fields: Record<string, [y: number, height: number]>): LayoutPort[] {
  return [
    { id: HEADER_PORT_ID, y: 0, height: 30, allowCrossover: true },
    ...Object.entries(fields).map(([id, [y, height]]) => ({ id, y, height, allowCrossover: true })),
  ];
}

/** `users` (rows id, team_id) to the left of `teams` (row id), 270 px apart. */
function tables({
  users,
  teams,
}: { users?: Partial<LayoutEntity>; teams?: Partial<LayoutEntity> } = {}): LayoutEntity[] {
  return [
    {
      id: 'users',
      x: 10,
      y: 20,
      width: 120,
      height: 100,
      ports: rows({ id: [30, 20], team_id: [50, 30] }),
      ...users,
    },
    {
      id: 'teams',
      x: 400,
      y: 70,
      width: 160,
      height: 100,
      ports: rows({ id: [30, 20] }),
      ...teams,
    },
  ];
}

function layout(entities: LayoutEntity[]): LayoutManager {
  return new LayoutManager({
    entities,
    connections: [],
    primaryDirection: 'right',
    options: { marginBetweenEntities: 40 },
  });
}

/** users.team_id to teams.id, last attached at users' right wall and teams' left wall. */
function membership(overrides: Partial<NewConnection> = {}): NewConnection {
  return {
    id: 'membership',
    from: 'users',
    to: 'teams',
    fromPortId: 'team_id',
    toPortId: 'id',
    relativeFromPort: [1, 0.65],
    relativeToPort: [0, 0.4],
    ...overrides,
  };
}

function pins(entities: LayoutEntity[], connection: NewConnection) {
  return resolvePortPins(layout(entities), connection);
}

/** Just `{ from, to }` without range fields, for tests focused on wall/mid-row selection. */
function pinPoints(entities: LayoutEntity[], connection: NewConnection) {
  const resolved = resolvePortPins(layout(entities), connection);
  if (!resolved) {
    return undefined;
  }
  return {
    ...(resolved.from ? { from: resolved.from } : {}),
    ...(resolved.to ? { to: resolved.to } : {}),
  };
}

describe('resolvePortPins', () => {
  it('pins a named port at its mid-row on the facing wall with its row band, without rounding', () => {
    const entities = tables({
      users: {
        x: 35.25,
        y: 35.125,
        width: 120.5,
        ports: rows({ id: [30, 20], team_id: [50.25, 30.5] }),
      },
    });
    expect(pins(entities, membership())).toEqual({
      from: [155.75, 100.625],
      fromRange: [85.375, 115.875],
      to: [400, 110],
      toRange: [100, 120],
    });
  });

  it("reads the named row from the entity's current ports, not the stored height", () => {
    const entities = tables({
      users: { width: 200, height: 220, ports: rows({ team_id: [45, 40], id: [85, 30] }) },
    });
    expect(pins(entities, membership())?.from).toEqual([210, 85]);
    expect(pins(entities, membership())?.fromRange).toEqual([65, 105]);
  });

  it('keeps stored walls within the crossover margin and faces the other entity once clear', () => {
    expect(pinPoints(tables({ users: { x: 600 } }), membership())).toEqual({
      from: [720, 85],
      to: [400, 110],
    });
    expect(pinPoints(tables({ users: { x: 601 } }), membership())).toEqual({
      from: [601, 85],
      to: [560, 110],
    });
    expect(
      pinPoints(tables(), membership({ relativeFromPort: [0, 0.65], relativeToPort: [1, 0.4] })),
    ).toEqual({ from: [130, 85], to: [400, 110] });
  });

  it.each([
    [0, 0],
    [1, 1],
    [0, 1],
  ])('corrects each wall independently when the stored walls are %s and %s', (fromX, toX) => {
    const connection = membership({ relativeFromPort: [fromX, 0.65], relativeToPort: [toX, 0.4] });
    expect(pinPoints(tables(), connection)).toEqual({ from: [130, 85], to: [400, 110] });
  });

  it('keeps stored walls on ports that disallow crossover, even once clear', () => {
    const locked = tables().map((entity) => {
      return {
        ...entity,
        ports: entity.ports!.map((port) => ({ ...port, allowCrossover: false })),
      };
    });
    expect(
      pinPoints(locked, membership({ relativeFromPort: [0, 0.65], relativeToPort: [1, 0.4] })),
    ).toEqual({ from: [10, 85], to: [560, 110] });
  });

  it('keeps stored walls while the entities overlap horizontally', () => {
    expect(pinPoints(tables({ teams: { x: -50, y: 420 } }), membership())).toEqual({
      from: [130, 85],
      to: [-50, 460],
    });
  });

  it('keeps stored top and bottom attachments exact, across a crossover too', () => {
    const connection = membership({
      fromPortId: undefined,
      toPortId: undefined,
      relativeFromPort: [0.25, 1],
      relativeToPort: [0.75, 0],
    });
    expect(pins(tables(), connection)).toEqual({ from: [40, 120], to: [520, 70] });
    expect(pins(tables({ users: { x: 710 } }), connection)).toEqual({
      from: [740, 120],
      to: [520, 70],
    });
  });

  it('attaches an unnamed end at the header mid-row with header range when new, else exact at its stored height', () => {
    const tableLevel = membership({ fromPortId: undefined, toPortId: undefined });
    expect(
      pins(tables(), { ...tableLevel, relativeFromPort: undefined, relativeToPort: undefined }),
    ).toEqual({
      from: [130, 35],
      fromRange: [20, 50],
      to: [400, 85],
      toRange: [70, 100],
    });
    expect(pins(tables(), { ...tableLevel, relativeToPort: [0, 0.75] })).toEqual({
      from: [130, 85],
      to: [400, 145],
    });
  });

  it('treats a port id the entity does not declare as an unnamed end', () => {
    const headerOnly = { ports: rows({}) };
    expect(pins(tables({ users: headerOnly, teams: headerOnly }), membership())).toEqual({
      from: [130, 85],
      to: [400, 110],
    });
    expect(
      pins(tables({ users: { ...headerOnly, x: 601 }, teams: headerOnly }), membership()),
    ).toEqual({ from: [601, 85], to: [560, 110] });
  });

  it('keeps a new unnamed end on the face it was authored on', () => {
    const tableLevel = membership({
      fromPortId: undefined,
      toPortId: undefined,
      relativeFromPort: undefined,
      relativeToPort: undefined,
    });
    expect(
      pinPoints(tables(), { ...tableLevel, authoredFromFace: 'down', authoredToFace: 'up' }),
    ).toBeUndefined();
    expect(pinPoints(tables(), { ...tableLevel, authoredToFace: 'up' })).toEqual({
      from: [130, 35],
    });
    expect(
      pinPoints(tables(), { ...tableLevel, authoredFromFace: 'left', authoredToFace: 'right' }),
    ).toEqual({ from: [10, 35], to: [560, 85] });
    expect(
      pinPoints(tables(), membership({ authoredFromFace: 'up', authoredToFace: 'right' })),
    ).toEqual({ from: [130, 85], to: [400, 110] });
  });

  it.each([
    [-200, [10, 85]],
    [300, [130, 85]],
  ])('faces a new end toward a free end stored at x %s', (freeX, from) => {
    const loose = membership({
      to: '',
      relativeFromPort: undefined,
      x: 70,
      y: 85,
      points: [
        [0, 0],
        [freeX - 70, 0],
      ],
    });
    expect(pinPoints(tables(), loose)).toEqual({ from });
  });

  it('pins only bound ends on entities that declare ports', () => {
    expect(pinPoints(tables(), membership({ to: '' }))).toEqual({ from: [130, 85] });
    expect(pinPoints(tables({ teams: { ports: undefined } }), membership())).toEqual({
      from: [130, 85],
    });
    expect(
      pinPoints(tables({ users: { ports: undefined }, teams: { ports: undefined } }), membership()),
    ).toBeUndefined();
  });

  it('keeps the distinct rows of a self-relationship on one wall', () => {
    const self = membership({ to: 'users', relativeToPort: [1, 0.4] });
    expect(pinPoints(tables(), self)).toEqual({ from: [130, 85], to: [130, 60] });
    expect(
      pinPoints(tables(), { ...self, relativeFromPort: undefined, relativeToPort: undefined }),
    ).toEqual({ from: [130, 85], to: [130, 60] });
  });

  it.each([
    ['table-level', {}],
    ['same-row', { fromPortId: 'team_id', toPortId: 'team_id' }],
  ])('leaves a %s self-relationship whose ends coincide unpinned', (_, ports) => {
    const self: NewConnection = { id: 'self', from: 'users', to: 'users', ...ports };
    expect(pins(tables(), self)).toBeUndefined();
  });

  it.each(['straight', 'arc'] as const)(
    'reads no stored attachment on %s lines: an unnamed end sits at the header mid-row, not a corner',
    (connectorStyle) => {
      // the corners a caller derives from a diagonal line's points
      const derived = membership({
        connectorStyle,
        fromPortId: undefined,
        toPortId: undefined,
        relativeFromPort: [1, 1],
        relativeToPort: [0, 0],
      });
      expect(pins(tables(), derived)).toEqual({ from: [130, 35], to: [400, 85] });
    },
  );

  it('leaves the connection and the layout untouched', () => {
    const layoutManager = layout(tables({ users: { x: 601 } }));
    const connection = membership();
    resolvePortPins(layoutManager, connection);
    expect(connection).toEqual(membership());
    expect(layoutManager.stagedChanges).toBeUndefined();
  });
});

describe('routeConnections with ports', () => {
  it('spreads unnamed table-level ends strictly inside the header band and keeps parallel pairs ordered', () => {
    const [users, teams] = tables();
    const manager = layout([users, teams, { ...teams, id: 'audit', y: 260 }]);
    routeConnections({
      layoutManager: manager,
      repair: false,
      connectionsToRoute: [
        { id: 'seller', from: 'users', to: 'teams' },
        { id: 'auditLog', from: 'users', to: 'audit' },
        { id: 'buyer', from: 'users', to: 'teams' },
      ],
    });
    const path = (id: string) => absoluteConnectionPoints(manager.getConnectionById(id)!);
    const buyer = path('buyer');
    const seller = path('seller');
    const audit = path('auditLog');
    // All three unnamed attachments stay strictly inside `users`'s header [20, 50] (never on field rows!).
    for (const p of [seller[0], buyer[0], audit[0]]) {
      expect(p[0]).toBe(130);
      expect(p[1]).toBeGreaterThanOrEqual(20);
      expect(p[1]).toBeLessThanOrEqual(50);
    }
    // Parallel pair (`seller`, `buyer`) stays separated in identical order on both walls and above `auditLog`.
    expect(Math.abs(seller[0][1] - buyer[0][1])).toBeGreaterThanOrEqual(8);
    expect(Math.sign(seller[0][1] - buyer[0][1])).toBe(
      Math.sign(seller.at(-1)![1] - buyer.at(-1)![1]),
    );
    expect(Math.max(seller[0][1], buyer[0][1])).toBeLessThan(audit[0][1]);
    // Both `teams` ends stay inside `teams`'s header [70, 100].
    for (const p of [seller.at(-1)!, buyer.at(-1)!]) {
      expect(p[0]).toBe(400);
      expect(p[1]).toBeGreaterThanOrEqual(70);
      expect(p[1]).toBeLessThanOrEqual(100);
    }
    expect(audit.at(-1)).toEqual([400, 275]); // the only attachment on this wall uses exact header mid
  });

  it.each([false, true])(
    'keeps saved and named attachments when adding a link (reroute saved: %s)',
    (rerouteSaved) => {
      const manager = layout(tables());
      const saved = { id: 'saved', from: 'users', to: 'teams' };
      routeConnections({
        layoutManager: manager,
        repair: false,
        connectionsToRoute: [
          { connection: saved, endpointPins: { from: [130, 38], to: [400, 88] } },
        ],
      });
      manager.applyStagedChanges();
      routeConnections({
        layoutManager: manager,
        repair: false,
        connectionsToRoute: [
          ...(rerouteSaved ? [saved] : []),
          { id: 'new', from: 'users', to: 'teams', toPortId: 'id' },
        ],
      });
      const added = absoluteConnectionPoints(manager.getConnectionById('new')!);
      expect(added[0][0]).toBe(130);
      expect(added[0][1]).toBeGreaterThan(38);
      expect(added.at(-1)).toEqual([400, 110]);
      const existing = absoluteConnectionPoints(manager.getConnectionById('saved')!);
      expect(existing[0]).toEqual([130, 38]);
      expect(existing.at(-1)).toEqual([400, 88]);
    },
  );

  it('routes an elbow line from row to row and stores where it attached', () => {
    const layoutManager = layout(tables());
    const { fallbacks } = routeConnections({
      layoutManager,
      repair: false,
      connectionsToRoute: [membership({ relativeFromPort: undefined, relativeToPort: undefined })],
    });
    expect(fallbacks).toEqual(new Set());
    const routed = layoutManager.getConnectionById('membership')!;
    const points = absoluteConnectionPoints(routed);
    expectOrthogonal(points);
    expect([points[0], points.at(-1)]).toEqual([
      [130, 85],
      [400, 110],
    ]);
    expect([routed.relativeFromPort, routed.relativeToPort]).toEqual([
      [1, 0.65],
      [0, 0.4],
    ]);
  });

  it.each([{}, { fromPortId: 'team_id', toPortId: 'team_id' }])(
    'routes a self-relationship whose ends coincide as on an entity without ports: %j',
    (ports) => {
      const route = (entities: LayoutEntity[]) => {
        const layoutManager = layout(entities);
        routeConnections({
          layoutManager,
          repair: false,
          connectionsToRoute: [{ id: 'self', from: 'users', to: 'users', ...ports }],
        });
        return absoluteConnectionPoints(layoutManager.getConnectionById('self')!);
      };
      expect(route(tables())).toEqual(route(tables({ users: { ports: undefined } })));
    },
  );

  it('routes new ends authored on the top and bottom faces as on entities without ports', () => {
    const route = (entities: LayoutEntity[]) => {
      const layoutManager = layout(entities);
      routeConnections({
        layoutManager,
        repair: false,
        connectionsToRoute: [
          {
            id: 'stacked',
            from: 'users',
            to: 'teams',
            authoredFromFace: 'down',
            authoredToFace: 'up',
          },
        ],
      });
      return absoluteConnectionPoints(layoutManager.getConnectionById('stacked')!);
    };
    const stacked = { x: 0, y: 300 };
    const points = route(tables({ teams: stacked }));
    expect([points[0][1], points.at(-1)![1]]).toEqual([120, 300]);
    expect(points).toEqual(
      route(tables({ users: { ports: undefined }, teams: { ...stacked, ports: undefined } })),
    );
  });

  it.each(['straight', 'arc'] as const)(
    'pins %s lines to their rows, row to row as they move, keeping their style',
    (connectorStyle) => {
      const layoutManager = layout(tables());
      const bend = connectorStyle === 'arc' ? { bend: 40 } : {};
      routeConnections({
        layoutManager,
        repair: false,
        connectionsToRoute: [membership({ connectorStyle, ...bend })],
      });
      const drawn = layoutManager.getConnectionById('membership')!;
      expect(absoluteConnectionPoints(drawn)).toEqual([
        [130, 85],
        [400, 110],
      ]);
      expect([drawn.relativeFromPort, drawn.relativeToPort]).toEqual([undefined, undefined]);
      layoutManager.applyStagedChanges();
      layoutManager.updateEntity('teams', { deltaY: 150 });
      routeConnections({
        layoutManager,
        repair: false,
        updates: new Map([['teams', { deltaY: 150 }]]),
      });
      const moved = layoutManager.getConnectionById('membership')!;
      expect(absoluteConnectionPoints(moved)).toEqual([
        [130, 85],
        [400, 260],
      ]);
      expect(moved).toMatchObject({ connectorStyle, ...bend });
    },
  );

  it.each(['straight', 'arc'] as const)(
    'leaves %s lines on their own binding when their pins are an empty object',
    (connectorStyle) => {
      const route = (entities: LayoutEntity[]) => {
        const layoutManager = layout(entities);
        const unpinned = (connection: NewConnection) => ({ connection, endpointPins: {} });
        routeConnections({
          layoutManager,
          repair: false,
          connectionsToRoute: [unpinned(membership({ connectorStyle }))],
        });
        const drawn = absoluteConnectionPoints(layoutManager.getConnectionById('membership')!);
        layoutManager.applyStagedChanges();
        layoutManager.updateEntity('teams', { deltaY: 150 });
        routeConnections({
          layoutManager,
          repair: false,
          connectionsToRoute: [unpinned(layoutManager.getConnectionById('membership')!)],
        });
        return [drawn, absoluteConnectionPoints(layoutManager.getConnectionById('membership')!)];
      };
      expect(route(tables())).toEqual(
        route(tables({ users: { ports: undefined }, teams: { ports: undefined } })),
      );
    },
  );

  // a face on the table end sends the new line through faceAnchoredSegment; the port still pins it
  it.each<Pick<NewConnection, 'authoredToFace'>>([{}, { authoredToFace: 'right' }])(
    "aims a straight line's other end at its pin, drawn and as the table moves: %j",
    (face) => {
      const [users] = tables();
      // centre (350, -120), above and to the right of users
      const shape: LayoutEntity = { id: 'shape', x: 300, y: -150, width: 100, height: 60 };
      const layoutManager = layout([users, shape]);
      routeConnections({
        layoutManager,
        repair: false,
        connectionsToRoute: [
          {
            id: 'link',
            from: 'shape',
            to: 'users',
            toPortId: 'id',
            connectorStyle: 'straight',
            ...face,
          },
        ],
      });
      // the shape end is where the line from the shape's centre to the pin leaves the shape's bottom
      const aimed = () => {
        const [start, end] = absoluteConnectionPoints(layoutManager.getConnectionById('link')!);
        expect(start[1]).toBeCloseTo(-90, 6);
        const across = (start[0] - 350) * (end[1] + 120) - (start[1] + 120) * (end[0] - 350);
        expect(across).toBeCloseTo(0, 6);
        return end;
      };
      expect(aimed()).toEqual([130, 60]);
      layoutManager.applyStagedChanges();
      layoutManager.updateEntity('users', { deltaY: 150 });
      routeConnections({
        layoutManager,
        repair: false,
        updates: new Map([['users', { deltaY: 150 }]]),
      });
      expect(aimed()).toEqual([130, 210]);
    },
  );
});

describe('ERD multi-table named-port routing sanity', () => {
  function segmentPiercesTable(
    a: readonly [number, number],
    b: readonly [number, number],
    table: LayoutEntity,
  ): boolean {
    const eps = 0.5;
    const minX = Math.min(a[0], b[0]);
    const maxX = Math.max(a[0], b[0]);
    const minY = Math.min(a[1], b[1]);
    const maxY = Math.max(a[1], b[1]);
    if (Math.abs(a[1] - b[1]) <= eps) {
      return (
        a[1] > table.y + eps &&
        a[1] < table.y + table.height - eps &&
        maxX > table.x + eps &&
        minX < table.x + table.width - eps
      );
    }
    return (
      a[0] > table.x + eps &&
      a[0] < table.x + table.width - eps &&
      maxY > table.y + eps &&
      minY < table.y + table.height - eps
    );
  }

  /** Realistic 5-table ERD: orgs, users, projects, tasks (with self-ref), comments. */
  function erdSchema(): { entities: LayoutEntity[]; connections: NewConnection[] } {
    const entities: LayoutEntity[] = [
      {
        id: 'orgs',
        x: 40,
        y: 60,
        width: 200,
        height: 120,
        ports: rows({ id: [30, 30], name: [60, 30], plan: [90, 30] }),
      },
      {
        id: 'users',
        x: 380,
        y: 20,
        width: 200,
        height: 150,
        ports: rows({ id: [30, 30], org_id: [60, 30], email: [90, 30], role: [120, 30] }),
      },
      {
        id: 'projects',
        x: 380,
        y: 240,
        width: 200,
        height: 150,
        ports: rows({ id: [30, 30], org_id: [60, 30], owner_id: [90, 30], slug: [120, 30] }),
      },
      {
        id: 'tasks',
        x: 720,
        y: 40,
        width: 210,
        height: 180,
        ports: rows({
          id: [30, 30],
          org_id: [60, 30],
          project_id: [90, 30],
          assignee_id: [120, 30],
          parent_id: [150, 30],
        }),
      },
      {
        id: 'comments',
        x: 720,
        y: 280,
        width: 210,
        height: 150,
        ports: rows({ id: [30, 30], task_id: [60, 30], user_id: [90, 30], body: [120, 30] }),
      },
    ];

    const connections: NewConnection[] = [
      // 3-way FK fan-in to shared orgs.id PK row (auto-grouped via entity.ports)
      { id: 'users_org', from: 'users', to: 'orgs', fromPortId: 'org_id', toPortId: 'id' },
      { id: 'projects_org', from: 'projects', to: 'orgs', fromPortId: 'org_id', toPortId: 'id' },
      { id: 'tasks_org', from: 'tasks', to: 'orgs', fromPortId: 'org_id', toPortId: 'id' },
      // Cross-table FK links
      {
        id: 'projects_owner',
        from: 'projects',
        to: 'users',
        fromPortId: 'owner_id',
        toPortId: 'id',
      },
      {
        id: 'tasks_project',
        from: 'tasks',
        to: 'projects',
        fromPortId: 'project_id',
        toPortId: 'id',
      },
      {
        id: 'tasks_assignee',
        from: 'tasks',
        to: 'users',
        fromPortId: 'assignee_id',
        toPortId: 'id',
      },
      {
        id: 'comments_task',
        from: 'comments',
        to: 'tasks',
        fromPortId: 'task_id',
        toPortId: 'id',
      },
      {
        id: 'comments_user',
        from: 'comments',
        to: 'users',
        fromPortId: 'user_id',
        toPortId: 'id',
      },
      // Distinct-row self-relationship on one wall (tasks.parent_id -> tasks.id)
      {
        id: 'tasks_parent',
        from: 'tasks',
        to: 'tasks',
        fromPortId: 'parent_id',
        toPortId: 'id',
      },
      // Table-level header attachment mixed with field-level connections
      { id: 'comments_project_note', from: 'comments', to: 'projects' },
    ];

    return { entities, connections };
  }

  it.each([
    { label: 'fast (repair: false)', repair: false as const },
    { label: 'commit (COMMIT_REPAIR)', repair: COMMIT_REPAIR },
  ])(
    'routes a 5-table ERD spreading multi-FK rows inside their row bands and keeping solo rows centered ($label)',
    ({ repair }) => {
      const { entities, connections } = erdSchema();
      const layoutManager = layout(entities);
      const { fallbacks } = routeConnections({
        layoutManager,
        repair,
        connectionsToRoute: connections,
      });

      expect(fallbacks).toEqual(new Set());

      for (const conn of connections) {
        const expectedPins = resolvePortPins(layoutManager, conn)!;
        const routed = layoutManager.getConnectionById(conn.id)!;
        const pts = absoluteConnectionPoints(routed);

        expect(pts.length).toBeGreaterThanOrEqual(2);
        expectOrthogonal(pts);
        // Every endpoint lands on its resolved wall and within its port band (or exact pin if solo).
        expect(pts[0][0]).toBe(expectedPins.from![0]);
        expect(pts.at(-1)![0]).toBe(expectedPins.to![0]);
        if (expectedPins.fromRange) {
          expect(pts[0][1]).toBeGreaterThanOrEqual(expectedPins.fromRange[0]);
          expect(pts[0][1]).toBeLessThanOrEqual(expectedPins.fromRange[1]);
        } else {
          expect(pts[0]).toEqual(expectedPins.from);
        }
        if (expectedPins.toRange) {
          expect(pts.at(-1)![1]).toBeGreaterThanOrEqual(expectedPins.toRange[0]);
          expect(pts.at(-1)![1]).toBeLessThanOrEqual(expectedPins.toRange[1]);
        } else {
          expect(pts.at(-1)).toEqual(expectedPins.to);
        }

        // No segment may pierce any table body.
        for (let i = 0; i + 1 < pts.length; i += 1) {
          for (const table of entities) {
            expect(segmentPiercesTable(pts[i], pts[i + 1], table)).toBe(false);
          }
        }
      }

      // 3-way FK fan-in to `orgs.id` ([90, 120]) spreads to 3 distinct non-merged tracks inside the row!
      const orgsIdYs = ['users_org', 'projects_org', 'tasks_org']
        .map((id) => absoluteConnectionPoints(layoutManager.getConnectionById(id)!).at(-1)![1])
        .sort((a, b) => a - b);
      expect(orgsIdYs[1] - orgsIdYs[0]).toBeGreaterThanOrEqual(8);
      expect(orgsIdYs[2] - orgsIdYs[1]).toBeGreaterThanOrEqual(8);

      // Distinct-row self-relationship loops cleanly outside `tasks`'s right wall (x > 930),
      // keeping solo `tasks.parent_id` centered at 205 and spreading cleanly against `comments_task` on `tasks.id` ([70, 100]).
      const selfPts = absoluteConnectionPoints(layoutManager.getConnectionById('tasks_parent')!);
      const commentsTaskPts = absoluteConnectionPoints(
        layoutManager.getConnectionById('comments_task')!,
      );
      expect(selfPts.length).toBeGreaterThanOrEqual(4);
      expect(selfPts[0]).toEqual([930, 205]);
      expect(selfPts.at(-1)![0]).toBe(930);
      expect(selfPts.at(-1)![1]).toBeGreaterThanOrEqual(70);
      expect(selfPts.at(-1)![1]).toBeLessThanOrEqual(100);
      expect(Math.abs(selfPts.at(-1)![1] - commentsTaskPts.at(-1)![1])).toBeGreaterThanOrEqual(8);
      expect(selfPts.some(([x]) => x > 930)).toBe(true);
    },
  );

  it('merges shared row pins to exact mid-row when groupedPinnedPorts is explicitly true', () => {
    const { entities, connections } = erdSchema();
    const layoutManager = layout(entities);
    const { fallbacks } = routeConnections({
      layoutManager,
      repair: COMMIT_REPAIR,
      groupedPinnedPorts: true,
      connectionsToRoute: connections,
    });
    expect(fallbacks).toEqual(new Set());
    for (const id of ['users_org', 'projects_org', 'tasks_org']) {
      const pts = absoluteConnectionPoints(layoutManager.getConnectionById(id)!);
      expect(pts.at(-1)).toEqual([240, 105]);
    }
  });

  it('collapses overcrowded port bands to mid while spreading comfortably-sized bands in the same batch', () => {
    const hub: LayoutEntity = {
      id: 'hub',
      x: 40,
      y: 40,
      width: 180,
      height: 150,
      ports: [
        { id: HEADER_PORT_ID, y: 0, height: 40, allowCrossover: true },
        { id: 'id', y: 40, height: 36, allowCrossover: true }, // usable 28px => max 4 lines at 8px
        { id: 'owner_id', y: 76, height: 36, allowCrossover: true },
      ],
    };
    const targets: LayoutEntity[] = Array.from({ length: 6 }, (_, i) => ({
      id: `t${i}`,
      x: 380,
      y: 20 + i * 90,
      width: 160,
      height: 72,
      ports: [
        { id: HEADER_PORT_ID, y: 0, height: 36, allowCrossover: true },
        { id: 'hub_id', y: 36, height: 36, allowCrossover: true },
      ],
    }));
    const conns: NewConnection[] = [
      // 6 FKs into hub.id (overflows 36px row => collapses all 6 to exact mid y = 40 + 40 + 18 = 98)
      ...targets.map((t, i) => ({
        id: `crowd-${i}`,
        from: 'hub',
        to: t.id,
        fromPortId: 'id',
        toPortId: 'hub_id',
      })),
      // 2 FKs into hub.owner_id (fits cleanly => spreads inside [116, 152] around y = 134)
      { id: 'pair-0', from: 'hub', to: 't2', fromPortId: 'owner_id', toPortId: 'header' },
      { id: 'pair-1', from: 'hub', to: 't4', fromPortId: 'owner_id', toPortId: 'header' },
    ];
    const layoutManager = layout([hub, ...targets]);
    const { fallbacks } = routeConnections({
      layoutManager,
      repair: COMMIT_REPAIR,
      connectionsToRoute: conns,
    });
    expect(fallbacks).toEqual(new Set());
    for (let i = 0; i < 6; i += 1) {
      const pts = absoluteConnectionPoints(layoutManager.getConnectionById(`crowd-${i}`)!);
      expect(pts[0]).toEqual([220, 98]);
    }
    const pairYs = ['pair-0', 'pair-1']
      .map((id) => absoluteConnectionPoints(layoutManager.getConnectionById(id)!)[0][1])
      .sort((a, b) => a - b);
    expect(pairYs[0]).toBeGreaterThanOrEqual(116);
    expect(pairYs[1]).toBeLessThanOrEqual(152);
    expect(pairYs[1] - pairYs[0]).toBeGreaterThanOrEqual(10);
  });

  it('supports explicit EndpointPins range tuples and symmetric numeric buffers, respecting groupedPinnedPorts', () => {
    const a: LayoutEntity = { id: 'a', x: 0, y: 0, width: 120, height: 140 };
    const b: LayoutEntity = { id: 'b', x: 320, y: 0, width: 120, height: 140 };
    const requests = ['c1', 'c2'].map((id) => ({
      connection: { id, from: 'a', to: 'b' },
      endpointPins: {
        from: [120, 60] as [number, number],
        fromRange: [40, 80] as readonly [number, number],
        to: [320, 90] as [number, number],
        toRange: 18,
      },
    }));

    // Unmerged: spreads both ends inside [40, 80] and [72, 108] with >= 10px separation.
    const spreadMgr = layout([a, b]);
    expect(
      routeConnections({ layoutManager: spreadMgr, repair: false, connectionsToRoute: requests })
        .fallbacks,
    ).toEqual(new Set());
    const p1 = absoluteConnectionPoints(spreadMgr.getConnectionById('c1')!);
    const p2 = absoluteConnectionPoints(spreadMgr.getConnectionById('c2')!);
    expect(Math.abs(p1[0][1] - p2[0][1])).toBeGreaterThanOrEqual(10);
    expect(Math.abs(p1.at(-1)![1] - p2.at(-1)![1])).toBeGreaterThanOrEqual(10);
    for (const p of [p1, p2]) {
      expect(p[0][1]).toBeGreaterThanOrEqual(40);
      expect(p[0][1]).toBeLessThanOrEqual(80);
      expect(p.at(-1)![1]).toBeGreaterThanOrEqual(72);
      expect(p.at(-1)![1]).toBeLessThanOrEqual(108);
    }

    // Explicit port merge: collapses both ends back to exact [120, 60] and [320, 90].
    const mergedMgr = layout([a, b]);
    expect(
      routeConnections({
        layoutManager: mergedMgr,
        repair: false,
        groupedPinnedPorts: true,
        connectionsToRoute: requests,
      }).fallbacks,
    ).toEqual(new Set());
    for (const id of ['c1', 'c2']) {
      const pts = absoluteConnectionPoints(mergedMgr.getConnectionById(id)!);
      expect(pts[0]).toEqual([120, 60]);
      expect(pts.at(-1)).toEqual([320, 90]);
    }
  });

  it('flips port walls cleanly on live table drag across crossover while preserving fractional mid-rows', () => {
    const entities: LayoutEntity[] = [
      {
        id: 'orgs',
        x: 40.5,
        y: 60.25,
        width: 200,
        height: 120,
        ports: rows({ id: [30.25, 30.5], name: [60.75, 30] }),
      },
      {
        id: 'users',
        x: 380,
        y: 80,
        width: 200,
        height: 120,
        ports: rows({ id: [30, 30], org_id: [60.5, 30] }),
      },
    ];
    const layoutManager = layout(entities);
    const conn: NewConnection = {
      id: 'users_org',
      from: 'users',
      to: 'orgs',
      fromPortId: 'org_id',
      toPortId: 'id',
    };
    routeConnections({ layoutManager, repair: COMMIT_REPAIR, connectionsToRoute: [conn] });
    const initial = absoluteConnectionPoints(layoutManager.getConnectionById('users_org')!);
    expectOrthogonal(initial);
    // users left wall (380, 155.5) -> orgs right wall (240.5, 105.75)
    expect(initial[0]).toEqual([380, 155.5]);
    expect(initial.at(-1)).toEqual([240.5, 105.75]);

    // Drag `orgs` far right past `users` (+600px) so walls flip via allowCrossover.
    layoutManager.applyStagedChanges();
    layoutManager.updateEntity('orgs', { deltaX: 600, deltaY: 40 });
    const { fallbacks } = routeConnections({
      layoutManager,
      repair: false,
      updates: new Map([['orgs', { deltaX: 600, deltaY: 40 }]]),
    });
    expect(fallbacks).toEqual(new Set());
    const afterDrag = absoluteConnectionPoints(layoutManager.getConnectionById('users_org')!);
    expectOrthogonal(afterDrag);
    // Flipped walls: users right wall (580, 155.5) -> orgs left wall (640.5, 145.75)
    expect(afterDrag[0]).toEqual([580, 155.5]);
    expect(afterDrag.at(-1)).toEqual([640.5, 145.75]);
    for (let i = 0; i + 1 < afterDrag.length; i += 1) {
      for (const table of layoutManager.getEntities()) {
        expect(segmentPiercesTable(afterDrag[i], afterDrag[i + 1], table)).toBe(false);
      }
    }
  });

  it('snaps a freshly re-bound static endpoint on a row edge to mid-row, while preserving spread offsets during table drag', () => {
    const [users, baseTeams] = tables();
    const teams: LayoutEntity = {
      ...baseTeams,
      ports: rows({ id: [30, 30], owner: [60, 40] }),
    };
    // Pre-existing route whose `to` endpoint sits on the exact bottom edge of `teams`'s last row
    // (`owner`: y=130..170 -> 170), simulating an endpoint drop on the bottom edge of a table.
    const edgeDrop = new LayoutManager({
      entities: [users, teams],
      connections: [
        {
          id: 'c1',
          from: 'users',
          to: 'teams',
          fromPortId: 'id',
          toPortId: 'owner',
          x: 130,
          y: 60,
          points: [
            [0, 0],
            [135, 0],
            [135, 110],
            [270, 110],
          ],
          relativeFromPort: [1, 0.4],
          relativeToPort: [0, 1],
        },
      ],
      primaryDirection: 'right',
      options: { marginBetweenEntities: 40 },
    });
    const dropped = edgeDrop.getConnectionById('c1')!;
    routeConnections({
      layoutManager: edgeDrop,
      repair: false,
      connectionsToRoute: [{ connection: dropped, endpointPins: resolvePortPins(edgeDrop, dropped) }],
    });
    // Snaps to mid-row of `owner` (70 + 60 + 20 = 150), not stuck on the bottom edge 170.
    expect(absoluteConnectionPoints(edgeDrop.getConnectionById('c1')!).at(-1)).toEqual([400, 150]);

    // Dragging a table with two spread connections on the same row preserves their spread offset
    // and keeps relativeToPort consistent with the shifted terminals.
    const twoMgr = layout([users, teams]);
    routeConnections({
      layoutManager: twoMgr,
      repair: false,
      connectionsToRoute: [
        { id: 'r1', from: 'users', to: 'teams', fromPortId: 'id', toPortId: 'owner' },
        { id: 'r2', from: 'users', to: 'teams', fromPortId: 'team_id', toPortId: 'owner' },
      ],
    });
    twoMgr.applyStagedChanges();
    const y1Before = absoluteConnectionPoints(twoMgr.getConnectionById('r1')!).at(-1)![1];
    const y2Before = absoluteConnectionPoints(twoMgr.getConnectionById('r2')!).at(-1)![1];
    expect(Math.abs(y1Before - y2Before)).toBeGreaterThanOrEqual(8);

    twoMgr.updateEntity('teams', { deltaX: 0, deltaY: 20 });
    routeConnections({
      layoutManager: twoMgr,
      repair: false,
      updates: new Map([['teams', { deltaX: 0, deltaY: 20 }]]),
    });
    const r1After = twoMgr.getConnectionById('r1')!;
    const r2After = twoMgr.getConnectionById('r2')!;
    const y1After = absoluteConnectionPoints(r1After).at(-1)![1];
    const y2After = absoluteConnectionPoints(r2After).at(-1)![1];
    expect(y1After).toBeCloseTo(y1Before + 20, 4);
    expect(y2After).toBeCloseTo(y2Before + 20, 4);
    expect(r1After.relativeToPort![1] * teams.height).toBeCloseTo(y1After - (teams.y + 20), 4);
    expect(r2After.relativeToPort![1] * teams.height).toBeCloseTo(y2After - (teams.y + 20), 4);
  });
});
