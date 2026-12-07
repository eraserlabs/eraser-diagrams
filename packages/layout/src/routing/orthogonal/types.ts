import type {
  Axis,
  AxisSpan,
  Direction,
  LayoutEntity,
  PositionProps,
  XYPoint,
} from '../../types.js';
import type { LabelSize, RouteEndpoint, RouteSearchRequest } from '../contract.js';
import type { RoutingScene } from './scene.js';

export type OrthogonalRoutingMode = 'fast' | 'commit';

export interface OrthogonalRoutingRequest extends RouteSearchRequest {
  /** Exact incumbent geometry: participate without moving or changing topology. */
  readonly adoptedPoints?: readonly (readonly [number, number])[];
  readonly labelSize?: LabelSize;
}

export interface OrthogonalRoutingOptions {
  readonly mode: OrthogonalRoutingMode;
  /** Cooperative repair time budget in commit mode (defaults to 100ms). */
  readonly repairTimeBudgetMs?: number;
  /** Opt-in: allow unauthored endpoints to switch to a clearer adjacent face. */
  readonly allowFaceFlexibility?: boolean;
  /** Number of negotiated congestion passes in fast mode (defaults to 1). */
  readonly fastNegotiationPasses?: number;
  /** Enable mid-QP label breathing in fast mode as well as commit mode. */
  readonly fastLabelBreathing?: boolean;
}

export interface FaceVisibilityInterval {
  readonly span: AxisSpan;
  /** Available outward clear distance from the face along this interval. */
  readonly clearDepth: number;
  /** True when the interval attaches from inside a container face (child-to-ancestor). */
  readonly inward?: boolean;
}

export interface RouteTopology {
  readonly requestIndex: number;
  /** Possibly switched face when `allowFaceFlexibility` is enabled; defaults to request endpoints. */
  readonly from: RouteEndpoint;
  readonly to: RouteEndpoint;
  /** Coarse obstacle-free orthogonal polyline (maximal alternating runs). */
  readonly points: readonly XYPoint[];
  /** Selected face visibility interval at each unpinned end. */
  readonly fromInterval?: AxisSpan;
  readonly toInterval?: AxisSpan;
  /** Planar edge sequence on the channel skeleton for exact discrete bundle chirality ordering. */
  readonly planarWalk?: readonly number[];
  /** Optional preferred run index for label hosting identified during search. */
  readonly labelHostRunIndex?: number;
  readonly adopted?: boolean;
}

export interface RepairPenalties {
  /** Extra cost for traversing regions / points where defects occurred. */
  readonly regionPenalties: readonly {
    readonly rect: PositionProps;
    readonly cost: number;
  }[];
  /** Optional per-route avoided segments (e.g. crossed or crowded runs). */
  readonly avoidedSegments?: readonly {
    readonly from: XYPoint;
    readonly to: XYPoint;
    readonly cost: number;
  }[];
  /** Allow trying alternative faces for unauthored endpoints on this reroute. */
  readonly allowAltFaces?: boolean;
}

export interface FrontendSearchResult {
  readonly topologies: readonly (RouteTopology | undefined)[];
  readonly failures: readonly { readonly requestIndex: number; readonly reason: string }[];
  readonly metrics: {
    readonly passes: number;
    readonly expandedStates: number;
    readonly searchMs: number;
  };
}

export interface OrthogonalLabelPlacement {
  readonly routeIndex: number;
  readonly rect: PositionProps;
  readonly state: 'on-line' | 'offline' | 'forced-offline';
  readonly segmentIndex?: number;
  /** True when the route's host segment received clean symmetric U-step label breathing. */
  readonly displaced?: boolean;
  readonly collisions: {
    readonly entity: number;
    readonly line: number;
    readonly label: number;
  };
}

export interface OrthogonalStageTimings {
  readonly sceneMs: number;
  readonly familiesMs: number;
  readonly skeletonBuildMs: number;
  readonly searchMs: number;
  readonly orderingMs: number;
  readonly qpPass1Ms: number;
  readonly labelsMidMs: number;
  readonly qpPass2Ms: number;
  readonly labelsFinalMs: number;
  readonly repairMs: number;
  readonly totalMs: number;
}

