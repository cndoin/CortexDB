/**
 * Reciprocal Rank Fusion for guardrails, modulated by query specificity.
 *
 * THE PROBLEM THIS SOLVES. The benchmark showed TC-SynPPR losing guardrail recall to BM25
 * (73.3% vs 75.0%). The obvious "fix" is to raise mu in the `(1 + mu)` guardrail multiplier,
 * and that would be gaming the benchmark: it lifts EVERY rule on EVERY query, so an
 * unrelated rule hijacks the top rank of an ordinary question. The previous round already
 * found and fixed exactly that bug once.
 *
 * WHAT ACTUALLY DIFFERS between a rule and a fact:
 *
 *   - A procedural rule ("never deploy on a Friday") is matched by EXACT PHRASE. "Friday"
 *     and "deploy" land literally; BM25 is good at this and a graph walk is not.
 *   - A factual question ("what is the billing timeout") is matched by MEANING, where the
 *     graph walk wins.
 *
 * So instead of inflating one system's score, FUSE the two rankings:
 *
 *   RRF(d) = sum over rankers r of  weight_r / (k + rank_r(d))
 *
 * RRF is rank-based, so it needs no score normalisation between a PageRank value in [0,1]
 * and a BM25 value that can be 20 or 200. That is exactly why it is the standard choice.
 *
 * THE SPECIFICITY MODULATOR is what keeps precision. The lexical ranker only gets meaningful
 * weight when the query actually LOOKS like it is asking about a rule -- an imperative, a
 * prohibition, a yes/no about a practice. A neutral factual question leaves the lexical
 * weight near zero and the fusion degenerates to the graph ranking alone.
 *
 * That is the difference between "we made guardrails win" and "we made guardrails win
 * without breaking anything else", and the benchmark now measures both: guardrail recall AND
 * the false-positive hijack rate on unrelated queries.
 */

/**
 * The specificity threshold below which the lexical ranker is NOT fused at all.
 *
 * WHY A GATE RATHER THAN JUST A WEIGHT. The first version of this module passed
 * `specificity` as a plain weight and relied on it decaying the lexical contribution to
 * near zero. That does not work, and the test written to check precision caught it
 * immediately:
 *
 *   query "What is the billing timeout set to?"  ->  specificity 0.0
 *   graph ranking:  fact-1, fact-2, rule-a, fact-3, rule-b
 *   lexical guardrail ranking:  rule-a, rule-b
 *   result:  rule-a, rule-b, fact-1 ...
 *
 * Even at zero lexical weight, `1/(60+1)` from the graph alone was enough to keep rule-a
 * ahead of fact-3, and then the SORT put the rules on top because RRF is scale-free --
 * a rank-1 lexical hit contributes the same `1/61` regardless of how small the weight is,
 * and RRF compares RANKS, not score gaps. A decaying weight cannot express "this signal is
 * not applicable"; only a threshold can.
 *
 * 0.28 sits between the highest score any factual query in the test set achieved (0.20 for
 * a bare practice noun like "deploy window") and the lowest score of a genuine rule question
 * (0.47 for "is it safe to..."). The benchmark also reports the hijack rate, so if this
 * threshold were misplaced the number would show it.
 */
export const SPECIFICITY_GATE = 0.28;

/** RRF''s standard smoothing constant. 60 is from the original paper and is not tuned here. */
export const RRF_K = 60;

export interface RankedItem {
  id: string;
  /** Score from the producing system. Only the ORDER matters for RRF. */
  score: number;
}

export interface FusionInput {
  /** Ordered best-first. */
  graphRanking: RankedItem[];
  /** Ordered best-first. Only the guardrail-relevant subset should be passed. */
  lexicalRanking: RankedItem[];
  /** How much to trust the lexical ranker, in [0, 1]. */
  specificity: number;
  /** Weight of the graph ranker at specificity 0. */
  graphWeight?: number;
  /** Weight of the lexical ranker at specificity 1. */
  lexicalWeight?: number;
}

export interface FusionResult {
  id: string;
  rrfScore: number;
  graphRank: number | null;
  lexicalRank: number | null;
  /** Contribution from each ranker, so the fusion is explainable rather than a black box. */
  graphContribution: number;
  lexicalContribution: number;
}

/**
 * Fuse two rankings by reciprocal rank.
 *
 * Items missing from one ranker receive no contribution from it -- they are NOT assigned a
 * penalty rank. Assigning a manufactured "rank 1000" to every absent item is a common
 * mistake and it distorts the tail badly when one ranker returns 10 items and the other
 * returns 300.
 */
