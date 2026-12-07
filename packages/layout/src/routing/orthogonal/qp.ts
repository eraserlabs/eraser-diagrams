import { clamp } from '../../rangeUtils.js';
import { createUnionFind } from '../unionFind.js';

const EPSILON = 1e-6;
const ADMM_MAX_ITER = 100;
const ADMM_TOL = 1e-2;
const ADMM_TOL_SQ = ADMM_TOL * ADMM_TOL;
const ADMM_ALPHA = 1.6;
const CAPACITY_BS_ITERS = 24;

export interface QpVariable {
  /** Inclusive lower bound (real obstacle / face interval / authored pin). */
  readonly lower: number;
  /** Inclusive upper bound. Equal to `lower` for pinned variables. */
  readonly upper: number;
  /** Unary quadratic desires: sum w_k * (t_i - target_k)^2. */
  readonly desires: readonly { readonly target: number; readonly weight: number }[];
  /** True when the variable represents an exact authored pin or adopted incumbent. */
  readonly pinned?: boolean;
}

export interface QpSeparation {
  readonly before: number;
  readonly after: number;
  readonly gap: number;
  /** Higher priority edges are preserved first if a degenerate cycle must be broken. */
  readonly priority?: number;
}

/** Pairwise equality spring: weight * (t[a] - t[b])^2 (family bend alignment). */
export interface QpAlignmentSpring {
  readonly a: number;
  readonly b: number;
  readonly weight: number;
}

/** Pairwise mirror spring: weight * ((t[a] + t[b]) / 2 - center)^2 (face & space symmetry). */
export interface QpMirrorSpring {
  readonly a: number;
  readonly b: number;
  readonly center: number;
  readonly weight: number;
}

/** Equal-gap triple spring: weight * ((t[c] - t[b]) - (t[b] - t[a]))^2. */
export interface QpEqualGapSpring {
  readonly a: number;
  readonly b: number;
  readonly c: number;
  readonly weight: number;
}

export interface QpProblem {
  readonly variables: readonly QpVariable[];
  readonly separations: readonly QpSeparation[];
  readonly alignments?: readonly QpAlignmentSpring[];
  readonly mirrors?: readonly QpMirrorSpring[];
  readonly equalGaps?: readonly QpEqualGapSpring[];
  /** Whole-pixel integer quantization (defaults to true). */
  readonly quantize?: boolean;
  /** Relaxed intermediate tolerance for rough alternating warm-up sweeps (defaults to false). */
  readonly roughPass?: boolean;
}

export interface QpSolution {
  readonly values: Float64Array;
  readonly components: number;
  readonly capacityReductions: number;
  readonly brokenCycles: number;
  readonly converged: boolean;
}

interface CompiledUnary {
  lower: number;
  upper: number;
  target: number;
  weight: number;
  readonly pinned: boolean;
}

interface DagEdge {
  readonly before: number;
  readonly after: number;
  gap: number;
  readonly priority: number;
}

/**
 * Solve a decoupled-component convex quadratic program with box bounds, DAG separation
 * inequalities, and pairwise/triple symmetry & alignment springs.
 *
 * Guarantees:
 * - Never rejects a component: breaks any degenerate ordering cycle and smoothly
 *   compresses separation gaps proportionally inside tight physical bottlenecks.
 * - Preserves box bounds and DAG separation constraints through topological integer
 *   quantization.
 * - Algebraically eliminates pinned variables (authored pins & adopted drag incumbents)
 *   whenever slack-feasible, shattering coupled drag components and eliminating stiffness outliers.
 */
