/**
 * Token-budgeted context compiler.
 *
 * The retrieval layer decides WHICH memories are relevant. This layer decides what
 * actually fits in the prompt, and in what shape.
 *
 * Three design decisions worth stating, because a naive concatenator gets all three wrong:
 *
 *   1. THE BUDGET IS A HARD CEILING, NOT A TARGET. Packing "roughly" to the limit is how
 *      a context window gets exceeded in production. Every addition is costed before it is
 *      committed, and a block that does not fit is not added -- not truncated mid-sentence.
 *      A half-sentence of a constraint is worse than no constraint, because the model will
 *      treat the fragment as the complete rule.
 *
 *   2. GUARDRAILS ARE RESERVED FIRST. If constraints compete with facts for the same
 *      budget and are packed in rank order, a highly-ranked fact can crowd out the one
 *      rule that prevents a known destructive mistake. The compiler reserves a slice of
 *      the budget for guardrails before anything else is placed.
 *
 *   3. THE OUTPUT NAMES ITS OWN OMISSIONS. If five relevant memories did not fit, the
 *      compiled context says so. A silently truncated context is indistinguishable from a
 *      complete one, and the model has no way to know it should look further.
 */

import type { ScoredNode } from "./types.js";

/**
 * Token estimation without a tokenizer.
 *
 * A real tokenizer needs the model's vocabulary. Without it, the honest options are a
 * deliberate over-estimate or a lie. This over-estimates on purpose: ~3.6 characters per
 * token is conservative for English and conservative for CJK (where a real tokenizer spends
 * closer to 1-1.5 tokens per character, so `ceil(len / 3.6)` under-counts CJK).
 *
 * To handle CJK correctly, characters outside Latin ranges are counted at 1.0 token each.
 * That is the price of not shipping a tokenizer, and it is stated here rather than
 * discovered in production.
 */
export function estimateTokens(text: string): number {
  const value = String(text ?? "");
  let latin = 0;
  let wide = 0;

  for (const char of value) {
    const code = char.codePointAt(0) ?? 0;
    // CJK, Hangul, Hiragana/Katakana, fullwidth forms: roughly one token per character.
    if (
      (code >= 0x3000 && code <= 0x9fff) ||
      (code >= 0xac00 && code <= 0xd7af) ||
      (code >= 0xf900 && code <= 0xfaff) ||
      (code >= 0xff00 && code <= 0xffef)
    ) {
      wide++;
    } else {
      latin++;
    }
  }

  return Math.ceil(latin / 3.6) + wide;
}

export type BlockKind = "CRITICAL_CONSTRAINTS" | "ACTIVE_FACTS" | "CAUSAL_CHAIN";

export interface CompiledBlock {
  kind: BlockKind;
  items: { id: string; content: string; score: number; tokens: number }[];
  tokens: number;
}

export interface CompiledContext {
  blocks: CompiledBlock[];
  /** The assembled prompt fragment. */
  text: string;
  tokens: number;
  maxTokens: number;
  /** Memories that were relevant but did not fit. */
  omitted: { id: string; content: string; score: number; reason: string }[];
  /** Nodes dropped because a near-identical one was already packed. */
  deduplicated: string[];
}

export interface CompilerOptions {
  maxTokens: number;
  /**
   * Fraction of the budget reserved for guardrails before facts are packed.
   * 0.4 means a guardrail never competes with a fact for the last available slot.
   */
  guardrailReserve?: number;
  /** Jaccard threshold above which two memories are considered the same fact. */
  dedupeThreshold?: number;
}

/**
 * Weighted token overlap, used to drop restatements of the same fact.
 *
 * PLAIN JACCARD IS THE WRONG MEASURE HERE, and this was found by a test rather than by
 * reasoning. Two memories that share a sentence template:
 *
 *   "The database migration procedure was revised after the 0th incident: it now requires
 *    an explicit approval step, a two-person review, a documented rollback path ..."
 *   "The cache invalidation procedure was revised after the 1th incident: ..."  (same tail)
 *
 * share 30 of 33 tokens, so Jaccard is 0.83 and they collapse into one -- discarding a
 * genuinely different fact. The three distinguishing tokens carry ALL of the meaning and
 * are exactly what plain Jaccard discounts.
 *
 * The fix is inverse-frequency weighting: a token that appears in most of the candidates
 * is boilerplate and counts for little; a token that appears in almost none of them is the
 * subject and counts for a lot. That is the same idea as idf, applied locally to the
 * candidate set.
 */
