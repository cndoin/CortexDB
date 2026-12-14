/**
 * Core domain types for CortexDB.
 *
 * The naming here follows the TC-SynPPR specification deliberately: `valid_from` /
 * `invalidated_at` rather than `created_at` / `updated_at`, because the distinction is the
 * whole point of bi-temporal storage. A record is not "updated" when the world changes; it
 * keeps existing, with an end bound. Nothing is ever deleted by a correction.
 */

/** How much a fact is trusted, based on who asserted it. */
export type SourceAuthority = "USER_STATED" | "AI_INFERRED";

/**
 * Directed causal edge kinds and their transition weights (φ).
 *
 * CONSTRAINED_BY outranks SUPPORTS because a constraint is a hard requirement, and
 * REPLACED_BY outranks both because it is a pointer to current truth rather than a
 * similarity.
 */
export const EDGE_PHI = {
  CAUSED_BY: 1.0,
  SUPPORTS: 1.0,
  CONSTRAINED_BY: 1.5,
  REPLACED_BY: 2.0,
} as const;

export type EdgeKind = keyof typeof EDGE_PHI;

export const EDGE_KINDS: EdgeKind[] = [
  "CAUSED_BY",
  "SUPPORTS",
  "CONSTRAINED_BY",
  "REPLACED_BY",
];

export interface MemoryNode {
  id: string;
  /** The fact itself. Free text. */
  content: string;
  /** VALID TIME start: ISO timestamp from which this fact is true in the world. */
  valid_from: string;
  /**
   * VALID TIME end, exclusive, or null while the fact is still true.
   *
   * This is the clock of the WORLD. It is set when a later fact supersedes this one -- to the
   * instant the successor became true, which may be before the database heard about it.
   */
  valid_to: string | null;
  /**
   * TRANSACTION TIME start: when this version was recorded here.
   *
   * Distinct from valid_from on purpose. A correction entered today about last month has a
   * recorded_at of today and a valid_from of last month; without this field the system can
   * only either rewrite history or refuse the correction.
   */
  recorded_at: string;
  /**
   * TRANSACTION TIME end: when this version stopped being the current record, or null.
   *
   * A non-null value does NOT mean the row is deleted -- it remains available for
   * "what did we believe on date X" queries and for causal history.
   */
  invalidated_at: string | null;
  source_authority: SourceAuthority;
  /** Numeric form of source_authority, cached for the decay formula. */
  alpha: number;
  /**
   * Lifecycle profile (module 09). Empty means the row predates typing and reads as SEMANTIC.
   *
   * Typed as a string rather than the union so an unknown value from a future writer is preserved rather than
   * silently narrowed; `typeOf()` validates it against the profile table.
   */
  memory_type?: string;
  /** Times this memory has been reconfirmed. Drives the decay timescale. */
  validation_count: number;
  last_activated_at: string;
  /** A guardrail is a learned rule that must survive noise. Gets a retrieval boost. */
  is_guardrail: boolean;
  /** Session this node came from, for multi-session benchmarking. */
  session_id: string;
  /** Free-form topic tag, used by the benchmark to grade recall. */
  topic: string;
  /** Commit that introduced this row. */
  created_commit: number;
}

export interface MemoryEdge {
  id: number;
  from_id: string;
  to_id: string;
  kind: EdgeKind;
  /**
   * Base transition weight. Starts at EDGE_PHI[kind] and is strengthened by Hebbian
   * reinforcement on verified success.
   */
  weight: number;
  /** Times the two ends were co-activated on a verified success. */
  coactivation_count: number;
}

/** Engine configuration. Every value has a stated default and a reason. */
export interface SynPPRConfig {
  /** PageRank damping factor. 0.85 is the standard; lower favours the seed vector. */
  damping: number;
  /** Power-iteration cap. */
  maxIterations: number;
  /** L1 residual at which the iteration is considered converged. */
  tolerance: number;
  /** Base decay timescale in seconds. */
  tau0: number;
  /** How strongly validation count extends the decay timescale. */
  gamma: number;
  /** Multiplier applied to guardrail nodes during final ranking. */
  guardrailMu: number;
  /** Number of results to keep. */
  topK: number;
  /** Hebbian step added to an edge weight on each co-activation. */
  hebbianEta: number;
  /**
   * Fraction of activity removed on negative feedback (`reinforce` with outcome "failure").
   *
   * Reuses the Hebbian step deliberately: growth and shrinkage must be the same magnitude, or a single
   * failure would outweigh several confirmations and the store would lurch negative instead of converging.
   */
  validationBoost: number;
  /**
   * Lower bound on a node's activity, so repeated negative feedback cannot make a true fact unreachable.
   *
   * There has to be a floor. Without one, a fact that failed once in an unusual environment decays toward
   * zero and stops surfacing even in the environment where it is correct -- and nothing brings it back,
   * because it no longer appears in any result a user could correct.
   */
  alphaFloor: number;
  /** Upper bound on any single edge weight, so one reinforced edge cannot dominate. */
  maxEdgeWeight: number;
  /** Reference clock. Injected so tests and benchmarks are deterministic. */
  now: number;
  /**
   * Record the residual curve during the solve.
   *
   * Defaults to true because the inspector draws it, but it allocates one small object per
   * iteration. The benchmark sets it false: it runs 3,060 solves and never reads a frame.
   */
  trace?: boolean;
  /** Experimental independent dense and lexical candidate lists, fused before graph propagation. */
  seedMode?: "blended" | "hybrid";
  /**
   * Five-factor propagation matrix (module 03). Omitted means the v1 weights -- φ and the
   * Hebbian term only -- so enabling the full matrix is an explicit act and the ablation has a
   * control that is genuinely the old behaviour.
   */
  weights?: import("./weights.js").WeightConfig;
  /** Opt-in query-specific graph factors; explicit weights override this profile. */
  adaptiveGraph?: boolean;
  /**
   * Restrict propagation to the neighbourhood of the seeds.
   *
   * Off by default. A local walk is cheaper on a large graph and can be less accurate, so the
   * benchmark reports both rather than presenting one as the other.
   */
  local?: LocalPropagationConfig;
  /** Use the exact linear solver instead of power iteration. Slow; the reference implementation. */
  exact?: boolean;
}