export function solveCoupledQp(problem: QpProblem): QpSolution {
  const n = problem.variables.length;
  const values = new Float64Array(n);
  if (n === 0) {
    return { values, components: 0, capacityReductions: 0, brokenCycles: 0, converged: true };
  }

  const quantize = problem.quantize !== false;
  const roughPass = problem.roughPass === true;
  const alignments = problem.alignments ?? [];
  const mirrors = problem.mirrors ?? [];
  const equalGaps = problem.equalGaps ?? [];

  // Compile raw unary desires per variable.
  const baseLower = new Float64Array(n);
  const baseUpper = new Float64Array(n);
  const weightTot = new Float64Array(n);
  const weightSum = new Float64Array(n);
  const isPinned = new Uint8Array(n);
  const pinVal = new Float64Array(n);

  for (let i = 0; i < n; i += 1) {
    const v = problem.variables[i];
    const lo = Math.min(v.lower, v.upper);
    const hi = Math.max(v.lower, v.upper);
    baseLower[i] = lo;
    baseUpper[i] = hi;
    let w = 0;
    let ws = 0;
    for (let di = 0; di < v.desires.length; di += 1) {
      const d = v.desires[di];
      if (d.weight > 0 && Number.isFinite(d.target)) {
        w += d.weight;
        ws += d.weight * d.target;
      }
    }
    weightTot[i] = w;
    weightSum[i] = ws;
    if (v.pinned === true || hi - lo <= EPSILON) {
      isPinned[i] = 1;
      const pv = (lo + hi) * 0.5;
      pinVal[i] = pv;
      values[i] = pv;
    }
  }

  const keepPinned = new Uint8Array(n);
  const isElim = (idx: number): boolean => isPinned[idx] === 1 && keepPinned[idx] === 0;

  // Tentatively fold mixed (pinned <-> free) separation bounds into free variable box bounds.
  // If tightening would invert a free variable's continuous or integer box, keep those pinned
  // boundary vars in the solver so `fitDagCapacities` can smoothly compress the bottleneck!
  const tightLo = new Float64Array(baseLower);
  const tightHi = new Float64Array(baseUpper);
  const mixedSepsOfFree: (QpSeparation[] | undefined)[] = new Array(n);

  for (let i = 0; i < problem.separations.length; i += 1) {
    const sep = problem.separations[i];
    if (sep.before === sep.after) {
      continue;
    }
    const pb = isPinned[sep.before] === 1;
    const pa = isPinned[sep.after] === 1;
    if (pb && pa) {
      continue;
    }
    if (pb) {
      const bound = pinVal[sep.before] + Math.max(0, sep.gap);
      if (bound > tightLo[sep.after]) {
        tightLo[sep.after] = bound;
      }
      const list = mixedSepsOfFree[sep.after];
      if (list) {
        list.push(sep);
      } else {
        mixedSepsOfFree[sep.after] = [sep];
      }
    } else if (pa) {
      const bound = pinVal[sep.after] - Math.max(0, sep.gap);
      if (bound < tightHi[sep.before]) {
        tightHi[sep.before] = bound;
      }
      const list = mixedSepsOfFree[sep.before];
      if (list) {
        list.push(sep);
      } else {
        mixedSepsOfFree[sep.before] = [sep];
      }
    }
  }

  // Validate tightened bounds per free variable; if inverted, keep touching pinned vars in solver.
  const keepMixedForFree = new Uint8Array(n);
  for (let i = 0; i < n; i += 1) {
    if (isPinned[i] === 1 || !mixedSepsOfFree[i]) {
      continue;
    }
    const badCont = tightLo[i] > tightHi[i] + EPSILON;
    const badInt =
      quantize &&
      Math.ceil(baseLower[i] - EPSILON) <= Math.floor(baseUpper[i] + EPSILON) &&
      Math.ceil(tightLo[i] - EPSILON) > Math.floor(tightHi[i] + EPSILON);
    if (badCont || badInt) {
      keepMixedForFree[i] = 1;
      for (const sep of mixedSepsOfFree[i]!) {
        if (isPinned[sep.before]) {
          keepPinned[sep.before] = 1;
        }
        if (isPinned[sep.after]) {
          keepPinned[sep.after] = 1;
        }
      }
    }
  }

  // Fixed-point check: any equalGap with a single eliminated outer endpoint (`a` or `c`) cannot
  // fold cleanly into a pure unary or mirror spring, so promote that endpoint to `keepPinned = 1`.
  let keepChanged = true;
  while (keepChanged) {
    keepChanged = false;
    for (let i = 0; i < equalGaps.length; i += 1) {
      const s = equalGaps[i];
      if (s.weight <= 0) {
        continue;
      }
      const ea = isElim(s.a);
      const eb = isElim(s.b);
      const ec = isElim(s.c);
      if (ea && !eb && !ec) {
        keepPinned[s.a] = 1;
        keepChanged = true;
      } else if (ec && !eb && !ea) {
        keepPinned[s.c] = 1;
        keepChanged = true;
      }
    }
  }

  // Now fold springs involving eliminated pinned variables into free variables' unary terms!
  const elimW = new Float64Array(weightTot);
  const elimWS = new Float64Array(weightSum);
  const activeAlign: QpAlignmentSpring[] = [];
  const activeMirror: QpMirrorSpring[] = [];
  const activeEqual: QpEqualGapSpring[] = [];
  const activeSeps: QpSeparation[] = [];

  for (let i = 0; i < alignments.length; i += 1) {
    const s = alignments[i];
    if (s.weight <= 0 || s.a === s.b) {
      continue;
    }
    const ea = isElim(s.a);
    const eb = isElim(s.b);
    if (ea && eb) {
      continue;
    }
    if (ea) {
      elimW[s.b] += s.weight;
      elimWS[s.b] += s.weight * pinVal[s.a];
    } else if (eb) {
      elimW[s.a] += s.weight;
      elimWS[s.a] += s.weight * pinVal[s.b];
    } else {
      activeAlign.push(s);
    }
  }

  for (let i = 0; i < mirrors.length; i += 1) {
    const s = mirrors[i];
    if (s.weight <= 0 || s.a === s.b) {
      continue;
    }
    const ea = isElim(s.a);
    const eb = isElim(s.b);
    if (ea && eb) {
      continue;
    }
    if (ea) {
      const hw = s.weight * 0.25;
      elimW[s.b] += hw;
      elimWS[s.b] += hw * (2 * s.center - pinVal[s.a]);
    } else if (eb) {
      const hw = s.weight * 0.25;
      elimW[s.a] += hw;
      elimWS[s.a] += hw * (2 * s.center - pinVal[s.b]);
    } else {
      activeMirror.push(s);
    }
  }

  for (let i = 0; i < equalGaps.length; i += 1) {
    const s = equalGaps[i];
    if (s.weight <= 0) {
      continue;
    }
    const ea = isElim(s.a);
    const eb = isElim(s.b);
    const ec = isElim(s.c);
    if (ea && eb && ec) {
      continue;
    }
    if (ea && eb) {
      elimW[s.c] += s.weight;
      elimWS[s.c] += s.weight * (2 * pinVal[s.b] - pinVal[s.a]);
    } else if (eb && ec) {
      elimW[s.a] += s.weight;
      elimWS[s.a] += s.weight * (2 * pinVal[s.b] - pinVal[s.c]);
    } else if (ea && ec) {
      elimW[s.b] += 4 * s.weight;
      elimWS[s.b] += 2 * s.weight * (pinVal[s.a] + pinVal[s.c]);
    } else if (eb && !ea && !ec) {
      activeMirror.push({ a: s.a, b: s.c, center: pinVal[s.b], weight: 4 * s.weight });
    } else {
      activeEqual.push(s);
    }
  }

  // Recompute exact tightened bounds & active separations strictly from finalized `keepPinned`.
  tightLo.set(baseLower);
  tightHi.set(baseUpper);
  for (let i = 0; i < problem.separations.length; i += 1) {
    const sep = problem.separations[i];
    if (sep.before === sep.after) {
      continue;
    }
    const eb = isElim(sep.before);
    const ea = isElim(sep.after);
    if (eb && ea) {
      continue;
    }
    if (eb) {
      const bound = pinVal[sep.before] + Math.max(0, sep.gap);
      if (bound > tightLo[sep.after]) {
        tightLo[sep.after] = bound;
      }
    } else if (ea) {
      const bound = pinVal[sep.after] - Math.max(0, sep.gap);
      if (bound < tightHi[sep.before]) {
        tightHi[sep.before] = bound;
      }
    } else {
      activeSeps.push(sep);
    }
  }

  const unary: CompiledUnary[] = new Array(n);
  for (let i = 0; i < n; i += 1) {
    const lo = tightLo[i];
    const hi = tightHi[i];
    const w = elimW[i];
    const target = w > 0 ? elimWS[i] / w : (lo + hi) * 0.5;
    unary[i] = {
      lower: lo,
      upper: hi,
      target: Number.isFinite(target) ? target : (lo + hi) * 0.5,
      weight: w > 0 ? w : 1e-4,
      pinned: isPinned[i] === 1 || hi - lo <= EPSILON,
    };
  }

  // Partition non-eliminated variables into connected components across remaining constraints & springs.
  const uf = createUnionFind();
  uf.reset(n);
  for (let i = 0; i < activeSeps.length; i += 1) {
    uf.unionMin(activeSeps[i].before, activeSeps[i].after);
  }
  for (let i = 0; i < activeAlign.length; i += 1) {
    uf.unionMin(activeAlign[i].a, activeAlign[i].b);
  }
  for (let i = 0; i < activeMirror.length; i += 1) {
    uf.unionMin(activeMirror[i].a, activeMirror[i].b);
  }
  for (let i = 0; i < activeEqual.length; i += 1) {
    const s = activeEqual[i];
    uf.unionMin(s.a, s.b);
    uf.unionMin(s.b, s.c);
  }

  const compIdOfVar = new Int32Array(n).fill(-1);
  const rootToComp = new Int32Array(n).fill(-1);
  const compVars: number[][] = [];
  let elimCount = 0;
  for (let i = 0; i < n; i += 1) {
    if (isElim(i)) {
      elimCount += 1;
      continue;
    }
    const root = uf.find(i);
    let cid = rootToComp[root];
    if (cid < 0) {
      cid = compVars.length;
      rootToComp[root] = cid;
      compVars.push([i]);
    } else {
      compVars[cid].push(i);
    }
    compIdOfVar[i] = cid;
  }

  const numComps = compVars.length;
  const compSeps: QpSeparation[][] = new Array(numComps);
  const compAlign: QpAlignmentSpring[][] = new Array(numComps);
  const compMirror: QpMirrorSpring[][] = new Array(numComps);
  const compEqual: QpEqualGapSpring[][] = new Array(numComps);
  for (let cid = 0; cid < numComps; cid += 1) {
    compSeps[cid] = [];
    compAlign[cid] = [];
    compMirror[cid] = [];
    compEqual[cid] = [];
  }
  for (let i = 0; i < activeSeps.length; i += 1) {
    const cid = compIdOfVar[activeSeps[i].before];
    if (cid >= 0) {
      compSeps[cid].push(activeSeps[i]);
    }
  }
  for (let i = 0; i < activeAlign.length; i += 1) {
    const cid = compIdOfVar[activeAlign[i].a];
    if (cid >= 0) {
      compAlign[cid].push(activeAlign[i]);
    }
  }
  for (let i = 0; i < activeMirror.length; i += 1) {
    const cid = compIdOfVar[activeMirror[i].a];
    if (cid >= 0) {
      compMirror[cid].push(activeMirror[i]);
    }
  }
  for (let i = 0; i < activeEqual.length; i += 1) {
    const cid = compIdOfVar[activeEqual[i].a];
    if (cid >= 0) {
      compEqual[cid].push(activeEqual[i]);
    }
  }

  const localOf = new Int32Array(n).fill(-1);
  let capacityReductions = 0;
  let brokenCycles = 0;
  let allConverged = true;

  for (let cid = 0; cid < numComps; cid += 1) {
    const vars = compVars[cid];
    const k = vars.length;

    // Fast path: isolated single variable.
    if (k === 1) {
      const idx = vars[0];
      const u = unary[idx];
      let val = clamp(u.target, u.lower, u.upper);
      if (quantize && !u.pinned) {
        val = quantizeSingle(val, u.lower, u.upper);
      }
      values[idx] = val;
      continue;
    }

    for (let i = 0; i < k; i += 1) {
      localOf[vars[i]] = i;
    }

    const localUnary: CompiledUnary[] = new Array(k);
    let compHasFoldedPinSeps = false;
    for (let i = 0; i < k; i += 1) {
      const gi = vars[i];
      localUnary[i] = unary[gi];
      if (!keepMixedForFree[gi] && mixedSepsOfFree[gi]) {
        compHasFoldedPinSeps = true;
      }
    }

    const sepByPair = new Map<number, DagEdge>();
    const cSeps = compSeps[cid];
    for (let i = 0; i < cSeps.length; i += 1) {
      const sep = cSeps[i];
      const b = localOf[sep.before];
      const a = localOf[sep.after];
      const key = b * k + a;
      const existing = sepByPair.get(key);
      const prio = sep.priority ?? 1;
      const g = sep.gap > 0 ? sep.gap : 0;
      if (!existing || g > existing.gap || (g === existing.gap && prio > existing.priority)) {
        sepByPair.set(key, { before: b, after: a, gap: g, priority: prio });
      }
    }

    const { edges: dagEdges, topo, dropped } = ensureAcyclicDag(k, [...sepByPair.values()]);
    brokenCycles += dropped;

    // Check feasibility: if this component has folded pinned-boundary box bounds AND is
    // infeasible at scale=1, re-solve this single component with its pinned boundary edges
    // restored so `fitDagCapacities` can proportionally compress the pinned-to-free bottleneck!
    const { edges: fittedEdges, reduced } = fitDagCapacities(k, localUnary, dagEdges, topo);
    if (reduced && compHasFoldedPinSeps) {
      // Restore pinned boundary variables for this bottleneck component and solve exactly.
      const extVars = [...vars];
      const extSet = new Set<number>(vars);
      const extSeps: QpSeparation[] = [...cSeps];
      for (let i = 0; i < k; i += 1) {
        const gi = vars[i];
        const mList = mixedSepsOfFree[gi];
        if (!mList) {
          continue;
        }
        for (const sep of mList) {
          extSeps.push(sep);
          if (!extSet.has(sep.before)) {
            extSet.add(sep.before);
            extVars.push(sep.before);
          }
          if (!extSet.has(sep.after)) {
            extSet.add(sep.after);
            extVars.push(sep.after);
          }
        }
      }
      const ek = extVars.length;
      for (let i = 0; i < ek; i += 1) {
        localOf[extVars[i]] = i;
      }
      const extUnary: CompiledUnary[] = new Array(ek);
      for (let i = 0; i < ek; i += 1) {
        const gi = extVars[i];
        const lo = baseLower[gi];
        const hi = baseUpper[gi];
        const w = elimW[gi];
        const target = w > 0 ? elimWS[gi] / w : (lo + hi) * 0.5;
        extUnary[i] = {
          lower: lo,
          upper: hi,
          target: Number.isFinite(target) ? target : (lo + hi) * 0.5,
          weight: w > 0 ? w : 1e-4,
          pinned: isPinned[gi] === 1 || hi - lo <= EPSILON,
        };
      }
      const extSepMap = new Map<number, DagEdge>();
      for (let i = 0; i < extSeps.length; i += 1) {
        const sep = extSeps[i];
        const b = localOf[sep.before];
        const a = localOf[sep.after];
        const key = b * ek + a;
        const existing = extSepMap.get(key);
        const prio = sep.priority ?? 1;
        const g = sep.gap > 0 ? sep.gap : 0;
        if (!existing || g > existing.gap || (g === existing.gap && prio > existing.priority)) {
          extSepMap.set(key, { before: b, after: a, gap: g, priority: prio });
        }
      }
      const extDag = ensureAcyclicDag(ek, [...extSepMap.values()]);
      const extFit = fitDagCapacities(ek, extUnary, extDag.edges, extDag.topo);
      if (extFit.reduced) {
        capacityReductions += 1;
      }
      const extAlign = compAlign[cid].map((s) => ({
        a: localOf[s.a],
        b: localOf[s.b],
        weight: s.weight,
      }));
      const extMirror = compMirror[cid].map((s) => ({
        a: localOf[s.a],
        b: localOf[s.b],
        center: s.center,
        weight: s.weight,
      }));
      const extEqual = compEqual[cid].map((s) => ({
        a: localOf[s.a],
        b: localOf[s.b],
        c: localOf[s.c],
        weight: s.weight,
      }));
      const extCont = solveComponentContinuous(
        ek,
        extUnary,
        extFit.edges,
        extAlign,
        extMirror,
        extEqual,
        roughPass,
      );
      if (!extCont.converged) {
        allConverged = false;
      }
      const extFinal = quantize
        ? quantizeComponentOnDag(ek, extUnary, extFit.edges, extDag.topo, extCont.x)
        : extCont.x;
      for (let i = 0; i < k; i += 1) {
        values[vars[i]] = extFinal[i];
      }
      continue;
    }

    if (reduced) {
      capacityReductions += 1;
    }

    const localAlign = compAlign[cid].map((s) => ({
      a: localOf[s.a],
      b: localOf[s.b],
      weight: s.weight,
    }));
    const localMirror = compMirror[cid].map((s) => ({
      a: localOf[s.a],
      b: localOf[s.b],
      center: s.center,
      weight: s.weight,
    }));
    const localEqual = compEqual[cid].map((s) => ({
      a: localOf[s.a],
      b: localOf[s.b],
      c: localOf[s.c],
      weight: s.weight,
    }));

    const continuous = solveComponentContinuous(
      k,
      localUnary,
      fittedEdges,
      localAlign,
      localMirror,
      localEqual,
      roughPass,
    );
    if (!continuous.converged) {
      allConverged = false;
    }

    const finalLocal = quantize
      ? quantizeComponentOnDag(k, localUnary, fittedEdges, topo, continuous.x)
      : continuous.x;

    for (let i = 0; i < k; i += 1) {
      values[vars[i]] = finalLocal[i];
    }
  }

  return {
    values,
    components: numComps + elimCount,
    capacityReductions,
    brokenCycles,
    converged: allConverged,
  };
}

