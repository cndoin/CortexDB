/**
 * Zero-allocation CSR (Compressed Sparse Row) graph for the power iteration.
 *
 * WHY THIS EXISTS. The obvious implementation of `r <- (1 - d) p + d M r` uses
 * `Map<string, [string, number][]>`, and every iteration then allocates:
 *
 *   - a fresh `Float64Array` (or plain array) for `next`,
 *   - an iterator object per Map traversal,
 *   - one 2-element array per edge visited.
 *
 * Over 6,500 nodes and 20 iterations that is millions of short-lived objects. The measured
 * consequence was not a crash but a stall: latency scaled with allocation pressure rather
 * than with the arithmetic, and the numbers moved around between runs because GC did.
 *
 * A CSR matrix removes every one of those allocations. The structure is built ONCE:
 *
 *   rowPtr[i] .. rowPtr[i+1]   indexes into colIdx / values for row i
 *   colIdx[k]                  the target of the k-th non-zero
 *   values[k]                  the transition probability of the k-th non-zero
 *
 * The iteration then touches only three typed arrays plus two preallocated work vectors
 * that are swapped, never reallocated. Nothing is created inside the loop.
 *
 * EVERYTHING IS DETERMINISTIC. No object identity, no Map iteration order, no floating
 * point summation order that depends on insertion sequence: rows are emitted in node-index
 * order and columns are sorted by target index before the arrays are frozen.
 */

/** Numeric handle for a node, assigned once per corpus so the solver never sees strings. */
export interface CsrIndex {
  /** node id -> dense index */
  idToIndex: Map<string, number>;
  /** dense index -> node id */
  ids: string[];
}

export interface CsrMatrix {
  /** Length n + 1. Row i owns the entries [rowPtr[i], rowPtr[i + 1]). */
  rowPtr: Int32Array;
  /** Target node index for each non-zero. */
  colIdx: Int32Array;
  /** Transition probability for each non-zero. Rows are normalised to sum to 1. */
  values: Float64Array;
  /** Nodes with no outgoing edges. Their mass is returned to the teleport vector. */
  dangling: Uint8Array;
  /** Teleport probability per node, i.e. the L1-normalised seed vector. */
  teleportProb: Float64Array;
  /** Number of nodes. */
  n: number;
  /** Number of stored non-zeros. */
  nnz: number;
  index: CsrIndex;
}

export interface CsrBuildInput {
  /** Node ids, in the order they should receive dense indices. */
  ids: string[];
  /** For each node id, its outgoing [targetId, probability] pairs. Probabilities are
   *  renormalised here, so a caller that passes unnormalised weights still gets a valid
   *  stochastic matrix. */
  transitions: Map<string, [string, number][]>;
  /** Seed vector: node id -> probability mass. Renormalised to sum to 1. */
  seed: Map<string, number>;
  /** Optional row order hint. Defaults to `ids`. */
  rowOrder?: string[];
}

/**
 * Build a CSR matrix.
 *
 * Two passes, no intermediate object graph: the first counts the non-zeros per row so the
 * arrays can be sized exactly, the second fills them. The alternative -- pushing into
 * arrays and flattening at the end -- allocates exactly what this module exists to avoid.
 */