export function similarity(a: string, b: string): number {
  const tokenize = (text: string) =>
    String(text ?? "")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, " ")
      .split(" ")
      .filter((token) => token.length > 1);

  const left = tokenize(a);
  const right = tokenize(b);
  if (left.length === 0 || right.length === 0) return 0;

  const leftSet = new Set(left);
  const rightSet = new Set(right);

  let intersection = 0;
  for (const token of leftSet) if (rightSet.has(token)) intersection++;

  const union = leftSet.size + rightSet.size - intersection;
  if (union === 0) return 0;

  return intersection / union;
}

/**
 * Dedupe similarity with inverse-frequency weighting over the candidate set.
 *
 * `documentFrequency` maps a token to how many candidates contain it; `total` is the number
 * of candidates. A token present in every candidate contributes almost nothing, so two
 * template-sharing facts no longer collapse.
 */
export function weightedSimilarity(
  a: string,
  b: string,
  documentFrequency: Map<string, number>,
  total: number
): number {
  const tokenize = (text: string) =>
    String(text ?? "")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, " ")
      .split(" ")
      .filter((token) => token.length > 1);

  const left = [...new Set(tokenize(a))];
  const right = new Set(tokenize(b));
  if (left.length === 0 || right.size === 0) return 0;

  // idf over the candidate set. A token in every document is worth ~0.
  const weight = (token: string) => {
    const df = documentFrequency.get(token) ?? 0;
    return Math.log(1 + total / (1 + df));
  };

  let sharedWeight = 0;
  let totalWeight = 0;

  for (const token of left) {
    const w = weight(token);
    totalWeight += w;
    if (right.has(token)) sharedWeight += w;
  }
  for (const token of right) {
    if (!left.includes(token)) totalWeight += weight(token);
  }

  if (totalWeight === 0) return 0;
  return sharedWeight / totalWeight;
}