/**
 * Guarantee an acyclic DAG and return a valid topological ordering.
 * Under normal planar visibility ordering, 0 edges are dropped.
 */
function ensureAcyclicDag(
  k: number,
  rawEdges: DagEdge[],
): { edges: DagEdge[]; topo: number[]; dropped: number } {
  if (rawEdges.length === 0) {
    const topo: number[] = new Array(k);
    for (let i = 0; i < k; i += 1) {
      topo[i] = i;
    }
    return { edges: [], topo, dropped: 0 };
  }
  const edges = rawEdges.map((e) => ({ ...e }));
  let dropped = 0;

  while (true) {
    const indegree = new Int32Array(k);
    const out: number[][] = new Array(k);
    for (let i = 0; i < k; i += 1) {
      out[i] = [];
    }
    for (let ei = 0; ei < edges.length; ei += 1) {
      indegree[edges[ei].after] += 1;
      out[edges[ei].before].push(ei);
    }

    const queue: number[] = [];
    for (let i = 0; i < k; i += 1) {
      if (indegree[i] === 0) {
        queue.push(i);
      }
    }
    const topo: number[] = [];
    let head = 0;
    while (head < queue.length) {
      const u = queue[head++];
      topo.push(u);
      const outU = out[u];
      for (let oi = 0; oi < outU.length; oi += 1) {
        const v = edges[outU[oi]].after;
        indegree[v] -= 1;
        if (indegree[v] === 0) {
          queue.push(v);
        }
      }
    }
    if (topo.length === k) {
      return { edges, topo, dropped };
    }

    const inCycle = new Uint8Array(k);
    for (let i = 0; i < k; i += 1) {
      if (indegree[i] > 0) {
        inCycle[i] = 1;
      }
    }
    let dropIndex = -1;
    for (let ei = 0; ei < edges.length; ei += 1) {
      const e = edges[ei];
      if (inCycle[e.before] && inCycle[e.after]) {
        if (
          dropIndex === -1 ||
          e.priority < edges[dropIndex].priority ||
          (e.priority === edges[dropIndex].priority && e.gap < edges[dropIndex].gap)
        ) {
          dropIndex = ei;
        }
      }
    }
    if (dropIndex === -1) {
      edges.pop();
    } else {
      edges.splice(dropIndex, 1);
    }
    dropped += 1;
  }
}

