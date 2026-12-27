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

import { lexicalTokens } from "./text.js";
import { mayEnterConstraints } from "./injection.js";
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
  /** One representative id per distinct trusted rule absent from the final policy block. */
  missingConstraintIds: string[];
}

export interface CompilerOptions {
  maxTokens: number;
  /** Count the rendered fragment with the target model's tokenizer when supplied. */
  countTokens?: (text: string) => number;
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
  const left = lexicalTokens(a);
  const right = lexicalTokens(b);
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
  const left = [...new Set(lexicalTokens(a))];
  const right = new Set(lexicalTokens(b));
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
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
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
  const maxTokens = Number.isFinite(options.maxTokens) ? Math.max(1, Math.trunc(options.maxTokens)) : 1;
  const countTokens = options.countTokens ?? estimateTokens;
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
    missingConstraintIds: [],
  };

  if (ranked.length === 0) return empty;

  // Document frequency over the candidate set, so boilerplate tokens can be discounted by
  // the deduplicator. See weightedSimilarity() for why plain Jaccard fails here.
  const documentFrequency = new Map<string, number>();
  for (const entry of ranked) {
    for (const token of new Set(lexicalTokens(entry.node.content))) {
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

  /**
   * THE SECURITY BOUNDARY.
   *
   * A guardrail reaches the critical-constraints block only if it is user-stated AND contains no instruction
   * override. The block is the one place the model is told to OBEY, so a memory that reassigns the model's
   * role or claims a new system prompt must never land there -- otherwise the store has laundered an
   * injection into a policy, and no later check can undo that.
   *
   * This costs a filter over the guardrails, which are few. Everything else in the pipeline can be
   * approximate; this must not be, so it is checked here rather than trusted from earlier.
   */
  const isTrustedConstraint = ({ node }: ScoredNode) =>
    node.is_guardrail &&
    node.source_authority === "USER_STATED" &&
    mayEnterConstraints(node).allowed;
  const guardrails = ranked.filter(isTrustedConstraint);
  // A guardrail that failed the injection check is still RETURNED -- it may be exactly what the user needs to
  // see -- but as a fact, where the model is told it is data.
  const facts = ranked.filter((entry) => !isTrustedConstraint(entry));

  const guardrailBlock: CompiledBlock = {
    kind: "CRITICAL_CONSTRAINTS",
    items: [],
    tokens: 0,
  };
  const factBlock: CompiledBlock = { kind: "ACTIVE_FACTS", items: [], tokens: 0 };
  const chainBlock: CompiledBlock = { kind: "CAUSAL_CHAIN", items: [], tokens: 0 };

  const compactNotice = (count: number) => `<OMITTED count="${count}" />`;
  const reservedForNotice = Math.min(
    Math.floor(maxTokens * 0.15),
    countTokens(compactNotice(ranked.length)) + 2,
  );

  // The budget actually available for memories.
  const packingBudget = Math.max(blockOverhead, maxTokens - reservedForNotice);

  const guardrailCap = Math.max(
    blockOverhead,
    Math.floor(packingBudget * guardrailReserve)
  );

  // Phase 1: guardrails, against their own reserved slice. Only byte-identical
  // rule text may be deduplicated. Lexical overlap cannot establish policy
  // equivalence: a different number or negation may change the required action.
  let guardrailSpent = blockOverhead;
  for (const entry of guardrails) {
    const content = entry.node.content;

    if (guardrailBlock.items.some((item) => item.content === content)) {
      deduplicated.push(entry.node.id);
      continue;
    }

    const tokens = countTokens(content) + 8; // per-item tag overhead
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

  // Phase 2: retry deferred rules BEFORE facts against the remaining budget.
  // The reserve is a floor, not a ceiling: facts cannot crowd out a rule simply
  // because it did not fit the reserved slice.
  const deferredGuardrails = omitted.filter(
    (entry) => entry.reason === "guardrail reserve exhausted"
  );
  const retryQueue = [...deferredGuardrails];

  for (const entry of [...guardrails.filter((g) => retryQueue.some((r) => r.id === g.node.id)), ...facts]) {
    const content = entry.node.content;

    if (isTrustedConstraint(entry) ? guardrailBlock.items.some((item) => item.content === content) : isDuplicate(content)) {
      if (!deduplicated.includes(entry.node.id)) deduplicated.push(entry.node.id);
      const duplicateOmission = omitted.findIndex((item) => item.id === entry.node.id);
      if (duplicateOmission !== -1) omitted.splice(duplicateOmission, 1);
      continue;
    }

    const tokens = countTokens(content) + 8;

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
      isTrustedConstraint(entry)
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
  const render = () => blocks.map((block) => renderBlock(block.kind, block)).filter(Boolean).join("\n\n");
  const appendNotice = (body: string, notice: string) => body ? `${body}\n${notice}` : notice;
  const fits = (body: string) => {
    const notice = compactNotice(omitted.length);
    const candidate = omitted.length > 0 && countTokens(notice) <= maxTokens
      ? appendNotice(body, notice)
      : body;
    return countTokens(candidate) <= maxTokens;
  };

  // Check the actual XML rather than trusting the sum of per-item estimates. Remove the
  // weakest items first and keep omission metadata and block counts in sync with the text.
  let body = render();
  for (const block of [chainBlock, factBlock, guardrailBlock]) {
    while (block.items.length > 0 && !fits(body)) {
      const item = block.items.pop()!;
      block.tokens -= item.tokens;
      omitted.push({
        id: item.id,
        content: item.content,
        score: item.score,
        reason: "rendered token budget exhausted",
      });
      body = render();
    }
  }

  let text = body;
  if (omitted.length > 0) {
    const detailed = `<OMITTED count="${omitted.length}">${omitted.length} relevant memories did not fit in this budget. Retrieve again with a larger max_tokens if they may matter.</OMITTED>`;
    for (const notice of [detailed, compactNotice(omitted.length)]) {
      const candidate = appendNotice(body, notice);
      if (countTokens(candidate) <= maxTokens) {
        text = candidate;
        break;
      }
    }
  }
  const deliveredRules = new Set(guardrailBlock.items.map((item) => item.content));
  const missingRules = new Map<string, string>();
  for (const entry of guardrails) {
    if (!deliveredRules.has(entry.node.content) && !missingRules.has(entry.node.content)) {
      missingRules.set(entry.node.content, entry.node.id);
    }
  }
  return { blocks, text, tokens: countTokens(text), maxTokens, omitted, deduplicated, missingConstraintIds: [...missingRules.values()] };
}
