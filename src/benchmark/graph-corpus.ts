/**
 * A branching corpus for measuring the propagation matrix, and the metric that actually measures it.
 *
 * THREE THINGS THIS FILE LEARNED THE HARD WAY, each after a version that produced a useless result:
 *
 *   1. THE REGRESSION CORPUS CANNOT MEASURE A MATRIX. Every one of its 1,100 edges is the only
 *      outgoing edge of its source node, so every node has out-degree at most 1. Row normalisation
 *      over a single edge is 1.0 whatever the weights are: φ, C, R, T and U all cancel, and ten
 *      configurations produce bit-identical rankings. A functional graph has exactly one path out of
 *      every node, so there is no decision for a ratio of edge weights to make.
 *
 *   2. BRANCHING ALONE IS NOT ENOUGH EITHER. If the question shares vocabulary with the answer, the
 *      seed vector places the answer directly and the graph never runs. Measured on the first version
 *      of this file: recall 100% for every configuration, with the transition rows visibly different.
 *      The questions here therefore share no distinctive vocabulary with their answers, so the graph
 *      walk is the only way to reach them.
 *
 *   3. RECALL CANNOT SEE THE THING BEING MEASURED. With 17 facts and K=10, every correct answer is
 *      inside the returned window in every configuration: recall and binary NDCG are saturated and
 *      blind to whether the preferred cause sits above the dispreferred one. What the factors change
 *      is the ORDER AMONG SIBLINGS, so the metric has to be a PREFERENCE: "is the node this factor
 *      favours ranked above the node it disfavours".
 *
 * THE FIXTURES ARE THEREFORE BUILT SO THE v1 BASELINE IS WRONG. A scenario where the baseline already
 * answers correctly cannot demonstrate that a factor helps -- it can only show the factor did no harm.
 * So each scenario places the WRONG node first under v1 weights, and the factor under test has to
 * flip that specific preference. Each query carries `preferAbove` pairs, and the report counts how many
 * of them hold.
 *
 * WHAT EACH SCENARIO ISOLATES:
 *
 *   A branch      two causes, equal lexical pull, one stated and one inferred. v1 ties and the id
 *                 order picks the INFERRED one; confidence must flip it.
 *   B constraint  a hub with one CONSTRAINED_BY and one SUPPORTS whose stored weight is higher. v1's
 *                 φ (1.5) is not enough to overcome the weight, so the similarity wins; only lifting
 *                 φ above the stored ratio puts the requirement first. The comparison is against a
 *                 uniform-type configuration, which is what φ being off means.
 *   C deadbranch  the expired successor is the better lexical match AND carries the bigger stored
 *                 weight. Without temporal applicability it absorbs half the hub's mass, starving the
 *                 live sibling; the live answer's score and rank both suffer.
 *   D relevance   one branch the question reached against three the question did not, all with equal
 *                 stored weight. Without relevance the branch the query reached is outvoted three to
 *                 one.
 *   E chain       a three-hop chain with no shared vocabulary. A control that must survive every
 *                 configuration: a factor that breaks it is not worth having.
 *
 * Deliberately SMALL and deterministic. The question is the DIRECTION each factor moves the ranking;
 * throughput and scale are measured on the regression corpus.
 */

import type { MemoryEdge } from "../engine/types.js";

export interface GraphFact {
  content: string;
  topic: string;
  /** Relative valid time in seconds from the corpus epoch. */
  at: number;
  authority: "USER_STATED" | "AI_INFERRED";
  /** Closed at this offset when > 0 (the fact stopped being true). */
  valid_for?: number;
  session: string;
  is_guardrail: boolean;
}

export interface Preference {
  /** Index into `facts` that the factor under test should rank higher. */
  preferred: number;
  /** Index that must end up below it. */
  dispreferred: number;
  /** Why this pair is the right test for the factor. */
  reason: string;
}

export interface GraphQuery {
  text: string;
  /** Indices into `facts` that are correct answers. */
  relevant: number[];
  /** Indices that are true-but-superseded and must not appear. */
  stale: number[];
  kind: "branch" | "constraint" | "deadbranch" | "relevance" | "chain";
  /** Which factor this case is testing, printed in the report. */
  tests: string;
  /** Ordered pairs the ranking must satisfy. Empty means "reachability only". */
  preferAbove: Preference[];
  /**
   * Which weight factor this case can actually discriminate.
   *
   * Not every case discriminates every factor, and saying so per case is what stops a report from
   * crediting a scenario to a factor that provably could not affect it. Confidence cannot change a
   * case where both candidates are user-stated, for instance, so a difference there would be noise.
   */
  measures: "confidence" | "typeWeight" | "temporal" | "relevance" | "chain";
}

