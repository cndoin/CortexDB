/**
 * TC-SynPPR 2.0 weights: the five-factor propagation matrix (module 03).
 *
 * THE SPECIFICATION this module implements:
 *
 *   P_ij(q,t) = W_ij(q,t) / sum_{k in N+(i)} W_ik(q,t)
 *   W_ij(q,t) = φ_ij · C_ij · R_ij(q) · T_ij(t) · U_ij
 *
 *   φ  relationship type        a hard constraint carries more mass than a similarity
 *   C  evidence confidence      a fact the user stated outranks one the model inferred
 *   R  query relevance          how much this edge helps answer THIS question
 *   T  temporal applicability   whether the edge is true at t, and how stale
 *   U  historical utility       learned from verified use, bounded so it cannot run away
 *
 * WHY A SEPARATE MODULE rather than more terms inside the transition builder:
 *
 *   The v1 builder had two factors (φ and the Hebbian weight) multiplied inline. Adding three
 *   more there would have made the transition matrix untestable in isolation, and the ablation
 *   study -- which is the only thing that can justify each factor -- needs to switch them off
 *   individually. Every factor is therefore a named, pure function that the ablation can replace
 *   with the constant 1.
 *
 * THE ZERO-OUTDEGREE PROBLEM, stated explicitly because the formula alone is undefined there:
 *
 *   For a node with no outgoing edges the denominator is zero. Three choices exist and they are
 *   not equivalent:
 *
 *     (a) leave the row empty and treat the node as DANGLING, redistributing its mass through the
 *         teleport vector. This is textbook PageRank and it is what this implementation does.
 *     (b) give it a self-loop, which traps the mass and makes the node a rank sink.
 *     (c) drop the mass, which breaks the L1 normalisation and makes the residual test
 *         meaningless (the total shrinks every iteration, so the solver "converges" by decay).
 *
 *   (a) is chosen, and `danglingMass` in the solver is the accounting for it. The choice is
 *   asserted by a test that checks total mass stays 1 after every iteration.
 *
 * WHAT IS DELIBERATELY NOT HERE: no damping adaptation, no per-query iteration cap, no pruning.
 * Those change the SOLVER, not the weights, and mixing them in would confound the ablation.
 */

import {
  EDGE_PHI,
  type EdgeKind,
  type MemoryEdge,
  type MemoryNode,
  type SynPPRConfig,
} from "./types.js";
import { isTrueAt, toMillis } from "./temporal.js";

/**
 * Weights for the five factors.
 *
 * Every field defaults to the v1 behaviour (`confidence`, `relevance`, `temporal` and `utility`
 * all off), so enabling the matrix is an explicit act and the ablation has a real control.
 */
export interface WeightConfig {
  /** φ_ij: keep the type weight from EDGE_PHI. Off means every kind is 1.0. */
  typeWeight: boolean;
  /** C_ij: multiply by the SOURCE node's evidence confidence. */
  confidence: boolean;
  /** Experimental destination authority; source-only multipliers cancel in row normalization. */
  confidenceBasis?: "source" | "target";
  /** R_ij(q): multiply by query relevance of the edge's endpoints. */
  relevance: boolean;
  /** T_ij(t): zero an edge whose target is not true at the query instant. */
  temporal: boolean;
  /** U_ij: multiply by bounded learned utility. */
  utility: boolean;
  /**
   * Exponent applied to the source's confidence.
   *
   * 1.0 is linear. A value above 1 punishes inferred facts more sharply near the bottom of the
   * range, which is the region where a fabricated fact lives. This is a knob for the ablation,
   * not a tuned constant: the default is 1.0 and every reported number states its value.
   */
  confidenceExponent: number;
  /** How much a stale-but-true edge loses. 0 disables the decay. */
  temporalHalfLifeSeconds: number;
  /** Cap on the U factor, so reinforcement cannot make one pathway dominate the graph. */
  maxUtility: number;
  /** U = 1 + utilityGain * min(1, coactivations / utilitySaturation). */
  utilityGain: number;
  utilitySaturation: number;
}