/**
 * Local subgraph propagation.
 *
 * A global solve touches every node to rank twenty. On a large corpus most of that work is
 * arithmetic on facts that have no path to the query, so the option exists to stop expanding once
 * the frontier is exhausted.
 *
 * `maxHops` bounds the walk; `maxNodes` bounds the subgraph, and whichever is reached first ends
 * the expansion. `include` seeds the walk with additional node ids (the replacement chain heads,
 * typically) so a redirect target is always inside the subgraph even when it is many hops away.
 */
export interface LocalPropagationConfig {
  maxHops: number;
  maxNodes: number;
  include?: string[];
}

export const DEFAULT_CONFIG: SynPPRConfig = {
  damping: 0.85,
  maxIterations: 20,
  tolerance: 1e-6,
  // One hour. Facts should stay meaningfully warm across a working session, and cool
  // over days -- the benchmark's multi-session episodes span hours to weeks.
  tau0: 3600,
  // 0.35 means ten reconfirmations roughly double the timescale (ln(11) * 0.35 ~= 0.84).
  // Larger and a single often-repeated fact would never decay at all.
  gamma: 0.35,
  // 0.25 is a 25% ranking boost. Enough to keep a learned rule above noise, small enough
  // that a guardrail cannot outrank a directly matching fact.
  guardrailMu: 0.25,
  topK: 10,
  // Each verified co-activation adds 15% of the base weight. Ten of them roughly triple
  // an edge, which is the intended ceiling of "this pathway is genuinely well-worn".
  hebbianEta: 0.15,
  // Matches hebbianEta so growth and shrinkage are symmetric.
  validationBoost: 0.15,
  // Well below the write default of 0.6 and above zero: a fact can become unlikely, never impossible.
  alphaFloor: 0.05,
  maxEdgeWeight: 8.0,
  now: Date.now(),
};

export interface ScoredNode {
  node: MemoryNode;
  /** Final rank from the power iteration, after the guardrail multiplier. */
  score: number;
  /** Rank at the last iteration before the guardrail multiplier, for inspection. */
  rawScore: number;
  /** The seed personalization value for this node. */
  seedScore: number;
  /** Instantaneous activity weight w_i. */
  activity: number;
  /** Human-readable reason this node surfaced. */
  via: string;
}

export interface RetrievalTrace {
  query: string;
  seedFallback?: "lexical";
  seeds: { id: string; seedScore: number; activity: number }[];
  iterations: number;
  converged: boolean;
  /** L1 residual at the final iteration. */
  residual: number;
  /**
   * The residual curve from THIS solve, so the inspector can draw what actually happened.
   * Recorded here rather than recomputed by the caller: a recomputation uses already
   * normalised seeds and produces a curve that does not describe this ranking.
   */
  frames: { iteration: number; residual: number; mass: number; top: string }[];
  ranked: ScoredNode[];
  /** Nodes whose REPLACED_BY redirect fired, and where their energy went. */
  redirects: { from: string; to: string; energy: number }[];
  tookMs: number;
  /**
   * L1 distance from the exact stationary distribution, worst case, for the iteration count
   * actually used: `2 · (damping · contraction)^k`.
   *
   * This is what lets a caller say "this ranking is within 1e-5 of the exact one" instead of "the
   * solver converged", which is a statement about a tolerance rather than about the answer.
   */
  errorBound?: number;
  /**
   * Spectral contraction of the transition matrix. Always <= 1, and strictly below 1 whenever the
   * matrix is not a permutation -- which is why the bound shrinks faster than `damping^k` alone.
   */
  contraction?: number;
  /** Present when local propagation ran: how many nodes were inside the subgraph. */
  local?: { nodes: number };
}