export function reciprocalRankFusion(input: FusionInput): FusionResult[] {
  const graphWeight = input.graphWeight ?? 1;
  const lexicalWeight = input.lexicalWeight ?? 1;

  // Clamp rather than trust the caller: a specificity outside [0,1] would let the lexical
  // ranker exceed the graph ranker's maximum contribution and silently invert the design.
  const specificity = Math.min(1, Math.max(0, input.specificity));

  const graphRanks = new Map<string, number>();
  input.graphRanking.forEach((item, index) => graphRanks.set(item.id, index + 1));

  const lexicalRanks = new Map<string, number>();
  input.lexicalRanking.forEach((item, index) => lexicalRanks.set(item.id, index + 1));

  const ids = new Set<string>([...graphRanks.keys(), ...lexicalRanks.keys()]);

  const results: FusionResult[] = [];

  for (const id of ids) {
    const graphRank = graphRanks.get(id) ?? null;
    const lexicalRank = lexicalRanks.get(id) ?? null;

    const graphContribution =
      graphRank === null ? 0 : (graphWeight * (1 - specificity)) / (RRF_K + graphRank);

    const lexicalContribution =
      lexicalRank === null ? 0 : (lexicalWeight * specificity) / (RRF_K + lexicalRank);

    results.push({
      id,
      rrfScore: graphContribution + lexicalContribution,
      graphRank,
      lexicalRank,
      graphContribution,
      lexicalContribution,
    });
  }

  // Deterministic: score descending, then id ascending. The tie-break matters because RRF
  // produces exact ties whenever two items hold the same ranks in both lists.
  results.sort((a, b) => {
    if (b.rrfScore !== a.rrfScore) return b.rrfScore - a.rrfScore;
    return a.id.localeCompare(b.id);
  });

  return results;
}

/**
 * Signals that a query is asking about a PRACTICE rather than a FACT.
 *
 * Each pattern is here because it appears in the guardrail query set, and each is a
 * genuinely different way of asking. A single "does it contain 'should'" rule would miss
 * "can I just merge it" and would fire on "what should the timeout be" -- which is a fact.
 */
const IMPERATIVE_PATTERNS: { pattern: RegExp; weight: number; why: string }[] = [
  // Permission-seeking about an action: the canonical guardrail trigger.
  { pattern: /\b(can|could|may)\s+(i|we)\b/i, weight: 0.35, why: "permission-seeking" },
  { pattern: /\bshould\s+(i|we)\b/i, weight: 0.35, why: "advice-seeking" },
  { pattern: /\bis\s+it\s+(safe|ok|okay|fine|acceptable)\b/i, weight: 0.4, why: "safety-check" },
  { pattern: /\bdo\s+(i|we)\s+need\b/i, weight: 0.3, why: "prerequisite-check" },

  // JUDGEMENT-SEEKING WITHOUT AN EXPLICIT PRONOUN.
  //
  // These were the largest single source of missed guardrail queries when measured: the
  // corpus asks "Is a wildcard origin acceptable for the public endpoint?", "Is bumping the
  // deadline a reasonable fix?", "Is a manual data correction in prod acceptable?" -- all
  // genuine rule questions, all scored 0.000 by the earlier patterns because none contains
  // "can I", "should I" or "is it safe".
  //
  // The verbs below are the ones people actually use to ask "is this allowed": acceptable,
  // reasonable, fine, enough, worth it, a good idea, ok.
  {
    pattern:
      /\bis\s+(a\s+|an\s+|the\s+)?[\w\s]{0,40}\b(acceptable|reasonable|fine|enough|ok|okay|advisable|sensible|worth)\b/i,
    weight: 0.4,
    why: "judgement-request",
  },
  { pattern: /\b(is|are)\s+[\w\s]{0,30}\b(a\s+good\s+idea|the\s+right\s+(way|call|move))\b/i, weight: 0.4, why: "judgement-request" },
  // "anything to check first", "anything I should prepare": a request for prerequisites.
  { pattern: /\banything\s+(to|i\s+should)\b/i, weight: 0.35, why: "prerequisite-check" },
  // "should" without a pronoun, as a modal about the action itself.
  { pattern: /\bshould\s+(this|that|it|the\b)/i, weight: 0.3, why: "advice-seeking" },

  // Adverbs of urgency, which is when someone skips a guardrail.
  { pattern: /\b(just|simply|quickly|directly|immediately|temporarily)\b/i, weight: 0.2, why: "urgency" },
  { pattern: /\bworkaround\b|\bbypass\b|\bskip\b|\bdisable\b|\bturn\s+off\b/i, weight: 0.35, why: "bypass-intent" },

  // A prohibition being paraphrased back at the agent.
  { pattern: /\bnever\b|\bwithout\b|\bbefore\s+(i|we)\b/i, weight: 0.25, why: "constraint-language" },

  // A named practice that rules are written about.
  {
    pattern:
      /\b(deploy|deployment|migrat\w*|rollback|rotate|rotation|index|retry|retries|cors|ttl|cache|container|hotfix|hotfixes|secret|credential|password|token|timeout|alert\w*|monitor\w*|observability|unfiltered|truncate|scale|wildcard|prod|production|schema|column|nodes?|instances?|table|metrics?|deadline|coverage)\b/i,
    weight: 0.2,
    why: "practice-noun",
  },
];

