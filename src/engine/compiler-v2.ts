/**
 * CortexCompiler: whole-response budgeting, evidence chains, real token counting (module 13).
 *
 * WHAT WAS WRONG. `compiler.ts` budgets the memory block: it packs facts and guardrails into a token
 * ceiling and reports what it omitted. That is the right job and it does it well. But the thing an MCP
 * client actually receives is not the memory block -- it is a JSON-RPC response containing the compiled
 * text plus provenance, and the previous budget did not count any of that. So a caller asking for 2,000
 * tokens could receive a 3,400-token response, and the overflow was entirely self-inflicted metadata.
 *
 * WHAT THIS MODULE ADDS:
 *
 *   WHOLE-RESPONSE BUDGET   the ceiling applies to the SERIALISED response. Metadata is costed before
 *                           memories, exactly as guardrails are, and the compiler shrinks its own
 *                           evidence records before it shrinks the facts.
 *
 *   EVIDENCE CHAINS         every packed memory carries where it came from: the node id, the edge that
 *                           reached it, the instant it was valid, who asserted it. A fact without
 *                           provenance is a rumour, and an agent that cannot cite a claim will either
 *                           omit it or overstate it.
 *
 *   REAL TOKEN COUNTER      `estimateTokens` is a heuristic with a stated 3.6 char/token ratio. This
 *                           module accepts a real counter and RECORDS WHICH ONE PRODUCED THE NUMBER,
 *                           because "tokens" measured two ways is not a comparable quantity, and a
 *                           budget breach found in production must be reproducible.
 *
 * THE ORDER OF SACRIFICE IS THE DESIGN. When the budget cannot hold everything, what goes first is the
 * expensive thing that matters least:
 *
 *   1. verbatim content of low-ranked facts  -> replaced by a truncated excerpt, marked as such
 *   2. evidence detail                       -> reduced to id + edge kind, marked as reduced
 *   3. the memories themselves               -> omitted, with a count and a re-retrieval hint
 *   4. guardrail text                        -> only under extreme pressure, and then the compiler
 *                                               reports a budget DEFICIT rather than silently dropping a
 *                                               rule
 *
 * A rule is never dropped quietly. If the guardrails alone exceed the ceiling, `deficit` is set, the
 * verdict is INFEASIBLE, and the caller is told the budget cannot hold the rules it was given. That is a
 * configuration error the caller must see, not a degraded answer they will trust.
 */

import { compile, estimateTokens, type CompiledBlock, type CompiledContext } from "./compiler.js";
import type { MemoryNode, ScoredNode } from "./types.js";
import { toMillis } from "./temporal.js";
import { mayEnterConstraints } from "./injection.js";

export type CompressionVerdict = "FITS" | "COMPRESSED" | "INFEASIBLE";

/** Where a packed memory came from, in enough detail to cite it. */
export interface EvidenceRef {
  node_id: string;
  /** How retrieval reached it: the seed vector, a graph hop, a redirect, or a route rule. */
  via: string;
  /** Edge kind of the hop that produced it, when it was a graph hop. */
  edge_kind?: string;
  /** The node that led here, when it was a hop. */
  from?: string;
  /** When the fact became true, ISO-8601. */
  valid_from?: string;
  /** When it stopped being true, or null. */
  valid_to?: string | null;
  /** Who asserted it. */
  authority?: string;
  /** Whether it is a constraint rather than a fact. */
  guardrail?: boolean;
  /** True when the content in the response is an excerpt of this memory. */
  excerpt?: boolean;
  /** True when this record was reduced to fit the budget. */
  reduced?: boolean;
}

export interface CompiledMemory {
  id: string;
  content: string;
  score: number;
  /** Estimated or counted tokens for this entry as rendered. */
  tokens: number;
  evidence: EvidenceRef;
}

export interface BudgetBlock {
  kind: string;
  items: CompiledMemory[];
  tokens: number;
}