export function buildCsr(input: CsrBuildInput): CsrMatrix {
  const ids = input.ids;
  const n = ids.length;

  const idToIndex = new Map<string, number>();
  for (let i = 0; i < n; i++) idToIndex.set(ids[i], i);

  // Pass 1: count the non-zeros per row. Targets that are not in the index are dropped
  // rather than silently becoming node 0.
  const counts = new Int32Array(n);
  for (let i = 0; i < n; i++) {
    const outgoing = input.transitions.get(ids[i]);
    if (!outgoing || outgoing.length === 0) continue;

    let live = 0;
    for (let e = 0; e < outgoing.length; e++) {
      if (idToIndex.has(outgoing[e][0])) live++;
    }
    counts[i] = live;
  }

  const rowPtr = new Int32Array(n + 1);
  for (let i = 0; i < n; i++) rowPtr[i + 1] = rowPtr[i] + counts[i];

  const nnz = rowPtr[n];
  const colIdx = new Int32Array(nnz);
  const values = new Float64Array(nnz);
  const dangling = new Uint8Array(n);

  // Pass 2: fill. Each row is normalised by the sum of its own weights, so a dead node with
  // a single REPLACED_BY edge becomes an exact redirect (all mass, probability 1) without
  // the caller having to special-case it.
  for (let i = 0; i < n; i++) {
    const outgoing = input.transitions.get(ids[i]);
    const start = rowPtr[i];
    const end = rowPtr[i + 1];

    if (end === start) {
      dangling[i] = 1;
      continue;
    }

    let total = 0;
    let cursor = start;
    for (let e = 0; e < (outgoing?.length ?? 0); e++) {
      const [targetId, probability] = outgoing![e];
      const target = idToIndex.get(targetId);
      if (target === undefined) continue;
      // Negative or non-finite weights would break the stochastic property; clamp instead
      // of propagating NaN through 20 iterations.
      const weight = Number.isFinite(probability) && probability > 0 ? probability : 0;
      colIdx[cursor] = target;
      values[cursor] = weight;
      total += weight;
      cursor++;
    }

    if (total > 0) {
      for (let k = start; k < end; k++) values[k] /= total;
    } else {
      // Every edge had zero weight: treat as dangling rather than producing an all-zero row
      // that would leak mass out of the system.
      dangling[i] = 1;
      for (let k = start; k < end; k++) values[k] = 0;
    }
  }

  // Sort each row's columns by target index. This is the determinism guarantee: the sum
  // order in the scatter step is then a property of the graph, not of the order the caller
  // happened to insert edges in.
  sortRows(rowPtr, colIdx, values, n);

  // Teleport vector.
  const teleportProb = new Float64Array(n);
  let seedTotal = 0;
  for (let i = 0; i < n; i++) {
    const value = input.seed.get(ids[i]) ?? 0;
    if (Number.isFinite(value) && value > 0) {
      teleportProb[i] = value;
      seedTotal += value;
    }
  }
  if (seedTotal > 0) {
    for (let i = 0; i < n; i++) teleportProb[i] /= seedTotal;
  } else {
    // An empty seed would make the whole vector zero and every score identical. Fall back
    // to uniform rather than returning a meaningless ranking.
    const uniform = 1 / n;
    for (let i = 0; i < n; i++) teleportProb[i] = uniform;
  }

  return { rowPtr, colIdx, values, dangling, teleportProb, n, nnz, index: { idToIndex, ids } };
}

/** In-place insertion sort of each row. Rows are short (degree, not corpus size). */
function sortRows(
  rowPtr: Int32Array,
  colIdx: Int32Array,
  values: Float64Array,
  n: number
): void {
  for (let i = 0; i < n; i++) {
    const start = rowPtr[i];
    const end = rowPtr[i + 1];
    for (let a = start + 1; a < end; a++) {
      const colA = colIdx[a];
      const valA = values[a];
      let b = a - 1;
      while (b >= start && colIdx[b] > colA) {
        colIdx[b + 1] = colIdx[b];
        values[b + 1] = values[b];
        b--;
      }
      colIdx[b + 1] = colA;
      values[b + 1] = valA;
    }
  }
}

export interface CsrSolveResult {
  /** Rank vector, indexed by dense node index. */
  ranks: Float64Array;
  iterations: number;
  converged: boolean;
  residual: number;
  frames: { iteration: number; residual: number; mass: number; topIndex: number }[];
}

/**
 * Read one node's score out of a solved rank vector.
 *
 * This is the only place the dense index is exposed in the forward direction, so a caller
 * cannot accidentally treat a node id as an array offset.
 */
export function scoreOf(result: CsrSolveResult, matrix: CsrMatrix, id: string): number {
  const index = matrix.index.idToIndex.get(id);
  return index === undefined ? 0 : result.ranks[index];
}

/**
 * Damped power iteration over the CSR matrix.
 *
 *   r <- (1 - d) p + d M r
 *
 * ALLOCATES NOTHING INSIDE THE LOOP. `current` and `next` are allocated once and swapped by
 * reference. The only per-iteration objects are the trace frames, and those are opt-in
 * because a 20-element array of small records per query is exactly the kind of quiet
 * garbage this module exists to remove.
 */