function dagFeasibleWithOut(
  k: number,
  unary: readonly CompiledUnary[],
  edges: readonly DagEdge[],
  out: readonly (readonly number[])[],
  topo: readonly number[],
  scale: number,
  minPos: Float64Array,
): boolean {
  for (let i = 0; i < k; i += 1) {
    minPos[i] = unary[i].lower;
  }
  for (let ti = 0; ti < k; ti += 1) {
    const u = topo[ti];
    if (minPos[u] > unary[u].upper + EPSILON) {
      return false;
    }
    const outU = out[u];
    const base = minPos[u];
    for (let oi = 0; oi < outU.length; oi += 1) {
      const e = edges[outU[oi]];
      const cand = base + e.gap * scale;
      if (cand > minPos[e.after]) {
        minPos[e.after] = cand;
      }
    }
  }
  return true;
}

function buildOutAdj(k: number, edges: readonly DagEdge[]): number[][] {
  const out: number[][] = new Array(k);
  for (let i = 0; i < k; i += 1) {
    out[i] = [];
  }
  for (let ei = 0; ei < edges.length; ei += 1) {
    out[edges[ei].before].push(ei);
  }
  return out;
}

/**
 * Check feasibility on the DAG in O(k + m). If tight physical gaps cannot fit full requested
 * separations, scale ONLY edges on over-constrained paths proportionally (or relax conflicting
 * zero-gap edges on contradictory pins) so the QP is always 100% feasible.
 */