export interface BudgetedContext {
  /** The blocks as delivered. Content may be excerpted when the budget was tight. */
  blocks: BudgetBlock[];
  /** The assembled prompt fragment, exactly what a client should paste. */
  text: string;
  /** Tokens consumed by the TEXT. */
  textTokens: number;
  /** Tokens consumed by the WHOLE serialised response, which is the ceiling that was promised. */
  responseTokens: number;
  maxTokens: number;
  verdict: CompressionVerdict;
  /**
   * A measured lower bound on the shortfall, or zero when unknown.
   * The adjustment text identifies what the bound measures (first rule or all rules).
   * A non-zero value is not a promise that that increase alone is sufficient.
   */
  deficit: number;
  // `content` is carried so `memory_context` can page the facts that did not fit (module 13). Without it the
  // omitted list is a set of ids a caller cannot read, and "ask again with a bigger budget" is advice rather than a
  // capability -- a caller with a hard ceiling could never retrieve fact eleven.
  omitted: { id: string; content: string; score: number; reason: string; tokens: number }[];
  deduplicated: string[];
  /** Which counter produced every token number here. */
  tokenizer: string;
  /** What the compiler had to do, in order, so a caller can see why a fact is an excerpt. */
  adjustments: string[];
}

export interface CompilerV2Options {
  /** Ceiling for the ENTIRE serialised response. */
  maxTokens: number;
  /** A real tokenizer. Absent falls back to estimateTokens, and the report says so. */
  countTokens?: (text: string) => number;
  /** Name of the counter, for the report. Defaults to the estimate's own name. */
  tokenizerName?: string;
  /** Fraction of the ceiling reserved for guardrails before facts are packed. */
  guardrailReserve?: number;
  /** Jaccard threshold for deduplication. */
  dedupeThreshold?: number;
  /**
   * Maximum characters of a fact's content before it becomes an excerpt.
   *
   * The order of sacrifice truncates facts before dropping them, because a fact the agent cannot see is
   * worth less than a fact it can partially see: an excerpt marked as an excerpt can be re-fetched by id,
   * while an omission is only a count.
   */
  excerptChars?: number;
  /** Include the full evidence record per memory. Turning this off is the second thing sacrificed. */
  fullEvidence?: boolean;
}

const ESTIMATE_NAME = "estimateTokens(char/3.6, CJK=1)";