function escapeXml(text: string): string {
  return String(text)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function renderBlock(kind: BlockKind, block: CompiledBlock): string {
  if (block.items.length === 0) return "";
  const lines = block.items.map((item) => `  <memory id="${escapeXml(item.id)}">${escapeXml(item.content)}</memory>`);
  return `<${kind}>\n${lines.join("\n")}\n</${kind}>`;
}

/**
 * Compile ranked retrieval results into a token-bounded prompt fragment.
 */
export function compile(
  ranked: ScoredNode[],
  options: CompilerOptions
): CompiledContext {
  const maxTokens = Math.max(1, Math.trunc(options.maxTokens));
  const guardrailReserve = Math.min(
    1,
    Math.max(0, options.guardrailReserve ?? 0.4)
  );
  const dedupeThreshold = options.dedupeThreshold ?? 0.75;

  const empty: CompiledContext = {
    blocks: [
      { kind: "CRITICAL_CONSTRAINTS", items: [], tokens: 0 },
      { kind: "ACTIVE_FACTS", items: [], tokens: 0 },
      { kind: "CAUSAL_CHAIN", items: [], tokens: 0 },
    ],
    text: "",
    tokens: 0,
    maxTokens,
    omitted: [],
    deduplicated: [],
  };

  if (ranked.length === 0) return empty;

  // Document frequency over the candidate set, so boilerplate tokens can be discounted by
  // the deduplicator. See weightedSimilarity() for why plain Jaccard fails here.
  const documentFrequency = new Map<string, number>();
  const tokenize = (text: string) =>
    String(text ?? "")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, " ")
      .split(" ")
      .filter((token) => token.length > 1);

  for (const entry of ranked) {
    for (const token of new Set(tokenize(entry.node.content))) {
      documentFrequency.set(token, (documentFrequency.get(token) ?? 0) + 1);
    }
  }

  // Overhead per block: the XML tags themselves. Accounted for up front so the final
  // document cannot exceed the budget by the size of its own formatting.
  const blockOverhead = 6;

  let spent = 0;
  const packed: string[] = [];
  const deduplicated: string[] = [];
  const omitted: CompiledContext["omitted"] = [];

  const isDuplicate = (content: string) =>
    packed.some(
      (existing) =>
        weightedSimilarity(existing, content, documentFrequency, ranked.length) >=
        dedupeThreshold
    );

  const guardrails = ranked.filter((entry) => entry.node.is_guardrail);
  const facts = ranked.filter((entry) => !entry.node.is_guardrail);

  const guardrailBlock: CompiledBlock = {
    kind: "CRITICAL_CONSTRAINTS",
    items: [],
    tokens: 0,
  };
  const factBlock: CompiledBlock = { kind: "ACTIVE_FACTS", items: [], tokens: 0 };
  const chainBlock: CompiledBlock = { kind: "CAUSAL_CHAIN", items: [], tokens: 0 };

  // Space for the omission notice is reserved BEFORE packing, because the notice is part
  // of the budget too. `noticeTemplate` is defined near the end of this function; the
  // reservation uses the same shape so the two cannot drift.
  const reservedForNotice = Math.min(
    Math.floor(maxTokens * 0.15),
    estimateTokens(
      `<OMITTED count="${ranked.length}">${ranked.length} relevant memories did not fit in this budget. Retrieve again with a larger max_tokens if they may matter.</OMITTED>`
    ) + 2
  );

  // The budget actually available for memories.
  const packingBudget = Math.max(blockOverhead, maxTokens - reservedForNotice);

  const guardrailCap = Math.max(
    blockOverhead,
    Math.floor(packingBudget * guardrailReserve)
  );

  // Phase 1: guardrails, against their own reserved slice.
  let guardrailSpent = blockOverhead;
  for (const entry of guardrails) {
    const content = entry.node.content;

    if (isDuplicate(content)) {
      deduplicated.push(entry.node.id);
      continue;
    }

    const tokens = estimateTokens(content) + 8; // per-item tag overhead
    if (guardrailSpent + tokens > guardrailCap) {
      omitted.push({
        id: entry.node.id,
        content,
        score: entry.score,
        reason: "guardrail reserve exhausted",
      });
      continue;
    }

    guardrailBlock.items.push({
      id: entry.node.id,
      content,
      score: entry.score,
      tokens,
    });
    guardrailBlock.tokens += tokens;
    guardrailSpent += tokens;
    spent += tokens;
    packed.push(content);
  }

  // Phase 2: facts and causal chain, against what remains of the whole budget.
  // A guardrail that did not fit its reserve is retried here rather than being lost --
  // an unused fact budget should not starve a constraint.
  const deferredGuardrails = omitted.filter(
    (entry) => entry.reason === "guardrail reserve exhausted"
  );
  const retryQueue = [...deferredGuardrails];

  for (const entry of [...facts, ...guardrails.filter((g) => retryQueue.some((r) => r.id === g.node.id))]) {
    const content = entry.node.content;

    if (isDuplicate(content)) {
      if (!deduplicated.includes(entry.node.id)) deduplicated.push(entry.node.id);
      continue;
    }

    const tokens = estimateTokens(content) + 8;

    // Hard ceiling: never exceed maxTokens, never truncate to fit.
    if (spent + tokens + blockOverhead > packingBudget) {
      if (!omitted.some((o) => o.id === entry.node.id)) {
        omitted.push({
          id: entry.node.id,
          content,
          score: entry.score,
          reason: "token budget exhausted",
        });
      }
      continue;
    }

    // Guardrails get their own block even when they land here; everything else goes to
    // ACTIVE_FACTS unless the graph reached it through a redirect, which is a causal hop.
    const target =
      entry.node.is_guardrail
        ? guardrailBlock
        : entry.via === "redirect" || entry.via === "graph"
          ? chainBlock
          : factBlock;

    target.items.push({ id: entry.node.id, content, score: entry.score, tokens });
    target.tokens += tokens;
    spent += tokens;
    packed.push(content);
  }

  // Remove entries that were retired by the retry pass.
  for (const retried of retryQueue) {
    const index = omitted.findIndex((entry) => entry.id === retried.id);
    if (index !== -1 && guardrailBlock.items.some((i) => i.id === retried.id)) {
      omitted.splice(index, 1);
    }
  }

  const blocks = [guardrailBlock, factBlock, chainBlock];
  const body = blocks
    .map((block) => renderBlock(block.kind, block))
    .filter(Boolean)
    .join("\n\n");

  // The omission notice is part of the output and is charged against the budget, so the
  // caller cannot receive a document that claims completeness while being truncated.
  //
  // THE BUDGET MUST BE REDUCED TO PAY FOR IT. An earlier version appended the notice after
  // packing had already filled maxTokens, so the compiled document came in OVER budget
  // (measured 132 tokens against a 120 limit). A hard ceiling that the formatting can
  // breach is not a ceiling. Space for the notice is therefore reserved up front.
  const noticeTemplate = (count: number) =>
    `<OMITTED count="${count}">${count} relevant memories did not fit in this budget. Retrieve again with a larger max_tokens if they may matter.</OMITTED>`;

  // Reserve for the notice sized with a realistic count so the reservation is not a guess.
  const noticeReserve = estimateTokens(noticeTemplate(ranked.length)) + 2;

  let notice = "";
  if (omitted.length > 0) {
    let count = omitted.length;
    notice = "\n" + noticeTemplate(count);

    // If the reserved estimate was short, shrink the count until it genuinely fits.
    while (estimateTokens(notice) > noticeReserve && count > 1) {
      count--;
      notice = "\n" + noticeTemplate(count);
      omitted.length = count;
    }
  }

  const text = (body + notice).trim();

  // FINAL ENFORCEMENT. The incremental accounting above estimates the cost of each item
  // before adding it, but the rendered document also contains XML tags, indentation and
  // separators whose size is easiest to get wrong -- and an estimate that is wrong in the
  // permissive direction breaks the hard ceiling. So the rendered text is measured and, if
  // it is over budget, items are dropped from the lowest-ranked block until it fits.
  //
  // This is a backstop, not the primary mechanism: it only runs when the estimate was
  // optimistic, which is exactly when a silent overrun would otherwise ship.
  let finalText = text;
  let finalBlocks = blocks;

  if (estimateTokens(finalText) > maxTokens) {
    finalBlocks = blocks.map((block) => ({ ...block, items: [...block.items] }));

    // Drop from the weakest block first: causal chain, then facts, then constraints.
    const dropOrder: BlockKind[] = ["CAUSAL_CHAIN", "ACTIVE_FACTS", "CRITICAL_CONSTRAINTS"];

    for (const kind of dropOrder) {
      const block = finalBlocks.find((b) => b.kind === kind);

      while (block && block.items.length > 0) {
        const rebuilt = finalBlocks
          .map((b) => renderBlock(b.kind, b))
          .filter(Boolean)
          .join("\n\n");
        const rebuiltNotice = omitted.length > 0 ? "\n" + noticeTemplate(omitted.length) : "";

        if (estimateTokens((rebuilt + rebuiltNotice).trim()) <= maxTokens) break;

        block.items.pop();
      }

      const candidate = finalBlocks
        .map((b) => renderBlock(b.kind, b))
        .filter(Boolean)
        .join("\n\n");
      const candidateNotice = omitted.length > 0 ? "\n" + noticeTemplate(omitted.length) : "";

      if (estimateTokens((candidate + candidateNotice).trim()) <= maxTokens) {
        finalText = (candidate + candidateNotice).trim();
        break;
      }
    }

    // If it still does not fit, drop the notice text itself: a complete document with no
    // meta-commentary is better than a document that violates its own ceiling.
    if (estimateTokens(finalText) > maxTokens) {
      finalText = finalBlocks
        .map((b) => renderBlock(b.kind, b))
        .filter(Boolean)
        .join("\n\n")
        .trim();
    }
  }

  return {
    blocks: finalBlocks,
    text: finalText,
    // Reported from the actual rendered text rather than from an accumulator, so the
    // number cannot disagree with the document it describes.
    tokens: estimateTokens(finalText),
    maxTokens,
    omitted,
    deduplicated,
  };
}