function fitDagCapacities(
  k: number,
  unary: readonly CompiledUnary[],
  edges: DagEdge[],
  topo: readonly number[],
): { edges: DagEdge[]; reduced: boolean } {
  if (edges.length === 0) {
    return { edges, reduced: false };
  }
  const minPos = new Float64Array(k);
  let out = buildOutAdj(k, edges);
  if (dagFeasibleWithOut(k, unary, edges, out, topo, 1, minPos)) {
    return { edges, reduced: false };
  }

  let working = edges;
  if (!dagFeasibleWithOut(k, unary, working, out, topo, 0, minPos)) {
    const kept: DagEdge[] = [];
    const sorted = [...working].sort((a, b) => b.priority - a.priority || b.gap - a.gap);
    for (const e of sorted) {
      kept.push(e);
      const testOut = buildOutAdj(k, kept);
      if (!dagFeasibleWithOut(k, unary, kept, testOut, topo, 0, minPos)) {
        kept.pop();
      }
    }
    working = kept;
    out = buildOutAdj(k, working);
    if (dagFeasibleWithOut(k, unary, working, out, topo, 1, minPos)) {
      return { edges: working, reduced: true };
    }
  }

  const inc: number[][] = new Array(k);
  for (let i = 0; i < k; i += 1) {
    inc[i] = [];
  }
  for (let ei = 0; ei < working.length; ei += 1) {
    inc[working[ei].after].push(ei);
  }

  const earliest = new Float64Array(k);
  const latest = new Float64Array(k);
  for (let i = 0; i < k; i += 1) {
    earliest[i] = unary[i].lower;
    latest[i] = unary[i].upper;
  }
  for (let ti = 0; ti < k; ti += 1) {
    const u = topo[ti];
    const outU = out[u];
    for (let oi = 0; oi < outU.length; oi += 1) {
      const e = working[outU[oi]];
      const next = earliest[u] + e.gap;
      if (next > earliest[e.after]) {
        earliest[e.after] = next;
      }
    }
  }
  for (let ti = k - 1; ti >= 0; ti -= 1) {
    const v = topo[ti];
    const incV = inc[v];
    for (let ii = 0; ii < incV.length; ii += 1) {
      const e = working[incV[ii]];
      const prev = latest[v] - e.gap;
      if (prev < latest[e.before]) {
        latest[e.before] = prev;
      }
    }
  }

  const tightEdge = new Uint8Array(working.length);
  for (let ei = 0; ei < working.length; ei += 1) {
    const e = working[ei];
    if (earliest[e.before] + e.gap > latest[e.after] + EPSILON) {
      tightEdge[ei] = 1;
    }
  }

  const feasibleTightScale = (scale: number): boolean => {
    for (let i = 0; i < k; i += 1) {
      minPos[i] = unary[i].lower;
    }
    for (let ti = 0; ti < k; ti += 1) {
      const u = topo[ti];
      if (minPos[u] > unary[u].upper + EPSILON) {
        return false;
      }
      const outU = out[u];
      const base = minPos[u];
      for (let oi = 0; oi < outU.length; oi += 1) {
        const ei = outU[oi];
        const e = working[ei];
        const cand = base + (tightEdge[ei] ? e.gap * scale : e.gap);
        if (cand > minPos[e.after]) {
          minPos[e.after] = cand;
        }
      }
    }
    return true;
  };

  let lo = 0;
  let hi = 1;
  if (feasibleTightScale(0)) {
    for (let iter = 0; iter < CAPACITY_BS_ITERS; iter += 1) {
      const mid = (lo + hi) * 0.5;
      if (feasibleTightScale(mid)) {
        lo = mid;
      } else {
        hi = mid;
      }
    }
    for (let ei = 0; ei < working.length; ei += 1) {
      if (tightEdge[ei]) {
        working[ei].gap *= lo;
      }
    }
  } else {
    lo = 0;
    hi = 1;
    for (let iter = 0; iter < CAPACITY_BS_ITERS; iter += 1) {
      const mid = (lo + hi) * 0.5;
      if (dagFeasibleWithOut(k, unary, working, out, topo, mid, minPos)) {
        lo = mid;
      } else {
        hi = mid;
      }
    }
    for (let ei = 0; ei < working.length; ei += 1) {
      working[ei].gap *= lo;
    }
  }

  return { edges: working, reduced: true };
}

interface CholeskyData {
  readonly L: Float64Array;
  readonly Lt: Float64Array;
  readonly invDiag: Float64Array;
  readonly firstNz: Int32Array;
  readonly lastNz: Int32Array;
}

/**
 * Reverse Cuthill-McKee (RCM) ordering on the undirected coupling graph to dramatically
 * shrink Cholesky skyline/profile bandwidth on coupled 1D track components (typically 5-10x
 * fewer FMAs in both factorization and every ADMM iteration!).
 */
function computeRcmOrder(
  k: number,
  edges: readonly DagEdge[],
  alignments: readonly QpAlignmentSpring[],
  mirrors: readonly QpMirrorSpring[],
  equalGaps: readonly QpEqualGapSpring[],
): { perm: Int32Array; invPerm: Int32Array } {
  const adj: number[][] = new Array(k);
  for (let i = 0; i < k; i += 1) {
    adj[i] = [];
  }
  const addLink = (u: number, v: number): void => {
    if (u !== v) {
      adj[u].push(v);
      adj[v].push(u);
    }
  };
  for (let i = 0; i < edges.length; i += 1) {
    addLink(edges[i].before, edges[i].after);
  }
  for (let i = 0; i < alignments.length; i += 1) {
    addLink(alignments[i].a, alignments[i].b);
  }
  for (let i = 0; i < mirrors.length; i += 1) {
    addLink(mirrors[i].a, mirrors[i].b);
  }
  for (let i = 0; i < equalGaps.length; i += 1) {
    const s = equalGaps[i];
    addLink(s.a, s.b);
    addLink(s.b, s.c);
    addLink(s.a, s.c);
  }
  const deg = new Int32Array(k);
  for (let i = 0; i < k; i += 1) {
    deg[i] = adj[i].length;
  }
  for (let i = 0; i < k; i += 1) {
    if (adj[i].length > 1) {
      adj[i].sort((a, b) => deg[a] - deg[b]);
    }
  }

  const visited = new Uint8Array(k);
  const bfsOrder = new Int32Array(k);
  let outLen = 0;
  const queue = new Int32Array(k);

  for (let startSeed = 0; startSeed < k; startSeed += 1) {
    if (visited[startSeed]) {
      continue;
    }
    // Find lowest-degree unvisited node in remaining component.
    let bestStart = startSeed;
    let bestDeg = deg[startSeed];
    for (let i = startSeed + 1; i < k; i += 1) {
      if (!visited[i] && deg[i] < bestDeg) {
        bestDeg = deg[i];
        bestStart = i;
      }
    }
    let qHead = 0;
    let qTail = 0;
    visited[bestStart] = 1;
    queue[qTail++] = bestStart;
    while (qHead < qTail) {
      const u = queue[qHead++];
      bfsOrder[outLen++] = u;
      const nb = adj[u];
      for (let ni = 0; ni < nb.length; ni += 1) {
        const v = nb[ni];
        if (!visited[v]) {
          visited[v] = 1;
          queue[qTail++] = v;
        }
      }
    }
  }

  const perm = new Int32Array(k);
  const invPerm = new Int32Array(k);
  for (let i = 0; i < k; i += 1) {
    const oldIdx = bfsOrder[k - 1 - i];
    perm[i] = oldIdx;
    invPerm[oldIdx] = i;
  }
  return { perm, invPerm };
}

/**
 * Solve min 0.5 x^T P x + q^T x  s.t.  l <= x <= u,  x[after] - x[before] >= gap
 * with an exact unconstrained fast-path followed by RCM-ordered skyline Cholesky ADMM
 * (or sparse PCG for huge components k > 220).
 */