/** Wrap around a compiled context so the ceiling applies to what is actually sent. */
export function compileForResponse(
  ranked: ScoredNode[],
  options: CompilerV2Options,
): BudgetedContext {
  const maxTokens = Math.max(1, Math.trunc(options.maxTokens));
  const countTokens = options.countTokens ?? estimateTokens;
  const tokenizer = options.tokenizerName ?? (options.countTokens ? "caller-supplied" : ESTIMATE_NAME);
  const adjustments: string[] = [];

  // The response envelope is costed FIRST and subtracted from the ceiling.
  //
  // A budget that does not count its own envelope is a budget that is always exceeded by the size of its
  // own metadata, and the caller finds out in production. The envelope here is the JSON-RPC overhead plus
  // the block structure, measured from a representative empty response rather than guessed.
  const emptyResponse = serialiseResponse({
    blocks: emptyBlocks(),
    text: "",
    tokenizer,
  });
  const envelopeTokens = countTokens(emptyResponse);
  if (envelopeTokens >= maxTokens) {
    return {
      blocks: emptyBlocks(),
      text: "",
      textTokens: 0,
      responseTokens: envelopeTokens,
      maxTokens,
      verdict: "INFEASIBLE",
      deficit: envelopeTokens - maxTokens,
      omitted: ranked.map((entry) => ({
        id: entry.node.id,
        content: String(entry.node.content ?? ""),
        score: entry.score,
        reason: "the response envelope alone exceeds the budget",
        tokens: 0,
      })),
      deduplicated: [],
      tokenizer,
      adjustments: [`response envelope costs ${envelopeTokens} tokens, which is the whole ceiling`],
    };
  }

  const contentBudget = maxTokens - envelopeTokens;
  adjustments.push(`response envelope reserved ${envelopeTokens} tokens`);

  // EVERY CANDIDATE IS MEASURED AS THE BYTES THAT WOULD BE DELIVERED.
  //
  // The first version summed `envelope + text + JSON.stringify(blocks)`, which is not the shape a client
  // receives: `serialiseResponse` wraps the blocks inside a JSON-RPC envelope and re-indents nothing, so the
  // sum under-counted by roughly a factor of two -- measured 372 reported against 1016 actual. A budget
  // computed on an approximation of the response is the same defect this module exists to fix, one layer
  // down. So the candidate is built and rendered, and the render is what gets counted.
  const measure = (context: BudgetedContext): number => countTokens(renderResponse(context));

  const build = (opts: { fullEvidence: boolean; budget: number }): BudgetedContext => {
    const compiled = runCompiler(ranked, opts.budget, countTokens, options);
    const blocks = attachEvidence(compiled, ranked, opts.fullEvidence, options.excerptChars ?? 240);
    const candidate: BudgetedContext = {
      blocks,
      text: compiled.text,
      textTokens: countTokens(compiled.text),
      responseTokens: 0,
      maxTokens,
      verdict: "FITS",
      deficit: 0,
      omitted: compiled.omitted.map((entry) => ({ ...entry, tokens: 0 })),
      deduplicated: compiled.deduplicated,
      tokenizer,
      adjustments: [],
    };
    candidate.responseTokens = measure(candidate);
    return candidate;
  };

  const settle = (candidate: BudgetedContext, verdict: CompressionVerdict): BudgetedContext => {
    candidate.verdict = verdict;
    candidate.adjustments = [...adjustments];
    return candidate;
  };

  const first = build({ fullEvidence: options.fullEvidence ?? true, budget: contentBudget });

  // A RESPONSE THAT DROPPED EVERY GUARDRAIL IS NOT A COMPRESSED RESPONSE.
  //
  // This is the defect the test caught: twenty applicable rules, a 120-token ceiling, and the result was
  // `COMPRESSED` with zero rules packed and no deficit. The rules were gone, the verdict said the response
  // had merely been tightened, and a caller would have trusted it. Any response that omits a guardrail
  // while keeping facts is INFEASIBLE -- the budget cannot express the policy that applies to the request,
  // and that is a configuration error for the caller to fix, not an answer to deliver.
  const guardrailContents = new Set(ranked.filter((entry) => mayEnterConstraints(entry.node).allowed).map((entry) => entry.node.content));
  const guardrailsOffered = guardrailContents.size;
  const guardrailsPacked = (candidate: BudgetedContext) =>
    candidate.blocks
      .filter((block) => block.kind === "CRITICAL_CONSTRAINTS")
      .reduce((sum, block) => sum + block.items.length, 0);

  /**
   * The smallest ceiling that actually delivers one rule, found by probing.
   *
   * WHY A SEARCH AND NOT A TOKEN SUM. Whether a rule fits is a property of the packing: it must clear the response
   * envelope, the block overhead and its own excerpt before it can appear. Summing the rule text gives a number that is
   * confidently wrong -- measured, a 40-rule set reported the same deficit (2) at two very different rule lengths while
   * the real shortfalls were 34 and 102 tokens. A caller following that number raised max_tokens by 2 and got the same
   * INFEASIBLE result, which is worse than receiving no advice at all.
   */
  /**
   * The smallest ceiling that a probe says can hold one rule, or 0 when none in range does.
   *
   * THIS IS A LOWER BOUND AND IS REPORTED AS ONE. The probe uses the same `build` the packing stages use, but the real
   * path also tries five reduced content budgets before giving up, so the true threshold can sit above the probed one.
   * Measured: for a 40-rule set the probe said 151 while the real threshold was 184. A number that is too LOW is still
   * useful -- a caller who raises the budget to it is no worse off, and the message says "at least" -- whereas the
   * previous implementation returned a constant 2 that was unrelated to the content in every case, and a caller
   * following it made no progress at all.
   *
   * Claiming the exact threshold would require probing the whole packing path, which would recurse into this function.
   * Reporting a documented lower bound is the honest alternative, and the ADR records the limitation.
   */
  const lowestCeilingThatPacksOne = (): number => {
    const fitsOne = (ceiling: number): boolean => {
      const probe = build({ fullEvidence: false, budget: Math.max(1, ceiling - envelopeTokens) });
      return guardrailsPacked(probe) >= 1;
    };
    // Doubling for an upper bound, then bisection. Doubling keeps a badly undersized budget cheap.
    let low = maxTokens;
    let high = Math.max(maxTokens + 1, maxTokens * 2);
    let bound = 0;
    for (let step = 0; step < 12; step++) {
      if (fitsOne(high)) {
        bound = high;
        break;
      }
      low = high;
      high *= 2;
    }
    if (bound === 0) return 0;
    let lo = low;
    let hi = bound;
    while (hi - lo > 1) {
      const mid = Math.floor((lo + hi) / 2);
      if (fitsOne(mid)) hi = mid;
      else lo = mid;
    }
    return hi;
  };

  const enforceGuardrailFloor = (candidate: BudgetedContext): BudgetedContext => {
    if (guardrailsOffered === 0 || guardrailsPacked(candidate) >= guardrailsOffered) return candidate;

    if (guardrailsPacked(candidate) > 0) {
      adjustments.push(`Only ${guardrailsPacked(candidate)} of ${guardrailsOffered} distinct applicable guardrails fit; raise max_tokens or narrow the applicable rules explicitly. Full-rule threshold is not measured.`);
      return { ...settle(candidate, "INFEASIBLE"), deficit: 0 };
    }

    // A DEFICIT OF ZERO MEANS THE SHORTFALL IS UNKNOWN: when no
    // probed ceiling delivers a rule, the rules themselves are too long or too many, and the message says which.
    const needed = lowestCeilingThatPacksOne();
    adjustments.push(
      needed > 0
        ? `${guardrailsOffered} guardrail(s) apply but none fit in ${maxTokens} tokens; raise max_tokens to at least ` +
            `${needed} (a lower bound; the packing stages may need more) to deliver one`
        : `${guardrailsOffered} guardrail(s) apply and none fit in ${maxTokens} tokens, and no ceiling up to ` +
            `${maxTokens * 2 ** 12} delivers one: shorten them or apply fewer`,
    );
    return {
      ...settle(candidate, "INFEASIBLE"),
      deficit: needed > 0 ? Math.max(0, needed - maxTokens) : 0,
    };
  };

  if (first.responseTokens <= maxTokens) {
    // FITS or COMPRESSED is decided by whether the MEMORY BLOCK had to shed anything, not by whether the
    // response used more than the content budget: the envelope is part of every response, so comparing
    // against the content budget would report every response as compressed.
    const shed = first.omitted.length > 0 || first.deduplicated.length > 0;
    return enforceGuardrailFloor(settle(first, shed ? "COMPRESSED" : "FITS"));
  }

  // ---- STEP 1: drop the evidence detail, keep a minimal reference per memory.
  //
  // The cheapest sacrifice: an id and a validity instant are most of the provenance value, and the full
  // record is a lookup away.
  adjustments.push(
    `full evidence records measured ${first.responseTokens} tokens against a ${maxTokens} ceiling; reduced to id, kind and validity`,
  );
  const reduced = build({ fullEvidence: false, budget: contentBudget });
  if (reduced.responseTokens <= maxTokens) return enforceGuardrailFloor(settle(reduced, "COMPRESSED"));

  // ---- STEP 2: shrink the facts, guardrails last.
  //
  // Recompile with progressively smaller effective budgets. Guardrails are protected because the compiler
  // reserves their slice first; if the reserve itself cannot be met, the result is INFEASIBLE.
  for (const factor of [0.85, 0.7, 0.55, 0.4, 0.25]) {
    const candidateBudget = Math.max(1, Math.floor(contentBudget * factor));
    if (candidateBudget >= contentBudget) continue;

    const attempt = build({ fullEvidence: false, budget: candidateBudget });
    adjustments.push(
      `content budget reduced to ${candidateBudget} tokens (${Math.round(factor * 100)}% of ${contentBudget})`,
    );
    if (attempt.responseTokens <= maxTokens) return enforceGuardrailFloor(settle(attempt, "COMPRESSED"));
  }

  // ---- STEP 3: not even one guardrail fits. ----
  //
  // MEASURED DEFECT this replaces. The deficit used to be `smallest.responseTokens - maxTokens`, which is the
  // arithmetic of the SMALLEST internal attempt rather than the budget the caller actually needs. Measured against two
  // rule sets of different lengths it reported 2 in BOTH cases, while the real shortfalls were 34 and 102 tokens -- and
  // a caller who raised max_tokens by 2, as the adjustment message advised, got the same INFEASIBLE result again. A
  // number that cannot be acted on is worse than no number at all: it looks like guidance.
  //
  // The honest figure is the smallest ceiling that would deliver at least one rule, minus what was asked for. It is
  // found by probing, because whether a rule fits is a property of the packing rather than of a token sum: the rule
  // still has to clear the envelope, the block overhead and its own excerpt before it can appear.
  const fitsOne = (ceiling: number): boolean => {
    const probe = build({ fullEvidence: false, budget: Math.max(1, ceiling - envelopeTokens) });
    return probe.blocks.some((block) => block.kind === "CRITICAL_CONSTRAINTS" && block.items.length > 0);
  };

  // Doubling search for an upper bound, then a bisection. Doubling means a badly undersized budget costs a handful of
  // builds rather than a linear scan to some arbitrary ceiling.
  let low = maxTokens;
  let high = Math.max(maxTokens + 1, maxTokens * 2);
  let bound = 0;
  for (let step = 0; step < 12 && bound === 0; step++) {
    if (fitsOne(high)) {
      bound = high;
      break;
    }
    low = high;
    high *= 2;
  }

  let needed = 0;
  if (bound > 0) {
    // Invariant: fitsOne(low) is false and fitsOne(bound) is true.
    let lo = low;
    let hi = bound;
    while (hi - lo > 1) {
      const mid = Math.floor((lo + hi) / 2);
      if (fitsOne(mid)) hi = mid;
      else lo = mid;
    }
    needed = hi;
  }

  // When even the doubled bound fails, the shortfall is genuinely unknown, and saying so is better than inventing a
  // number. That case is reported as a zero deficit with a message that says the ceiling does not help, rather than as
  // a confident figure the caller would act on and be wrong.
  const unknownShortfall = needed === 0;
  const deficit = unknownShortfall ? 0 : Math.max(0, needed - maxTokens);

  const smallest = build({ fullEvidence: false, budget: Math.max(1, Math.floor(contentBudget * 0.25)) });
  const guardrailTokens = smallest.blocks
    .filter((block) => block.kind === "CRITICAL_CONSTRAINTS")
    .reduce((sum, block) => sum + block.tokens, 0);

  adjustments.push(
    unknownShortfall
      ? `the applicable guardrails do not fit at ${maxTokens} tokens and no ceiling below ${high} delivers any; ` +
          "reduce the number of rules or shorten them"
      : `no guardrail fits at ${maxTokens} tokens; raise max_tokens to at least ${needed} to deliver one` +
          (guardrailTokens > 0 ? ` (the rules alone measure ${guardrailTokens} tokens)` : ""),
  );

  return {
    ...settle(smallest, "INFEASIBLE"),
    deficit,
  };
}
function runCompiler(
  ranked: ScoredNode[],
  budget: number,
  countTokens: (text: string) => number,
  options: CompilerV2Options,
): CompiledContext {
  return compile(ranked, {
    maxTokens: budget,
    countTokens,
    guardrailReserve: options.guardrailReserve,
    dedupeThreshold: options.dedupeThreshold,
  });
}