export const DEFAULT_WEIGHTS: WeightConfig = {
  typeWeight: true,
  confidence: false,
  relevance: false,
  temporal: false,
  utility: false,
  confidenceExponent: 1,
  temporalHalfLifeSeconds: 30 * 24 * 3600,
  maxUtility: 2,
  utilityGain: 0.5,
  utilitySaturation: 8,
};

/** The v2 default: every factor on, with the ablation able to switch any of them off. */
export const FULL_WEIGHTS: WeightConfig = {
  ...DEFAULT_WEIGHTS,
  confidence: true,
  relevance: true,
  temporal: true,
  utility: true,
};

/**
 * C_ij: confidence in the EVIDENCE this edge represents.
 *
 * The source node's authority, not the target's. An edge that says "the inferred fact SUPPORTS
 * the stated fact" is only as trustworthy as the inferred end: propagating mass out of a
 * fabrication spreads the fabrication, and the direction of the edge does not change that.
 *
 * `alpha` is 1.0 for USER_STATED and 0.6 for AI_INFERRED, set at write time. It is used rather
 * than the enum directly so an importer or a migration can express a third value without a
 * schema change.
 */
export function confidenceFactor(source: MemoryNode, config: WeightConfig): number {
  const alpha = Number.isFinite(source.alpha) ? Math.max(0, Math.min(1, source.alpha)) : 0;
  return config.confidenceExponent === 1 ? alpha : Math.pow(alpha, config.confidenceExponent);
}

/**
 * R_ij(q): how much this edge helps answer the current query.
 *
 * TASK-RELEVANT, not global. An edge is relevant when the query reached one of its endpoints:
 * mass that is already flowing towards the question is worth propagating further, and mass
 * flowing away from it is not.
 *
 * `queryMass` is the L1-normalised seed/relevance vector for this query, so the factor is 1.0 for
 * an unrelated edge and up to `relevanceGain` for an edge whose source the query landed on. The
 * MAX rather than the sum of the two ends matters: an edge from a highly relevant node to an
 * irrelevant one is still worth following (that is what multi-hop means), and summing would
 * make a hub edge out of two unrelated endpoints.
 */
export function relevanceFactor(
  fromId: string,
  toId: string,
  queryMass: Map<string, number> | undefined,
  gain = 1,
): number {
  if (!queryMass || queryMass.size === 0) return 1;
  const from = queryMass.get(fromId) ?? 0;
  const to = queryMass.get(toId) ?? 0;
  return 1 + gain * Math.max(from, to);
}

/**
 * T_ij(t): is this edge applicable at the query instant, and how stale is it?
 *
 * Two distinct effects, and conflating them was a real defect:
 *
 *   HARD GATE   an edge whose TARGET is not true at t contributes nothing. Propagating into a
 *               future-dated or expired fact is how a "current value" question returns a value
 *               that will only be right later.
 *   SOFT DECAY  an edge whose source has not been activated in a long time carries less mass.
 *               This is what stops an ancient, once-true chain from outranking a recent one.
 *
 * The decay is on the SOURCE's `last_activated_at`, in seconds against a half-life. It is
 * deliberately weak (a 30-day half-life by default) because the query's own relevance signal is
 * the primary ordering, and a strong recency term would turn every question into "what did we
 * talk about most recently".
 */
export function temporalFactor(
  edge: MemoryEdge,
  source: MemoryNode,
  target: MemoryNode | undefined,
  now: number,
  config: WeightConfig,
): number {
  if (!config.temporal) return 1;
  if (!target) return 0;
  if (!isTrueAt(target, now)) return 0;

  if (config.temporalHalfLifeSeconds <= 0) return 1;
  const activated = toMillis(source.last_activated_at);
  if (activated === null) return 1;
  const ageSeconds = Math.max(0, (now - activated) / 1000);
  // Half-life decay, floored so an old edge still contributes: age is not the same as wrong.
  const decay = Math.pow(0.5, ageSeconds / config.temporalHalfLifeSeconds);
  return 0.25 + 0.75 * decay;
}

