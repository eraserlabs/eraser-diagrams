import { OPPOSITE_DIRECTION } from '../../directionUtils.js';
import { clamp, midpoint } from '../../rangeUtils.js';
import type { Axis, AxisSpan, Direction, LayoutEntity } from '../../types.js';
import { isPointEndpoint, type EntityRouteEndpoint } from '../contract.js';
import { faceCrossSpan, faceNormalAxis, facePlane, outwardSign } from '../geometry.js';
import type { RoutingScene } from './scene.js';
import type {
  FamilyBendPair,
  FamilyGroup,
  FamilyKind,
  FamilyPlan,
  OrthogonalRoutingRequest,
} from './types.js';

const ALIGNMENT_GOOD = 0.05;
const ALIGNMENT_BAD = 0.3;
const LOCALITY_GOOD = 1;
const LOCALITY_BAD = 3;
const PEER_MULTIPLIER = 0.65;

interface EndpointPhase {
  readonly routeIndex: number;
  readonly side: 'from' | 'to';
  readonly entityIndex: number;
  readonly face: Direction;
  readonly remoteEntityIndex: number;
  readonly remoteFace: Direction;
}

function ramp(value: number, good: number, bad: number): number {
  return clamp((bad - value) / Math.max(1e-6, bad - good), 0, 1);
}

function faceCenter(entity: LayoutEntity, face: Direction): number {
  return midpoint(faceCrossSpan(entity, face));
}

function entityExtentAlong(entity: LayoutEntity, axis: Axis): number {
  return axis === 'x' ? entity.width : entity.height;
}

function fanPairConfidence(
  entities: readonly LayoutEntity[],
  a: EndpointPhase,
  b: EndpointPhase,
): number {
  const anchor = entities[a.entityIndex];
  const remoteA = entities[a.remoteEntityIndex];
  const remoteB = entities[b.remoteEntityIndex];
  const normalAxis = faceNormalAxis(a.face);
  const crossAxis: Axis = normalAxis === 'x' ? 'y' : 'x';
  const sign = outwardSign(a.face);

  const anchorPlane = facePlane(anchor, a.face);
  const planeA = facePlane(remoteA, a.remoteFace);
  const planeB = facePlane(remoteB, b.remoteFace);
  const distA = (planeA - anchorPlane) * sign;
  const distB = (planeB - anchorPlane) * sign;

  // Both targets must lie on the outward side of the shared anchor face.
  if (distA <= 0 || distB <= 0) {
    return 0;
  }

  // Prefer opposing faces (or perpendicular faces in a coherent fan).
  const oppositeFace = OPPOSITE_DIRECTION[a.face];
  const faceMatch =
    a.remoteFace === oppositeFace && b.remoteFace === oppositeFace
      ? 1
      : a.remoteFace === b.remoteFace
        ? 0.7
        : 0.35;

  const scale = Math.max(
    40,
    Math.min(distA, distB),
    entityExtentAlong(remoteA, normalAxis),
    entityExtentAlong(remoteB, normalAxis),
  );
  const alignmentRatio = Math.abs(planeA - planeB) / scale;
  const alignment = ramp(alignmentRatio, ALIGNMENT_GOOD, ALIGNMENT_BAD);

  const crossScale = Math.max(
    40,
    entityExtentAlong(anchor, crossAxis),
    entityExtentAlong(remoteA, crossAxis),
    entityExtentAlong(remoteB, crossAxis),
  );
  const localityRatio =
    Math.abs(faceCenter(remoteA, a.remoteFace) - faceCenter(remoteB, b.remoteFace)) / crossScale;
  const locality = ramp(localityRatio, LOCALITY_GOOD, LOCALITY_BAD);

  // Even loose fans share a clear spine when both remotes face the anchor.
  const base = Math.max(alignment, 0.35 * locality);
  return clamp(base * faceMatch, 0, 1);
}

/**
 * Phase 0 structural family discovery: pure metadata over entities and assigned faces
 * (zero dependence on ink). Discovers face-pairs, aligned/loose fans, and aligned peers
 * to guide both topology spine-sharing and QP bend-alignment springs.
 */