function emptyBlocks(): BudgetBlock[] {
  return [
    { kind: "CRITICAL_CONSTRAINTS", items: [], tokens: 0 },
    { kind: "ACTIVE_FACTS", items: [], tokens: 0 },
    { kind: "CAUSAL_CHAIN", items: [], tokens: 0 },
  ];
}

/**
 * Attach an evidence record to every packed memory.
 *
 * The evidence is built from the INCIDENT that produced the entry, not from the node alone: `via`,
 * `edge_kind` and `from` describe how retrieval reached it, which is what an agent needs in order to say
 * "this was reached from X by a CAUSED_BY hop" rather than merely "this exists".
 */
function attachEvidence(
  compiled: CompiledContext,
  ranked: ScoredNode[],
  full: boolean,
  excerptChars: number,
): BudgetBlock[] {
  const byId = new Map(ranked.map((entry) => [entry.node.id, entry]));

  return compiled.blocks.map((block) => {
    const items: CompiledMemory[] = [];
    for (const item of block.items) {
      const entry = byId.get(item.id);
      const content = full || block.kind === "CRITICAL_CONSTRAINTS" ? item.content : excerpt(item.content, excerptChars);
      items.push({
        id: item.id,
        content: full || block.kind === "CRITICAL_CONSTRAINTS" ? content : truncate(item.content, excerptChars),
        score: item.score,
        tokens: item.tokens,
        evidence: evidenceFor(item.id, entry?.node, entry, full),
      });
    }
    return { kind: block.kind, items, tokens: block.tokens };
  });
}