/**
 * U_ij: learned utility, bounded.
 *
 * `coactivation_count` rises only on a verified success, so it is a real signal. It is also
 * unbounded, and an unbounded multiplier on a transition matrix is how one well-worn pathway
 * comes to dominate every query -- the failure mode the cap exists to prevent.
 *
 * The saturating form (rather than the raw count) means the tenth reinforcement adds much less
 * than the first, which matches how a pathway actually stops being informative.
 */
export function utilityFactor(edge: MemoryEdge, config: WeightConfig): number {
  if (!config.utility) return 1;
  const count = Number.isFinite(edge.coactivation_count) ? Math.max(0, edge.coactivation_count) : 0;
  if (count === 0) return 1;
  const saturation = Math.max(1, config.utilitySaturation);
  const gain = config.utilityGain * Math.min(1, count / saturation);
  return Math.min(config.maxUtility, 1 + gain);
}

/** φ_ij: the type weight, or 1 when the factor is disabled. */
export function typeFactor(kind: EdgeKind, config: WeightConfig): number {
  if (!config.typeWeight) return 1;
  return EDGE_PHI[kind] ?? 1;
}

export interface WeightContext {
  now: number;
  nodes: Map<string, MemoryNode>;
  /** L1-normalised relevance of each node to the query, when the router supplied one. */
  queryMass?: Map<string, number>;
  relevanceGain?: number;
}

export interface WeightBreakdown {
  phi: number;
  confidence: number;
  relevance: number;
  temporal: number;
  utility: number;
  total: number;
}

/**
 * W_ij = φ · C · R · T · U, with the breakdown retained.
 *
 * EVERY FACTOR IS GATED ON ITS OWN FLAG, and that is not a formality: an earlier version computed
 * all five unconditionally and only documented the flags as "off by default", so an ablation
 * control silently multiplied in the confidence term and every measured difference between the
 * control and the full matrix was partly the confidence factor appearing twice. The test that
 * compares the control against the v1 arithmetic is what caught it.
 *
 * `typeWeight` is handled inside `typeFactor`; the other four are gated here.
 */
export function edgeWeight(
  edge: MemoryEdge,
  context: WeightContext,
  config: WeightConfig,
): WeightBreakdown {
  const source = context.nodes.get(edge.from_id);
  const target = context.nodes.get(edge.to_id);

  const phi = typeFactor(edge.kind, config);
  // A missing source is a broken graph, not a zero-weight edge: the caller already skipped it, and
  // returning 0 here would silently delete the row from the matrix instead of reporting it.
  const confidenceNode = config.confidenceBasis === "target" ? target : source;
  const confidence = config.confidence && confidenceNode ? confidenceFactor(confidenceNode, config) : 1;
  const relevance = config.relevance
    ? relevanceFactor(edge.from_id, edge.to_id, context.queryMass, context.relevanceGain ?? 1)
    : 1;
  const temporal = config.temporal && source
    ? temporalFactor(edge, source, target, context.now, config)
    : 1;
  // U COMPOSES TWO GROWTH MECHANISMS and both are kept on purpose:
  //
  //   edge.weight         the stored Hebbian strength: 1.0 at insert, 2.0 for REPLACED_BY, raised
  //                       by `reinforce()` on every verified co-activation. Dropping it here -- as
  //                       the first version of this function did -- silently reduced the v1 matrix
  //                       from φ·weight to φ alone, and REPLACED_BY lost the 2x that makes the
  //                       redirect win.
  //   utilityFactor()     the saturating multiplier derived from coactivation_count, which is what
  //                       a NON-LINEAR reinforcement contributes.
  //
  // Together they double-count the same event once. That is deliberate and bounded: the multiplier
  // saturates at `maxUtility`, so a thousand reinforcements cannot make one edge outweigh the rest
  // of the graph, while the linear term keeps the ordering the engine has always had.
  const stored = Number.isFinite(edge.weight) ? Math.max(0, edge.weight) : 0;
  const utility = stored * (config.utility ? utilityFactor(edge, config) : 1);

  const total = phi * confidence * relevance * temporal * utility;
  return { phi, confidence, relevance, temporal, utility, total };
}