export interface OrthogonalRoutingResult {
  readonly mode: OrthogonalRoutingMode;
  readonly routes: readonly (readonly XYPoint[])[];
  /** Pre-label-breathing routes (used by bend-count parity metrics when a route is U-step displaced). */
  readonly baseRoutes?: readonly (readonly XYPoint[])[];
  /** Resolved endpoints (may reflect alternate face if `allowFaceFlexibility` was used). */
  readonly resolvedEndpoints: readonly {
    readonly from: RouteEndpoint;
    readonly to: RouteEndpoint;
  }[];
  readonly failedRequestIndexes: readonly number[];
  readonly labels: readonly OrthogonalLabelPlacement[];
  readonly timings: OrthogonalStageTimings;
  readonly diagnostics: {
    readonly searchPasses: number;
    readonly expandedStates: number;
    readonly orderingForcedCrossings: number;
    readonly qpComponents: number;
    readonly qpCapacityReductions: number;
    readonly repairPasses: number;
    readonly repairEvaluations: number;
  };
}

export type FamilyKind = 'face-pair' | 'aligned-fan' | 'loose-fan' | 'aligned-peers';

export interface FamilyBendPair {
  readonly routeA: number;
  readonly sideA: 'from' | 'to';
  readonly routeB: number;
  readonly sideB: 'from' | 'to';
  readonly confidence: number;
  readonly kind: FamilyKind;
}

export interface FamilyGroup {
  readonly id: string;
  readonly kind: FamilyKind;
  readonly routeIndexes: readonly number[];
  readonly anchorEntityIndex?: number;
  readonly anchorFace?: Direction;
  readonly confidence: number;
  /** Preferred shared transverse band for the family spine (if geometrically well-defined). */
  readonly spineAxis?: Axis;
  readonly spineBand?: AxisSpan;
  readonly spineTravel?: AxisSpan;
}

export interface FamilyPlan {
  readonly groups: readonly FamilyGroup[];
  readonly bendPairs: readonly FamilyBendPair[];
  /** Map from routeIndex -> family group indexes it belongs to. */
  readonly groupsByRoute: readonly (readonly number[])[];
}

export interface SceneObstacle extends PositionProps {
  readonly obstacleIndex: number;
  /** Entity index in `scene.entities` (shared by body & its external text). */
  readonly entityIndex: number;
  readonly isExternalText: boolean;
}

export interface SceneGroupTitle extends PositionProps {
  readonly entityIndex: number;
}

export interface SceneAdoptedSegment extends PositionProps {
  readonly requestIndex: number;
  readonly from: XYPoint;
  readonly to: XYPoint;
  readonly axis: Axis;
  readonly track: number;
}

export interface RoutingSceneView {
  readonly bounds: PositionProps;
  readonly entities: readonly LayoutEntity[];
  readonly sourceEntities: readonly LayoutEntity[];
  readonly obstacles: readonly SceneObstacle[];
  readonly containers: readonly number[];
  readonly groupTitles: readonly SceneGroupTitle[];
  readonly adoptedSegments: readonly SceneAdoptedSegment[];
  readonly parentIndex: Int32Array;
}

export interface RoutingGraphWorld {
  readonly buildMs: number;
  readonly stats: Readonly<Record<string, number>>;
  /** True when the graph was built for an incremental live-drag ROI box. */
  readonly isRoi?: boolean;
}

export interface TopologySearcher<W extends RoutingGraphWorld = RoutingGraphWorld> {
  build(
    scene: RoutingScene,
    requests: readonly OrthogonalRoutingRequest[],
    families: FamilyPlan,
    options?: { readonly allowFaceFlexibility?: boolean; readonly disableRoi?: boolean },
  ): W;
  searchBatch(
    world: W,
    scene: RoutingScene,
    requests: readonly OrthogonalRoutingRequest[],
    families: FamilyPlan,
    options: {
      readonly mode: OrthogonalRoutingMode;
      readonly allowFaceFlexibility: boolean;
      readonly negotiationPasses: number;
    },
  ): FrontendSearchResult;
  rerouteSubset(
    world: W,
    scene: RoutingScene,
    requests: readonly OrthogonalRoutingRequest[],
    families: FamilyPlan,
    current: readonly (RouteTopology | undefined)[],
    routeIndexes: readonly number[],
    penalties: RepairPenalties,
  ): FrontendSearchResult;
}