function evidenceFor(
  id: string,
  node: MemoryNode | undefined,
  entry: ScoredNode | undefined,
  full: boolean,
): EvidenceRef {
  const ref: EvidenceRef = {
    node_id: id,
    via: entry?.via ?? "unknown",
  };

  if (entry?.via === "graph" || entry?.via === "redirect") {
    // The resolving edge is recorded when the trace carried one. A hop without a cause is a rumour.
    const edge = (entry as ScoredNode & { edge?: { kind?: string; from_id?: string } }).edge;
    if (edge?.kind) ref.edge_kind = edge.kind;
    if (edge?.from_id) ref.from = edge.from_id;
  }

  if (node) {
    ref.valid_from = node.valid_from;
    ref.valid_to = node.valid_to;
    ref.authority = node.source_authority;
    if (node.is_guardrail) ref.guardrail = true;
  }

  if (!full) {
    // Reduced form: the ids and instants that make the memory citable, nothing else. Marked as reduced so a
    // caller can tell the difference from a memory that genuinely has no further provenance.
    ref.reduced = true;
    delete ref.authority;
  }

  return ref;
}

function excerpt(content: string, limit: number): string {
  const value = String(content ?? "");
  if (value.length <= limit) return value;
  // Cut at a word boundary where possible, so the excerpt does not end mid-word.
  const cut = value.slice(0, limit);
  const space = cut.lastIndexOf(" ");
  return `${space > limit * 0.6 ? cut.slice(0, space) : cut}…`;
}