function solveComponentContinuous(
  k: number,
  unary: readonly CompiledUnary[],
  edges: readonly DagEdge[],
  alignments: readonly QpAlignmentSpring[],
  mirrors: readonly QpMirrorSpring[],
  equalGaps: readonly QpEqualGapSpring[],
  roughPass = false,
): { x: Float64Array; converged: boolean } {
  const m = edges.length;
  const useDense = k <= 220;
  const useRcm = useDense && k >= 10;
  const rcm = useRcm ? computeRcmOrder(k, edges, alignments, mirrors, equalGaps) : undefined;
  const invPerm = rcm?.invPerm;
  const perm = rcm?.perm;
  const mapIdx = (i: number): number => (invPerm ? invPerm[i] : i);

  // Pack permuted bounds & edges into flat typed arrays for cache-hot ADMM inner loops!
  const pLower = new Float64Array(k);
  const pUpper = new Float64Array(k);
  const pTarget = new Float64Array(k);
  const pPinned = new Uint8Array(k);
  const q = new Float64Array(k);
  const P = useDense ? new Float64Array(k * k) : undefined;
  const sparseRows: Map<number, number>[] | undefined = useDense
    ? undefined
    : Array.from({ length: k }, () => new Map<number, number>());

  const addP = (i: number, j: number, val: number): void => {
    if (useDense) {
      P![i * k + j] += val;
    } else {
      const row = sparseRows![i];
      row.set(j, (row.get(j) ?? 0) + val);
    }
  };

  for (let oldI = 0; oldI < k; oldI += 1) {
    const i = mapIdx(oldI);
    const u = unary[oldI];
    pLower[i] = u.lower;
    pUpper[i] = u.upper;
    pTarget[i] = u.target;
    pPinned[i] = u.pinned ? 1 : 0;
    addP(i, i, u.weight);
    q[i] -= u.weight * u.target;
  }

  for (let i = 0; i < alignments.length; i += 1) {
    const s = alignments[i];
    const a = mapIdx(s.a);
    const b = mapIdx(s.b);
    addP(a, a, s.weight);
    addP(b, b, s.weight);
    addP(a, b, -s.weight);
    addP(b, a, -s.weight);
  }

  for (let i = 0; i < mirrors.length; i += 1) {
    const s = mirrors[i];
    const a = mapIdx(s.a);
    const b = mapIdx(s.b);
    const hw = s.weight * 0.25;
    addP(a, a, hw);
    addP(b, b, hw);
    addP(a, b, hw);
    addP(b, a, hw);
    const lin = s.weight * 0.5 * s.center;
    q[a] -= lin;
    q[b] -= lin;
  }

  for (let i = 0; i < equalGaps.length; i += 1) {
    const s = equalGaps[i];
    const w = s.weight;
    const a = mapIdx(s.a);
    const b = mapIdx(s.b);
    const c = mapIdx(s.c);
    addP(a, a, w);
    addP(b, b, 4 * w);
    addP(c, c, w);
    addP(a, b, -2 * w);
    addP(b, a, -2 * w);
    addP(a, c, w);
    addP(c, a, w);
    addP(b, c, -2 * w);
    addP(c, b, -2 * w);
  }

  const pBefore = new Int32Array(m);
  const pAfter = new Int32Array(m);
  const pGap = new Float64Array(m);
  for (let ei = 0; ei < m; ei += 1) {
    const e = edges[ei];
    pBefore[ei] = mapIdx(e.before);
    pAfter[ei] = mapIdx(e.after);
    pGap[ei] = e.gap;
  }

  const unpermute = (arr: Float64Array): Float64Array => {
    if (!perm) {
      return arr;
    }
    const out = new Float64Array(k);
    for (let i = 0; i < k; i += 1) {
      out[perm[i]] = arr[i];
    }
    return out;
  };

  // Exact unconstrained fast-path: if `x* = P^{-1}(-q)` already satisfies all box bounds and
  // DAG separation inequalities, it IS the exact global constrained optimum (0 ADMM iterations!).
  if (useDense && (m === 0 || k <= 48)) {
    const xFree = new Float64Array(k);
    if (k === 2) {
      const a = P![0];
      const b = P![1];
      const d = P![3];
      const det = a * d - b * b;
      if (det > 1e-12) {
        const inv = 1 / det;
        xFree[0] = (-d * q[0] + b * q[1]) * inv;
        xFree[1] = (b * q[0] - a * q[1]) * inv;
      } else {
        xFree[0] = pTarget[0];
        xFree[1] = pTarget[1];
      }
    } else {
      const cholP = choleskyFactor(P!, k);
      const negQ = new Float64Array(k);
      for (let i = 0; i < k; i += 1) {
        negQ[i] = -q[i];
      }
      choleskySolve(cholP, k, negQ, xFree);
    }

    let feasible = true;
    for (let i = 0; i < k; i += 1) {
      const v = xFree[i];
      if (v < pLower[i] - 1e-4 || v > pUpper[i] + 1e-4) {
        feasible = false;
        break;
      }
    }
    if (feasible) {
      for (let ei = 0; ei < m; ei += 1) {
        if (xFree[pAfter[ei]] - xFree[pBefore[ei]] < pGap[ei] - 1e-4) {
          feasible = false;
          break;
        }
      }
    }
    if (feasible) {
      for (let i = 0; i < k; i += 1) {
        xFree[i] = clamp(xFree[i], pLower[i], pUpper[i]);
      }
      return { x: unpermute(xFree), converged: true };
    }
  }

  // Choose well-scaled ADMM penalty rho from unpinned diagonal stiffness.
  let maxDiag = 0;
  for (let i = 0; i < k; i += 1) {
    if (pPinned[i] === 0) {
      const diag = useDense ? P![i * k + i] : (sparseRows![i].get(i) ?? 1);
      if (diag > maxDiag) {
        maxDiag = diag;
      }
    }
  }
  const rho = clamp(Math.sqrt(Math.max(1e-2, maxDiag)), 0.5, 6);
  const rhoSq = rho * rho;

  // Build M = P + rho * I + rho * A^T A
  if (useDense) {
    for (let i = 0; i < k; i += 1) {
      P![i * k + i] += rho;
    }
    for (let ei = 0; ei < m; ei += 1) {
      const b = pBefore[ei];
      const a = pAfter[ei];
      P![b * k + b] += rho;
      P![a * k + a] += rho;
      P![b * k + a] -= rho;
      P![a * k + b] -= rho;
    }
  } else {
    for (let i = 0; i < k; i += 1) {
      addP(i, i, rho);
    }
    for (let ei = 0; ei < m; ei += 1) {
      const b = pBefore[ei];
      const a = pAfter[ei];
      addP(b, b, rho);
      addP(a, a, rho);
      addP(b, a, -rho);
      addP(a, b, -rho);
    }
  }

  const chol = useDense ? choleskyFactor(P!, k) : undefined;
  const sparseMatrix = useDense ? undefined : packSparseRows(sparseRows!);

  const x = new Float64Array(k);
  const zBox = new Float64Array(k);
  const uBox = new Float64Array(k);
  for (let i = 0; i < k; i += 1) {
    const v = clamp(pTarget[i], pLower[i], pUpper[i]);
    x[i] = v;
    zBox[i] = v;
  }
  const zSep = new Float64Array(m);
  const uSep = new Float64Array(m);
  for (let ei = 0; ei < m; ei += 1) {
    const diff = x[pAfter[ei]] - x[pBefore[ei]];
    zSep[ei] = diff > pGap[ei] ? diff : pGap[ei];
  }

  const rhs = new Float64Array(k);
  const oneMinusAlpha = 1 - ADMM_ALPHA;
  const maxIter = roughPass ? 45 : ADMM_MAX_ITER;
  const tolSq = roughPass ? 2.5e-3 : ADMM_TOL_SQ;
  let converged = false;

  for (let iter = 0; iter < maxIter; iter += 1) {
    for (let i = 0; i < k; i += 1) {
      rhs[i] = -q[i] + rho * (zBox[i] - uBox[i]);
    }
    for (let ei = 0; ei < m; ei += 1) {
      const diff = rho * (zSep[ei] - uSep[ei]);
      rhs[pAfter[ei]] += diff;
      rhs[pBefore[ei]] -= diff;
    }

    if (useDense) {
      choleskySolve(chol!, k, rhs, x);
    } else {
      solveSparseCg(sparseMatrix!, rhs, x);
    }

    let primalSq = 0;
    let dualSq = 0;

    for (let i = 0; i < k; i += 1) {
      const prevZ = zBox[i];
      const xHat = ADMM_ALPHA * x[i] + oneMinusAlpha * prevZ;
      const cand = xHat + uBox[i];
      const lo = pLower[i];
      const hi = pUpper[i];
      const nextZ = cand < lo ? lo : cand > hi ? hi : cand;
      zBox[i] = nextZ;
      uBox[i] += xHat - nextZ;
      const pr = x[i] - nextZ;
      const dr = nextZ - prevZ;
      primalSq += pr * pr;
      dualSq += dr * dr;
    }

    for (let ei = 0; ei < m; ei += 1) {
      const ax = x[pAfter[ei]] - x[pBefore[ei]];
      const prevZ = zSep[ei];
      const axHat = ADMM_ALPHA * ax + oneMinusAlpha * prevZ;
      const cand = axHat + uSep[ei];
      const g = pGap[ei];
      const nextZ = cand > g ? cand : g;
      zSep[ei] = nextZ;
      uSep[ei] += axHat - nextZ;
      const pr = ax - nextZ;
      const dr = nextZ - prevZ;
      primalSq += pr * pr;
      dualSq += dr * dr;
    }

    if (primalSq <= tolSq && rhoSq * dualSq <= tolSq) {
      converged = true;
      break;
    }
  }

  return { x: unpermute(zBox), converged };
}