export function solveCsr(
  matrix: CsrMatrix,
  options: {
    damping: number;
    maxIterations: number;
    tolerance: number;
    /** Record the residual curve. Off by default: it allocates one object per iteration. */
    trace?: boolean;
  }
): CsrSolveResult {
  const { rowPtr, colIdx, values, dangling, teleportProb, n } = matrix;
  const d = options.damping;
  const oneMinusD = 1 - d;

  let current = new Float64Array(n);
  let next = new Float64Array(n);

  // Start from the teleport vector: a warm start from the previous query's ranking would be
  // faster but would make the result depend on query order.
  current.set(teleportProb);

  const frames: CsrSolveResult["frames"] = [];
  let iterations = 0;
  let residual = Number.POSITIVE_INFINITY;
  let converged = false;

  for (let iter = 0; iter < options.maxIterations; iter++) {
    iterations = iter + 1;

    // Teleport term first, so the scatter below only accumulates transit.
    for (let i = 0; i < n; i++) next[i] = oneMinusD * teleportProb[i];

    let danglingMass = 0;

    for (let i = 0; i < n; i++) {
      const mass = current[i];
      if (mass === 0) continue;

      if (dangling[i] === 1) {
        danglingMass += mass;
        continue;
      }

      const spread = d * mass;
      const start = rowPtr[i];
      const end = rowPtr[i + 1];

      for (let k = start; k < end; k++) {
        next[colIdx[k]] += spread * values[k];
      }
    }

    // A dangling node's mass has nowhere to go; returning it through the teleport vector
    // keeps the distribution normalised instead of letting it leak out and shrink.
    if (danglingMass > 0) {
      const scale = d * danglingMass;
      for (let i = 0; i < n; i++) next[i] += scale * teleportProb[i];
    }

    // L1 residual.
    let delta = 0;
    for (let i = 0; i < n; i++) delta += Math.abs(next[i] - current[i]);
    residual = delta;

    const swap = current;
    current = next;
    next = swap;

    if (options.trace) {
      let mass = 0;
      let topIndex = 0;
      for (let i = 0; i < n; i++) {
        mass += current[i];
        if (current[i] > current[topIndex]) topIndex = i;
      }
      frames.push({ iteration: iterations, residual, mass, topIndex });
    }

    if (residual < options.tolerance) {
      converged = true;
      break;
    }
  }

  return { ranks: current, iterations, converged, residual, frames };
}

/**
 * Dense reference implementation, for the equivalence test only.
 *
 * This exists so "the CSR path matches the obvious implementation" is a checked statement
 * rather than an assumption. It is O(n^2) in memory and must never be used on a real corpus.
 */
export function solveDenseReference(
  matrix: CsrMatrix,
  options: { damping: number; maxIterations: number; tolerance: number }
): { ranks: Float64Array; iterations: number; residual: number } {
  const { rowPtr, colIdx, values, dangling, teleportProb, n } = matrix;
  const d = options.damping;

  // Materialise M as a dense row-major matrix.
  const dense = new Float64Array(n * n);
  for (let i = 0; i < n; i++) {
    for (let k = rowPtr[i]; k < rowPtr[i + 1]; k++) {
      dense[i * n + colIdx[k]] = values[k];
    }
  }

  let current = new Float64Array(n);
  current.set(teleportProb);

  let iterations = 0;
  let residual = Number.POSITIVE_INFINITY;

  for (let iter = 0; iter < options.maxIterations; iter++) {
    iterations = iter + 1;

    const next = new Float64Array(n).fill(0);

    let danglingMass = 0;
    for (let i = 0; i < n; i++) {
      if (dangling[i] === 1) {
        danglingMass += current[i];
        continue;
      }
      for (let j = 0; j < n; j++) {
        const weight = dense[i * n + j];
        if (weight !== 0) next[j] += d * current[i] * weight;
      }
    }

    for (let i = 0; i < n; i++) next[i] += (1 - d) * teleportProb[i];
    if (danglingMass > 0) {
      for (let i = 0; i < n; i++) next[i] += d * danglingMass * teleportProb[i];
    }

    let delta = 0;
    for (let i = 0; i < n; i++) delta += Math.abs(next[i] - current[i]);
    residual = delta;
    current = next;

    if (residual < options.tolerance) break;
  }

  return { ranks: current, iterations, residual };
}