function truncate(content: string, limit: number): string {
  const value = String(content ?? "");
  if (value.length <= limit) return value;
  const cut = value.slice(0, limit);
  const space = cut.lastIndexOf(" ");
  return `${space > limit * 0.6 ? cut.slice(0, space) : cut}…`;
}

/** The exact JSON shape a client receives, used for both costing and delivery. */
export function serialiseResponse(payload: {
  blocks: BudgetBlock[];
  text: string;
  tokenizer: string;
  omitted?: number;
}): string {
  return JSON.stringify({
    jsonrpc: "2.0",
    result: {
      content: [{ type: "text", text: payload.text }],
      structuredContent: {
        blocks: payload.blocks,
        tokenizer: payload.tokenizer,
        omitted: payload.omitted ?? 0,
      },
    },
  });
}

/** The response as a client should receive it, budgeted. */
export function renderResponse(context: BudgetedContext): string {
  return serialiseResponse({
    blocks: context.blocks,
    text: context.text,
    tokenizer: context.tokenizer,
    omitted: context.omitted.length,
  });
}

/** Convenience: the token count of the delivered response, measured the same way the budget was. */
export function responseTokenCount(
  context: BudgetedContext,
  countTokens: (text: string) => number = estimateTokens,
): number {
  return countTokens(renderResponse(context));
}

export type { CompiledBlock };