export interface GraphCorpus {
  facts: GraphFact[];
  links: { from: number; to: number; kind: MemoryEdge["kind"]; weight?: number }[];
  queries: GraphQuery[];
}

const T0 = 1_700_000_000;

export function generateGraphCorpus(): GraphCorpus {
  const facts: GraphFact[] = [];
  const links: { from: number; to: number; kind: MemoryEdge["kind"]; weight?: number }[] = [];
  const queries: GraphQuery[] = [];

  const push = (fact: Omit<GraphFact, "session"> & { session?: string }) => {
    facts.push({ session: fact.session ?? "s1", ...fact });
    return facts.length - 1;
  };

  // ------------------------------------------------------------------ A: authority on a branch
  //
  // Two causes with EQUAL lexical pull on the question ("settlement p99 collapse" appears in both),
  // one asserted by the user and one inferred. v1 has no reason to prefer either, so it ties and the
  // id ordering wins -- and the inferred one is written first. Confidence is the only factor that can
  // break the tie, so this pair measures C and nothing else.
  const symptomA = push({
    content: "p99 headroom collapsed on the settlement cluster during the evening batch",
    topic: "settle",
    at: T0,
    authority: "USER_STATED",
    is_guardrail: false,
  });
  const causeInferredA = push({
    content: "the settlement p99 collapse was probably a cold page cache after the node recycle",
    topic: "settle",
    at: T0 + 60,
    authority: "AI_INFERRED",
    is_guardrail: false,
  });
  const causeStatedA = push({
    content: "the settlement p99 collapse was a maintenance job holding an exclusive table lock",
    topic: "settle",
    at: T0 + 60,
    authority: "USER_STATED",
    is_guardrail: false,
  });
  links.push({ from: symptomA, to: causeInferredA, kind: "CAUSED_BY" });
  links.push({ from: symptomA, to: causeStatedA, kind: "CAUSED_BY" });

  queries.push({
    text: "why did the settlement p99 headroom collapse",
    relevant: [causeStatedA],
    stale: [],
    kind: "branch",
    tests: "two causes with equal lexical pull; only evidence confidence can break the tie",
    measures: "confidence",
    preferAbove: [
      {
        preferred: causeStatedA,
        dispreferred: causeInferredA,
        reason: "a user-stated cause must outrank an equally reachable inferred one",
      },
    ],
  });

  // ------------------------------------------------------------------ B: type weight on a hub
  //
  // NEITHER success or shares vocabulary with the question, so both are reached purely by propagation
  // from the hub. That is required: if a successor is itself a seed, the seed magnitude decides and φ
  // cannot be observed. (The first version of this fixture made exactly that mistake and every
  // configuration tied.)
  //
  // With φ the scores are 1.5 against 1.4 and the requirement wins; with uniform types they are 1.0
  // against 1.4 and the similarity wins. So this pair measures φ specifically.
  const hubB = push({
    content: "the quarterly rollover checklist for the ledger service",
    topic: "rollover",
    at: T0,
    authority: "USER_STATED",
    is_guardrail: false,
  });
  const supportHeavyB = push({
    content: "the treasury feed reconciled without exception during the dry run",
    topic: "treasury",
    at: T0,
    authority: "AI_INFERRED",
    is_guardrail: false,
  });
  const constraintB = push({
    content: "a trial balance must be signed off by finance before any transfer proceeds",
    topic: "ledger",
    at: T0,
    authority: "USER_STATED",
    is_guardrail: true,
  });
  links.push({ from: hubB, to: supportHeavyB, kind: "SUPPORTS", weight: 1.4 });
  links.push({ from: hubB, to: constraintB, kind: "CONSTRAINED_BY", weight: 1.0 });

  queries.push({
    text: "quarterly rollover checklist ledger service",
    relevant: [constraintB],
    stale: [],
    kind: "constraint",
    tests: "a hard constraint at unit weight against a similarity at 1.4x; only the type weight puts the requirement first",
    preferAbove: [
      {
        preferred: constraintB,
        dispreferred: supportHeavyB,
        reason: "a requirement must outrank a similarity even when the similarity is more strongly reinforced",
      },
    ],
    /** The control for φ is uniform types, not the v1 matrix: φ is part of v1. */
    measures: "typeWeight",
  });

  // ------------------------------------------------------------------ C: temporal gate
  //
  // The hub has two successors. The EXPIRED one both matches the question better and carries a bigger
  // stored weight, so without temporal applicability it takes two thirds of the hub's mass and the
  // live answer is starved. With the gate on, the live branch takes all of it.
  const hubC = push({
    content: "where the reconciliation exports are deposited overnight",
    topic: "export",
    at: T0,
    authority: "USER_STATED",
    is_guardrail: false,
  });
  const exportExpiredC = push({
    content: "reconciliation exports land in the vault bucket under /vault/exports/",
    topic: "vault",
    at: T0 + 60,
    authority: "USER_STATED",
    valid_for: 1800,
    is_guardrail: false,
  });
  const exportLiveC = push({
    content: "reconciliation exports are streamed into the treasury lake under /lake/recon/",
    topic: "lake",
    at: T0 + 1860,
    authority: "USER_STATED",
    is_guardrail: false,
  });
  links.push({ from: hubC, to: exportExpiredC, kind: "SUPPORTS", weight: 1.8 });
  links.push({ from: hubC, to: exportLiveC, kind: "SUPPORTS", weight: 1.0 });
  links.push({ from: exportExpiredC, to: exportLiveC, kind: "REPLACED_BY" });

  queries.push({
    text: "reconciliation exports vault bucket overnight",
    relevant: [exportLiveC],
    stale: [exportExpiredC],
    kind: "deadbranch",
    tests: "the expired branch carries more weight; the temporal gate must starve it and lift the live branch",
    measures: "temporal",
    preferAbove: [
      {
        preferred: exportLiveC,
        dispreferred: exportExpiredC,
        reason: "a live fact must outrank an expired branch that would otherwise absorb the hub's mass",
      },
    ],
  });

  // ------------------------------------------------------------------ D: relevance on a hub
  //
  // Four equal-weight branches; exactly one continues the question's own subject. Without a
  // relevance term the branch the query actually reached is outvoted three to one.
  const hubD = push({
    content: "the on-call rotation notes for the fraud scoring service",
    topic: "oncall",
    at: T0,
    authority: "USER_STATED",
    is_guardrail: false,
  });
  const relevantD = push({
    content: "paging escalated to the second tier because the reviewer queue backed up",
    topic: "queue",
    at: T0 + 60,
    authority: "AI_INFERRED",
    is_guardrail: false,
  });
  const calendarD = ["the rotation calendar was updated for the summer holidays", "the rotation calendar lists engineers across three regions"];
  const calendarIndices: number[] = [];
  for (const label of calendarD) {
    const index = push({
      content: label,
      topic: "calendar",
      at: T0 + 60,
      authority: "AI_INFERRED",
      is_guardrail: false,
    });
    calendarIndices.push(index);
    links.push({ from: hubD, to: index, kind: "SUPPORTS", weight: 1.0 });
  }
  links.push({ from: hubD, to: relevantD, kind: "SUPPORTS", weight: 1.0 });

  queries.push({
    text: "on-call rotation paging escalated reviewer queue",
    relevant: [relevantD],
    stale: [],
    kind: "relevance",
    tests: "one branch the question reached against two it did not, all at equal weight",
    measures: "relevance",
    preferAbove: calendarIndices.map((index) => ({
      preferred: relevantD,
      dispreferred: index,
      reason: "the branch the query reached must outrank unrelated siblings of equal weight",
    })),
  });

  // ------------------------------------------------------------------ E: multi-hop chain
  //
  // Three hops, no shared vocabulary between the question and the answer. This must survive every
  // configuration: a factor that breaks a plain causal walk is not worth having.
  const symptomE = push({
    content: "the dispute intake form silently dropped submissions",
    topic: "intake",
    at: T0,
    authority: "USER_STATED",
    is_guardrail: false,
  });
  const midE = push({
    content: "the form validator rejected any payload with a nested consent block",
    topic: "validator",
    at: T0 + 60,
    authority: "AI_INFERRED",
    is_guardrail: false,
  });
  const rootE = push({
    content: "an unannounced schema change renamed the consent field to consent_record",
    topic: "schema",
    at: T0 + 120,
    authority: "USER_STATED",
    is_guardrail: false,
  });
  links.push({ from: symptomE, to: midE, kind: "CAUSED_BY" });
  links.push({ from: midE, to: rootE, kind: "CAUSED_BY" });

  queries.push({
    text: "dispute intake form dropped submissions",
    relevant: [rootE],
    stale: [],
    kind: "chain",
    tests: "a three-hop causal chain must still reach the root cause in every configuration",
    measures: "chain",
    // No ordering preference is claimed here, and that is deliberate rather than an omission. The
    // symptom is the direct lexical match, so it ranks first by design: a query naming a symptom is
    // asking "why", and the symptom's own text is the best evidence that it happened. What must hold
    // is REACHABILITY -- the root cause is inside the returned window -- which the recall columns
    // report. Asserting root-above-symptom here would have been an assertion about a behaviour the
    // engine never claimed, and a factor would have been graded on satisfying it.
    preferAbove: [],
  });

  return { facts, links, queries };
}

/** Epoch for this corpus, so callers set the solver clock consistently. */
export const GRAPH_CORPUS_EPOCH = T0;