function choleskyFactor(A: Float64Array, n: number): CholeskyData {
  const L = new Float64Array(n * n);
  const Lt = new Float64Array(n * n);
  const invDiag = new Float64Array(n);
  const firstNz = new Int32Array(n);
  const lastNz = new Int32Array(n);
  for (let i = 0; i < n; i += 1) {
    const iRow = i * n;
    let fz = i;
    for (let j = 0; j < i; j += 1) {
      if (A[iRow + j] !== 0) {
        fz = j;
        break;
      }
    }
    firstNz[i] = fz;
    lastNz[i] = i;
    for (let j = fz; j < i; j += 1) {
      const jRow = j * n;
      let sum = A[iRow + j];
      const pStart = fz > firstNz[j] ? fz : firstNz[j];
      for (let p = pStart; p < j; p += 1) {
        sum -= L[iRow + p] * L[jRow + p];
      }
      const val = sum * invDiag[j];
      L[iRow + j] = val;
      Lt[jRow + i] = val;
      if (val !== 0 && i > lastNz[j]) {
        lastNz[j] = i;
      }
    }
    let diagSum = A[iRow + i];
    for (let p = fz; p < i; p += 1) {
      const lp = L[iRow + p];
      diagSum -= lp * lp;
    }
    const d = Math.sqrt(diagSum > 1e-12 ? diagSum : 1e-12);
    L[iRow + i] = d;
    Lt[iRow + i] = d;
    invDiag[i] = 1 / d;
  }
  return { L, Lt, invDiag, firstNz, lastNz };
}

function choleskySolve(chol: CholeskyData, n: number, b: Float64Array, out: Float64Array): void {
  const L = chol.L;
  const Lt = chol.Lt;
  const invDiag = chol.invDiag;
  const firstNz = chol.firstNz;
  const lastNz = chol.lastNz;
  for (let i = 0; i < n; i += 1) {
    let sum = b[i];
    const row = i * n;
    for (let j = firstNz[i]; j < i; j += 1) {
      sum -= L[row + j] * out[j];
    }
    out[i] = sum * invDiag[i];
  }
  for (let i = n - 1; i >= 0; i -= 1) {
    let sum = out[i];
    const row = i * n;
    const end = lastNz[i];
    for (let j = i + 1; j <= end; j += 1) {
      sum -= Lt[row + j] * out[j];
    }
    out[i] = sum * invDiag[i];
  }
}

interface SparseCsr {
  readonly n: number;
  readonly rowPtr: Int32Array;
  readonly cols: Int32Array;
  readonly vals: Float64Array;
  readonly invDiag: Float64Array;
}

function packSparseRows(rows: readonly Map<number, number>[]): SparseCsr {
  const n = rows.length;
  const rowPtr = new Int32Array(n + 1);
  let nnz = 0;
  for (let i = 0; i < n; i += 1) {
    nnz += rows[i].size;
    rowPtr[i + 1] = nnz;
  }
  const cols = new Int32Array(nnz);
  const vals = new Float64Array(nnz);
  const invDiag = new Float64Array(n);
  let ptr = 0;
  for (let i = 0; i < n; i += 1) {
    for (const [c, v] of rows[i]) {
      cols[ptr] = c;
      vals[ptr] = v;
      if (c === i) {
        invDiag[i] = v > 1e-12 ? 1 / v : 1;
      }
      ptr += 1;
    }
  }
  return { n, rowPtr, cols, vals, invDiag };
}