export function discoverFamilies(
  scene: RoutingScene,
  requests: readonly OrthogonalRoutingRequest[],
): FamilyPlan {
  const { entities } = scene;
  const groups: FamilyGroup[] = [];
  const bendPairs: FamilyBendPair[] = [];
  const pairSeen = new Set<string>();

  const addBendPair = (pair: FamilyBendPair): void => {
    if (pair.routeA === pair.routeB || pair.confidence <= 0.05) {
      return;
    }
    const ordered =
      pair.routeA < pair.routeB || (pair.routeA === pair.routeB && pair.sideA < pair.sideB)
        ? pair
        : {
            routeA: pair.routeB,
            sideA: pair.sideB,
            routeB: pair.routeA,
            sideB: pair.sideA,
            confidence: pair.confidence,
            kind: pair.kind,
          };
    const key = `${ordered.routeA}:${ordered.sideA}|${ordered.routeB}:${ordered.sideB}`;
    if (pairSeen.has(key)) {
      return;
    }
    pairSeen.add(key);
    bendPairs.push(ordered);
  };

  // Collect entity-to-entity endpoints.
  const validRoutes: {
    routeIndex: number;
    from: EntityRouteEndpoint;
    to: EntityRouteEndpoint;
  }[] = [];
  const byAnchorFace = new Map<string, EndpointPhase[]>();
  const byFacePair = new Map<string, number[]>();

  for (let routeIndex = 0; routeIndex < requests.length; routeIndex += 1) {
    const req = requests[routeIndex];
    if (isPointEndpoint(req.from) || isPointEndpoint(req.to)) {
      continue;
    }
    if (req.from.entityIndex === req.to.entityIndex) {
      continue;
    }
    validRoutes.push({ routeIndex, from: req.from, to: req.to });

    // 1) Exact face-pairs (multi-edges between the same two entity faces).
    const endA = `${req.from.entityIndex}:${req.from.face}`;
    const endB = `${req.to.entityIndex}:${req.to.face}`;
    const fpKey = endA < endB ? `${endA}<->${endB}` : `${endB}<->${endA}`;
    const fpList = byFacePair.get(fpKey);
    if (fpList) {
      fpList.push(routeIndex);
    } else {
      byFacePair.set(fpKey, [routeIndex]);
    }

    // 2) Anchor-face buckets for fans (both outgoing and incoming fans).
    const phases: EndpointPhase[] = [
      {
        routeIndex,
        side: 'from',
        entityIndex: req.from.entityIndex,
        face: req.from.face,
        remoteEntityIndex: req.to.entityIndex,
        remoteFace: req.to.face,
      },
      {
        routeIndex,
        side: 'to',
        entityIndex: req.to.entityIndex,
        face: req.to.face,
        remoteEntityIndex: req.from.entityIndex,
        remoteFace: req.from.face,
      },
    ];
    for (const phase of phases) {
      const key = `${phase.entityIndex}:${phase.face}`;
      const list = byAnchorFace.get(key);
      if (list) {
        list.push(phase);
      } else {
        byAnchorFace.set(key, [phase]);
      }
    }
  }

  // Emit face-pair families.
  for (const [key, routeIndexes] of byFacePair) {
    if (routeIndexes.length < 2) {
      continue;
    }
    groups.push({
      id: `face-pair:${key}`,
      kind: 'face-pair',
      routeIndexes,
      confidence: 1,
    });
    for (let i = 0; i < routeIndexes.length; i += 1) {
      for (let j = i + 1; j < routeIndexes.length; j += 1) {
        addBendPair({
          routeA: routeIndexes[i],
          sideA: 'from',
          routeB: routeIndexes[j],
          sideB: 'from',
          confidence: 1,
          kind: 'face-pair',
        });
      }
    }
  }

  // Emit aligned-fan and loose-fan families.
  for (const [key, phases] of byAnchorFace) {
    if (phases.length < 2) {
      continue;
    }
    // Group by outward-facing coherent subsets (different remotes).
    const uniqueRemotes = new Set(phases.map((p) => p.remoteEntityIndex));
    if (uniqueRemotes.size < 2) {
      continue;
    }
    const anchor = entities[phases[0].entityIndex];
    const anchorFace = phases[0].face;
    const normalAxis = faceNormalAxis(anchorFace);
    const crossAxis: Axis = normalAxis === 'x' ? 'y' : 'x';
    const sign = outwardSign(anchorFace);
    const anchorPlane = facePlane(anchor, anchorFace);

    // Filter phases whose remote actually sits outward from this face.
    const outwardPhases = phases.filter((p) => {
      const remotePlane = facePlane(entities[p.remoteEntityIndex], p.remoteFace);
      return (remotePlane - anchorPlane) * sign > 0;
    });
    if (outwardPhases.length < 2) {
      continue;
    }

    let sumConf = 0;
    let pairCount = 0;
    let maxAligned = 0;
    let nearestRemotePlane = sign > 0 ? Infinity : -Infinity;
    let minCross = Infinity;
    let maxCross = -Infinity;

    for (const p of outwardPhases) {
      const remote = entities[p.remoteEntityIndex];
      const rp = facePlane(remote, p.remoteFace);
      nearestRemotePlane =
        sign > 0 ? Math.min(nearestRemotePlane, rp) : Math.max(nearestRemotePlane, rp);
      const rc = faceCenter(remote, p.remoteFace);
      minCross = Math.min(minCross, rc);
      maxCross = Math.max(maxCross, rc);
    }
    const anchorCenter = faceCenter(anchor, anchorFace);
    minCross = Math.min(minCross, anchorCenter);
    maxCross = Math.max(maxCross, anchorCenter);

    for (let i = 0; i < outwardPhases.length; i += 1) {
      for (let j = i + 1; j < outwardPhases.length; j += 1) {
        const a = outwardPhases[i];
        const b = outwardPhases[j];
        if (a.remoteEntityIndex === b.remoteEntityIndex) {
          continue;
        }
        const conf = fanPairConfidence(entities, a, b);
        if (conf > 0.1) {
          sumConf += conf;
          pairCount += 1;
          maxAligned = Math.max(maxAligned, conf);
          const kind: FamilyKind = conf >= 0.55 ? 'aligned-fan' : 'loose-fan';
          addBendPair({
            routeA: a.routeIndex,
            sideA: a.side,
            routeB: b.routeIndex,
            sideB: b.side,
            confidence: conf,
            kind,
          });
        }
      }
    }

    if (pairCount > 0) {
      const avgConf = sumConf / pairCount;
      const kind: FamilyKind = maxAligned >= 0.55 ? 'aligned-fan' : 'loose-fan';
      const spineBand: AxisSpan =
        sign > 0 ? [anchorPlane, nearestRemotePlane] : [nearestRemotePlane, anchorPlane];
      groups.push({
        id: `${kind}:${key}`,
        kind,
        routeIndexes: outwardPhases.map((p) => p.routeIndex),
        anchorEntityIndex: phases[0].entityIndex,
        anchorFace,
        confidence: avgConf,
        spineAxis: crossAxis,
        spineBand: spineBand[1] > spineBand[0] ? spineBand : undefined,
        spineTravel: maxCross > minCross ? [minCross, maxCross] : undefined,
      });
    }
  }

  // Emit aligned-peers families (parallel routes between aligned rows/columns of distinct boxes).
  const peerBuckets = new Map<string, typeof validRoutes>();
  for (const item of validRoutes) {
    if (item.to.face !== OPPOSITE_DIRECTION[item.from.face]) {
      continue;
    }
    const fromEnt = entities[item.from.entityIndex];
    const toEnt = entities[item.to.entityIndex];
    const normalAxis = faceNormalAxis(item.from.face);
    const sign = outwardSign(item.from.face);
    const pFrom = facePlane(fromEnt, item.from.face);
    const pTo = facePlane(toEnt, item.to.face);
    if ((pTo - pFrom) * sign <= 0) {
      continue;
    }
    // Bucket by approximate source & target planes (quantized to 24px bands) and face direction.
    const qFrom = Math.round(pFrom / 24);
    const qTo = Math.round(pTo / 24);
    const bucketKey = `${item.from.face}:${normalAxis}:${qFrom}:${qTo}`;
    const bucket = peerBuckets.get(bucketKey);
    if (bucket) {
      bucket.push(item);
    } else {
      peerBuckets.set(bucketKey, [item]);
    }
  }

  for (const [bucketKey, members] of peerBuckets) {
    if (members.length < 2) {
      continue;
    }
    const distinctSources = new Set(members.map((m) => m.from.entityIndex));
    const distinctTargets = new Set(members.map((m) => m.to.entityIndex));
    if (distinctSources.size < 2 || distinctTargets.size < 2) {
      continue;
    }
    const normalAxis = faceNormalAxis(members[0].from.face);
    const crossAxis: Axis = normalAxis === 'x' ? 'y' : 'x';
    const sign = outwardSign(members[0].from.face);
    let bandLow = -Infinity;
    let bandHigh = Infinity;
    let minCross = Infinity;
    let maxCross = -Infinity;

    for (const m of members) {
      const fEnt = entities[m.from.entityIndex];
      const tEnt = entities[m.to.entityIndex];
      const pf = facePlane(fEnt, m.from.face);
      const pt = facePlane(tEnt, m.to.face);
      const lo = Math.min(pf, pt);
      const hi = Math.max(pf, pt);
      bandLow = Math.max(bandLow, lo);
      bandHigh = Math.min(bandHigh, hi);
      minCross = Math.min(minCross, faceCenter(fEnt, m.from.face), faceCenter(tEnt, m.to.face));
      maxCross = Math.max(maxCross, faceCenter(fEnt, m.from.face), faceCenter(tEnt, m.to.face));
    }

    const peerRoutes: number[] = [];
    for (let i = 0; i < members.length; i += 1) {
      const a = members[i];
      for (let j = i + 1; j < members.length; j += 1) {
        const b = members[j];
        if (a.from.entityIndex === b.from.entityIndex || a.to.entityIndex === b.to.entityIndex) {
          continue;
        }
        const fA = entities[a.from.entityIndex];
        const fB = entities[b.from.entityIndex];
        const tA = entities[a.to.entityIndex];
        const tB = entities[b.to.entityIndex];
        const dist = Math.max(40, Math.abs(facePlane(tA, a.to.face) - facePlane(fA, a.from.face)));
        const alignFrom = ramp(
          Math.abs(facePlane(fA, a.from.face) - facePlane(fB, b.from.face)) / dist,
          ALIGNMENT_GOOD,
          ALIGNMENT_BAD,
        );
        const alignTo = ramp(
          Math.abs(facePlane(tA, a.to.face) - facePlane(tB, b.to.face)) / dist,
          ALIGNMENT_GOOD,
          ALIGNMENT_BAD,
        );
        const conf = Math.min(alignFrom, alignTo) * PEER_MULTIPLIER;
        if (conf > 0.25) {
          addBendPair({
            routeA: a.routeIndex,
            sideA: 'from',
            routeB: b.routeIndex,
            sideB: 'from',
            confidence: conf,
            kind: 'aligned-peers',
          });
          if (!peerRoutes.includes(a.routeIndex)) {
            peerRoutes.push(a.routeIndex);
          }
          if (!peerRoutes.includes(b.routeIndex)) {
            peerRoutes.push(b.routeIndex);
          }
        }
      }
    }

    if (peerRoutes.length >= 2) {
      groups.push({
        id: `aligned-peers:${bucketKey}`,
        kind: 'aligned-peers',
        routeIndexes: peerRoutes,
        confidence: PEER_MULTIPLIER,
        spineAxis: crossAxis,
        spineBand: bandHigh > bandLow ? [bandLow, bandHigh] : undefined,
        spineTravel: maxCross > minCross ? [minCross, maxCross] : undefined,
      });
    }
  }

  const groupsByRoute: number[][] = requests.map(() => []);
  groups.forEach((group, groupIndex) => {
    for (const routeIndex of group.routeIndexes) {
      groupsByRoute[routeIndex].push(groupIndex);
    }
  });

  return { groups, bendPairs, groupsByRoute };
}