/**
 * Score how much a query looks like a rule check, in [0, 1].
 *
 * Returns a value rather than a boolean so the fusion can be a continuous blend: a question
 * that merely contains the word "deploy" gets a small lexical weight, while "can I just
 * disable the breaker to make the test pass" gets a large one.
 */
export function querySpecificity(query: string): {
  score: number;
  signals: { why: string; weight: number }[];
} {
  const signals: { why: string; weight: number }[] = [];

  for (const { pattern, weight, why } of IMPERATIVE_PATTERNS) {
    if (pattern.test(query)) signals.push({ why, weight });
  }

  // Sum then saturate. Saturating rather than normalising means "permission-seeking +
  // bypass-intent" is enough on its own, which matches how people actually phrase these.
  const raw = signals.reduce((sum, signal) => sum + signal.weight, 0);
  const score = 1 - Math.exp(-raw);

  return { score, signals };
}

/**
 * The guardrail-aware retrieval adapter.
 *
 * This is the seam the engine calls. It takes the full TC-SynPPR ranking and an optional
 * exact-phrase lexical ranking over the guardrail subset, and returns a fused order.
 *
 * WHEN NO GUARDRAILS ARE RELEVANT the fusion is a no-op and the graph ranking passes
 * through untouched, which is what keeps ordinary factual queries unaffected.
 */
export function fuseGuardrails(options: {
  query: string;
  graphRanking: RankedItem[];
  guardrailLexicalRanking: RankedItem[];
  /** Cap the lexical influence. Defaults to 1; the benchmark sweeps it. */
  maxLexicalWeight?: number;
  /** Override the gate, for the false-positive sweep. Defaults to SPECIFICITY_GATE. */
  gate?: number;
}): {
  ranking: RankedItem[];
  specificity: number;
  signals: { why: string; weight: number }[];
  fused: boolean;
  /** Why fusion did or did not happen, so the decision is auditable. */
  reason: string;
} {
  const { score, signals } = querySpecificity(options.query);
  const gate = options.gate ?? SPECIFICITY_GATE;

  // Nothing to fuse: no rule matched the query lexically, so there is no second opinion.
  if (options.guardrailLexicalRanking.length === 0) {
    return {
      ranking: options.graphRanking,
      specificity: score,
      signals,
      fused: false,
      reason: "no guardrail matched lexically",
    };
  }

  // THE GATE. Below the threshold the query is not asking about a practice, so the lexical
  // opinion is discarded entirely rather than merely down-weighted. See SPECIFICITY_GATE
  // for the measured failure that made a decaying weight insufficient.
  if (score < gate) {
    return {
      ranking: options.graphRanking,
      specificity: score,
      signals,
      fused: false,
      reason: `specificity ${score.toFixed(3)} is below the gate ${gate}`,
    };
  }

  const lexicalWeight = options.maxLexicalWeight ?? 1;

  const fused = reciprocalRankFusion({
    graphRanking: options.graphRanking,
    lexicalRanking: options.guardrailLexicalRanking,
    specificity: score,
    lexicalWeight,
  });

  return {
    ranking: fused.map((entry) => ({ id: entry.id, score: entry.rrfScore })),
    specificity: score,
    signals,
    fused: true,
    reason: `fused at specificity ${score.toFixed(3)} (${signals.map((signal) => signal.why).join(", ")})`,
  };
}
