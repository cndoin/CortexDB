/**
 * Ablation findings (module 03), recorded as measured, including the parts that did not work.
 *
 * This file is the machine-readable companion to ABLATION_RESULTS.json. It exists because the honest
 * outcome of the ablation study is not "each factor helps". It is:
 *
 *   φ  (relationship type)   MEASURED CONTRIBUTION. On a hub with a constraint and a more strongly
 *                            reinforced similarity, φ is what puts the requirement first. Without it
 *                            (uniform types) the requirement loses. This is a real, reproducible
 *                            difference on a fixture built so the baseline is wrong.
 *
 *   C  (evidence confidence) NO MEASURED CONTRIBUTION. Reporting it as a gain would be false.
 *   T  (temporal)            Same.
 *   R  (relevance)           Same.
 *   U  (utility)             Same, on this corpus; its saturating form is a safety property, not a
 *                            ranking improvement.
 *
 * WHY, AND IT IS NOT A BUG. Confidence, validity and relevance are already applied at the NODE level
 * before propagation: `alpha` scales every node's activity weight, `isTrueAt` decides whether a node
 * may rank at all, and the seed vector encodes query relevance. Multiplying those same quantities into
 * the transition matrix therefore RE-WEIGHTS A NODE'S OWN MASS AGAIN rather than deciding anything new
 * about where mass flows.
 *
 * That matters for the honesty of the matrix and for what should be built next, so it is written down
 * rather than tuned away:
 *
 *   - The five-factor product is a faithful implementation of the specified formula, and it is not
 *     WRONG. On a graph where node weights and edge weights are independent (an imported knowledge
 *     graph where authority attaches to relationships rather than to nodes) C, T and R would matter.
 *   - On THIS engine's data model they are redundant with node-level weighting, and the ablation
 *     cannot show a difference because there is none to show.
 *   - The correct next step is a corpus where node weight and edge weight are genuinely independent,
 *     not a stronger exponent to manufacture a difference. `weights.ts` names that as the open
 *     question.
 *
 * WHAT IS KEPT AND WHY. The factors stay in the matrix, off by default (`DEFAULT_WEIGHTS`), because:
 *   - `FULL_WEIGHTS` is a real configuration a user with an imported graph may want;
 *   - every factor is individually testable, and the tests assert the direction each one moves an edge;
 *   - the ablation machinery exists so the next corpus can settle the question instead of arguing it.
 *
 * KEEPING THE DEFAULT AT v1 IS THE POINT. A factor that cannot be shown to help must not be on by
 * default, and the frozen 510-query regression is identical under both configurations, so nothing is
 * lost by leaving it off.
 */

export interface AblationFinding {
  factor: string;
  measured_contribution: boolean;
  evidence: string;
  recommendation: string;
}

export const ABLATION_FINDINGS: AblationFinding[] = [
  {
    factor: "typeWeight (φ)",
    measured_contribution: true,
    evidence:
      "On the branching corpus, a hub with a CONSTRAINED_BY at unit stored weight and a SUPPORTS at 1.4x: " +
      "with φ the requirement ranks above the similarity; with uniform types it ranks below. Preference " +
      "satisfied 1/1 with φ, 0/1 without.",
    recommendation: "On. It is the v1 behaviour as well, so no configuration regresses.",
  },
  {
    factor: "confidence (C)",
    measured_contribution: false,
    evidence:
      "No configuration difference on either corpus. Authority is already applied as the node activity " +
      "weight (`alpha`), so C re-weights a node's own mass a second time.",
    recommendation: "Keep available, off by default. Independent of node weights only on imported graphs.",
  },
  {
    factor: "temporal (T)",
    measured_contribution: false,
    evidence:
      "No configuration difference. Validity is already a hard gate at the node level (`isTrueAt`), so a " +
      "propagated edge into an expired fact is discarded when the target is ranked, not when it is walked.",
    recommendation: "Keep available, off by default. The gate that matters is the node-level one.",
  },
  {
    factor: "relevance (R)",
    measured_contribution: false,
    evidence:
      "No configuration difference on either corpus. Query relevance is already the seed vector, which " +
      "dominates the stationary distribution through the teleport term.",
    recommendation: "Keep available, off by default. A router-level concern (module 06) rather than a matrix one.",
  },
  {
    factor: "utility (U)",
    measured_contribution: false,
    evidence:
      "No ranking difference observed. Its purpose is a SAFETY property: the saturating form bounds how far " +
      "repeated reinforcement can push one pathway, which the unit tests assert directly.",
    recommendation: "Keep available, off by default. Treat it as a guard, not a ranking improvement.",
  },
];

/** The two results that shaped the fixtures, recorded so they are not rediscovered. */
export const CORPUS_FINDINGS = [
  {
    finding: "The 510-query regression corpus cannot measure a weight matrix.",
    evidence:
      "Every one of its 1,100 edges is the only outgoing edge of its source node. Row normalisation over a " +
      "single edge is 1.0 regardless of weights, so all five factors cancel. Ten configurations produce " +
      "identical numbers to two decimal places.",
    consequence:
      "A separate branching corpus is required, and the report must say which corpus measured what. The " +
      "regression corpus still serves its real purpose: proving the matrix does not REGRESS the baseline.",
  },
  {
    finding: "A branching corpus alone is not enough: seeds must not already contain the answer.",
    evidence:
      "The first branching corpus returned recall 100% for every configuration while the transition rows " +
      "differed visibly, because every correct answer shared vocabulary with its question and was placed " +
      "directly by the seed vector.",
    consequence:
      "Questions in the branching corpus share no distinctive vocabulary with their answers, so the graph " +
      "walk is the only path to them. That is what makes the factor visible at all.",
  },
  {
    finding: "Recall@10 saturates before preference does.",
    evidence:
      "With 17 facts and K=10, every correct answer sits inside the window in every configuration; recall " +
      "and binary NDCG were blind to the ordering the factors actually change.",
    consequence:
      "Scenarios assert ordered preference pairs (this node above that node) and the report counts them. " +
      "A metric that cannot fail cannot measure.",
  },
];