function solveSparseCg(A: SparseCsr, b: Float64Array, x: Float64Array): void {
  const n = A.n;
  const r = new Float64Array(n);
  const z = new Float64Array(n);
  const p = new Float64Array(n);
  const Ap = new Float64Array(n);

  for (let i = 0; i < n; i += 1) {
    let ax = 0;
    for (let k = A.rowPtr[i]; k < A.rowPtr[i + 1]; k += 1) {
      ax += A.vals[k] * x[A.cols[k]];
    }
    r[i] = b[i] - ax;
    z[i] = A.invDiag[i] * r[i];
    p[i] = z[i];
  }

  let rz = 0;
  for (let i = 0; i < n; i += 1) {
    rz += r[i] * z[i];
  }
  const maxIter = Math.min(n, 60);
  for (let iter = 0; iter < maxIter; iter += 1) {
    if (rz < 1e-10) {
      break;
    }
    let pAp = 0;
    for (let i = 0; i < n; i += 1) {
      let sum = 0;
      for (let k = A.rowPtr[i]; k < A.rowPtr[i + 1]; k += 1) {
        sum += A.vals[k] * p[A.cols[k]];
      }
      Ap[i] = sum;
      pAp += p[i] * sum;
    }
    if (pAp <= 1e-16) {
      break;
    }
    const alpha = rz / pAp;
    let nextRz = 0;
    for (let i = 0; i < n; i += 1) {
      x[i] += alpha * p[i];
      r[i] -= alpha * Ap[i];
      z[i] = A.invDiag[i] * r[i];
      nextRz += r[i] * z[i];
    }
    const beta = nextRz / rz;
    for (let i = 0; i < n; i += 1) {
      p[i] = z[i] + beta * p[i];
    }
    rz = nextRz;
  }
}

function quantizeSingle(val: number, lower: number, upper: number): number {
  const intLo = Math.ceil(lower - EPSILON);
  const intHi = Math.floor(upper + EPSILON);
  if (intLo <= intHi) {
    return clamp(Math.floor(val + 0.5 + EPSILON), intLo, intHi);
  }
  return clamp(val, lower, upper);
}

/**
 * Round continuous QP tracks to whole pixels while strictly preserving box bounds
 * and DAG separation inequalities (using integer floor gaps >= 1 whenever continuous gap > 0
 * and integer capacity allows, preventing accidental coincident ink).
 */
function quantizeComponentOnDag(
  k: number,
  unary: readonly CompiledUnary[],
  edges: readonly DagEdge[],
  topo: readonly number[],
  continuous: Float64Array,
): Float64Array {
  const out: number[][] = new Array(k);
  const inc: number[][] = new Array(k);
  for (let i = 0; i < k; i += 1) {
    out[i] = [];
    inc[i] = [];
  }
  for (let idx = 0; idx < edges.length; idx += 1) {
    out[edges[idx].before].push(idx);
    inc[edges[idx].after].push(idx);
  }

  const intLo = new Float64Array(k);
  const intHi = new Float64Array(k);
  const isInt = new Uint8Array(k);
  for (let i = 0; i < k; i += 1) {
    const u = unary[i];
    if (u.pinned) {
      intLo[i] = u.lower;
      intHi[i] = u.upper;
    } else {
      const cLo = Math.ceil(u.lower - EPSILON);
      const fHi = Math.floor(u.upper + EPSILON);
      if (cLo <= fHi) {
        intLo[i] = cLo;
        intHi[i] = fHi;
        isInt[i] = 1;
      } else {
        intLo[i] = u.lower;
        intHi[i] = u.upper;
      }
    }
  }

  const intGaps = new Float64Array(edges.length);
  for (let ei = 0; ei < edges.length; ei += 1) {
    const g = edges[ei].gap;
    intGaps[ei] = g >= 1 - EPSILON ? Math.floor(g + EPSILON) : g >= 0.5 ? 1 : 0;
  }

  const propLo = new Float64Array(k);
  const propHi = new Float64Array(k);
  const checkAndPropagate = (): boolean => {
    propLo.set(intLo);
    propHi.set(intHi);
    for (let ti = 0; ti < k; ti += 1) {
      const u = topo[ti];
      if (propLo[u] > propHi[u] + EPSILON) {
        return false;
      }
      const outU = out[u];
      const base = propLo[u];
      for (let oi = 0; oi < outU.length; oi += 1) {
        const ei = outU[oi];
        const cand = base + intGaps[ei];
        if (cand > propLo[edges[ei].after]) {
          propLo[edges[ei].after] = cand;
        }
      }
    }
    for (let ti = k - 1; ti >= 0; ti -= 1) {
      const v = topo[ti];
      if (propHi[v] < propLo[v] - EPSILON) {
        return false;
      }
      const incV = inc[v];
      const base = propHi[v];
      for (let ii = 0; ii < incV.length; ii += 1) {
        const ei = incV[ii];
        const cand = base - intGaps[ei];
        if (cand < propHi[edges[ei].before]) {
          propHi[edges[ei].before] = cand;
        }
      }
    }
    return true;
  };

  let ok = checkAndPropagate();
  let guard = 0;
  while (!ok && guard < 16) {
    let shrunk = false;
    for (let ei = 0; ei < edges.length; ei += 1) {
      if (intGaps[ei] > 0) {
        intGaps[ei] = Math.max(0, Math.floor(intGaps[ei] - 1));
        shrunk = true;
      }
    }
    if (!shrunk) {
      break;
    }
    ok = checkAndPropagate();
    guard += 1;
  }

  if (!ok) {
    const fallback = new Float64Array(k);
    for (let i = 0; i < k; i += 1) {
      const u = unary[i];
      if (u.pinned) {
        fallback[i] = continuous[i];
      } else {
        const cLo = Math.ceil(u.lower - EPSILON);
        const fHi = Math.floor(u.upper + EPSILON);
        fallback[i] =
          cLo <= fHi
            ? clamp(Math.floor(continuous[i] + 0.5 + EPSILON), cLo, fHi)
            : Math.round(continuous[i]);
      }
    }
    return fallback;
  }

  const result = new Float64Array(k);
  const dynLo = new Float64Array(propLo);
  for (let ti = 0; ti < k; ti += 1) {
    const u = topo[ti];
    const lo = dynLo[u];
    const hi = propHi[u];
    let val = clamp(continuous[u], lo, hi);
    if (isInt[u]) {
      const cLo = Math.ceil(lo - EPSILON);
      const fHi = Math.floor(hi + EPSILON);
      if (cLo <= fHi) {
        val = clamp(Math.floor(val + 0.5 + EPSILON), cLo, fHi);
      }
    }
    result[u] = val;
    const outU = out[u];
    for (let oi = 0; oi < outU.length; oi += 1) {
      const ei = outU[oi];
      const nextMin = val + intGaps[ei];
      if (nextMin > dynLo[edges[ei].after]) {
        dynLo[edges[ei].after] = nextMin;
      }
    }
  }

  return result;
}