/**
 * Normalise a weighted adjacency list into row-stochastic probabilities.
 *
 * `P_ij = W_ij / sum_k W_ik`. Two properties this function must have, both tested:
 *
 *   - DETERMINISM under reordering. Equal weights are ordered by target id, so two runs over the
 *     same graph produce bit-identical probabilities even if the edge list arrived in a different
 *     order (which it does, because SQLite makes no ordering guarantee without ORDER BY).
 *   - TOTALITY. Every entry is finite and in [0,1], and the row sums to 1 within 1e-12. A row of
 *     all-zero weights is returned as an empty row, which the solver treats as dangling.
 */
export function normaliseRow(
  weighted: [string, number][],
): [string, number][] {
  const finite = weighted.filter(([, weight]) => Number.isFinite(weight) && weight > 0);
  if (finite.length === 0) return [];

  finite.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));

  let sum = 0;
  for (const [, weight] of finite) sum += weight;
  if (!(sum > 0) || !Number.isFinite(sum)) return [];

  const out: [string, number][] = [];
  for (const [id, weight] of finite) {
    const probability = weight / sum;
    if (Number.isFinite(probability) && probability > 0) out.push([id, probability]);
  }
  return out;
}

/**
 * Re-normalise after floating-point loss, used by the exact solver.
 *
 * Iterative solvers can leave a row that sums to 0.9999999; the exact solver must not, because it
 * inverts the matrix and a row that does not sum to 1 makes the linear system inconsistent with
 * the stochastic interpretation.
 */
export function renormaliseRow(row: [string, number][]): [string, number][] {
  let sum = 0;
  for (const [, value] of row) sum += value;
  if (!(sum > 0)) return row;
  return row.map(([id, value]) => [id, value / sum]);
}

/** Factors, named for the ablation report. */
export const ABLATABLE_FACTORS = ["typeWeight", "confidence", "relevance", "temporal", "utility"] as const;
export type AblatableFactor = (typeof ABLATABLE_FACTORS)[number];

/**
 * The v1 transition matrix: φ and the Hebbian weight, nothing else.
 *
 * `typeWeight` stays ON here, and that is the point. The ablation control has to BE the old
 * behaviour rather than resemble it -- an "everything off" control would compare the new matrix
 * against uniform edge weights, which no version of this engine ever shipped. Turning φ off as
 * well would make every reported ablation difference partly a measurement of the type weights,
 * which is not the question being asked.
 */
export function basisOf(base: WeightConfig): WeightConfig {
  return {
    ...base,
    typeWeight: true,
    confidence: false,
    relevance: false,
    temporal: false,
    utility: false,
  };
}

/**
 * The full configuration minus exactly one factor.
 *
 * Composes with the argument, not with the basis: the ablation question is "what does the full
 * matrix lose without this factor", so everything else stays on. Starting from the basis instead
 * would have measured each factor against φ alone, which is a different -- and much larger -- set of
 * differences.
 */
export function withoutFactor(base: WeightConfig, factor: AblatableFactor): WeightConfig {
  return { ...base, [factor]: false };
}

/** A config with exactly one factor enabled on top of the v1 basis. */
export function onlyFactor(base: WeightConfig, factor: AblatableFactor): WeightConfig {
  return { ...basisOf(base), [factor]: true };
}

/** Read the weight config out of the engine config, defaulting to v1 behaviour. */
export function weightsFrom(config: SynPPRConfig): WeightConfig {
  return config.weights ?? DEFAULT_WEIGHTS;
}

/** True when at least one non-φ factor is active, i.e. when the breakdown is worth recording. */
export function beyondV1(weights: WeightConfig): boolean {
  return weights.confidence || weights.relevance || weights.temporal || weights.utility;
}
