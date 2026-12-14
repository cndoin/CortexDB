/**
 * Mixed retrieval with fusion, multi-vector rewriting and answerability (module 05).
 *
 * WHAT THE ROUTER DECIDES AND WHAT THIS MODULE DOES. Module 06 produces a plan: which candidate generators
 * to run and with what budget. This module runs them and fuses the results. The split matters because the
 * router's decision is testable without doing the work, and the work is testable without guessing why it
 * was chosen.
 *
 * WHY PER-PATH GENERATORS RATHER THAN ONE SCORE. BM25 wins on exact phrases ("the DROP TABLE rule"), a
 * graph walk wins on meaning ("why did the deploy break"), and a dense vector wins when the words differ
 * but the subject does not. A single blended score has to pick one of those to be good at, and whichever it
 * picks, the other two become the tail of its distribution. Fusing at the RANK level is why RRF is the
 * standard: it needs no calibration between a PageRank value in [0,1] and a BM25 value that can be 200.
 *
 * RRF WITH A PER-PATH PRIOR, not plain RRF. Plain RRF(`k` = 60) treats every ranker as equally reliable,
 * which is false here: the graph walk knows about the corpus structure and a rewrite path is a guess. So each
 * path carries a weight, and `rrfScore = sum(path.weight / (k + rank))`. The weight is in the plan, so it is
 * visible and adjustable rather than buried in the fusion.
 *
 * MULTI-VECTOR QUERY REWRITING, AND ITS LIMIT STATED FIRST. A query can be asked several ways, and retrieving
 * each variant separately and fusing the results is a real recall gain. The rewrites here are
 * DETERMINISTIC TRANSFORMATIONS -- term expansion from the corpus vocabulary, and a stopword-stripped form --
 * not a generative model. There is no LLM in this path, which means a rewrite cannot invent a fact that is
 * not in the vocabulary, and cannot vary between runs. The limit is that it cannot bridge a genuine
 * paraphrase ("latency" for "slowness"); `answerability` is what reports when the corpus has nothing.
 *
 * NO-ANSWER DETECTION is a separate signal rather than a low score, and it exists because a low score is
 * indistinguishable from a mediocre match. Three signals, each measured on the corpus rather than assumed:
 *
 *   coverage    what fraction of the query's informative terms appear anywhere in the corpus. A query whose
 *               distinctive terms are absent cannot be answered however good the ranking looks.
 *   margin      how far the top result stands above the pack. A flat distribution means the ranking knows
 *               nothing, and returning its first element is presenting a coin flip as an answer.
 *   absolute    the top result's own fused score, against a floor.
 *
 * Any ONE of those firing does not mean "no answer"; the verdict is INSUFFICIENT only when the evidence
 * agrees, and `signals` reports each one so a caller can see which fired.
 */

import { hanBM25 } from "./han-bm25.js";
import { buildTermCounts, cosine, lexicalTokens, porterStem, tokenize, weigh } from "./text.js";
import type { MemoryNode, ScoredNode, SynPPRConfig } from "./types.js";
import { configForPlan, nestedRelation, type RoutePlan, type RoutePath } from "./router.js";
import { indexedGuardrails, LEXICAL_BASELINE, SEED_ABSOLUTE_FLOOR, replacementDestinations, retrieve, termPostings, type IndexedCorpus } from "./tc-synppr.js";
import { cosineSimilarity } from "./embedder.js";
import { searchApproximate, type DenseIndexMode } from "./dense-index.js";
import { isAnswerableAt, isTrueAt, toMillis } from "./temporal.js";


export interface RankedCandidate {
  id: string;
  score: number;
  /** Which path produced it, recorded so the fusion can be audited. */
  path: string;
}

export interface PathResult {
  path: string;
  weight: number;
  candidates: RankedCandidate[];
  /** Milliseconds this path consumed, for the latency report. */
  tookMs: number;
  status?: "skipped" | "failed";
}

export interface PathExecution {
  path: string;
  weight: number;
  status: "executed" | "skipped" | "failed";
  candidates: number;
  tookMs: number;
}

export interface FusedCandidate {
  id: string;
  score: number;
  /** Unboosted RRF evidence; protected ordering is not additional evidence. */
  evidenceScore?: number;
  /** Per-path contribution, so a caller can see what put it here. */
  contributions: { path: string; rank: number; contribution: number }[];
}

/**
 * Reciprocal Rank Fusion over several paths.
 *
 * `k` is the standard 60. Lower values make the top of each list dominate; 60 is the published default and
 * changing it silently would make this fusion incomparable to every other RRF result.
 */
export function fuse(results: PathResult[], options: { k?: number; limit?: number; protectedOrder?: readonly string[] } = {}): FusedCandidate[] {
  const k = options.k ?? 60;
  const limit = options.limit ?? 50;
  const fused = new Map<string, FusedCandidate>();

  // Path order is fixed by name so the contribution lists are deterministic regardless of completion order.
  const ordered = [...results].sort((a, b) => a.path.localeCompare(b.path));

  for (const result of ordered) {
    // The path's own ranking is taken as given: a candidate generator that returns ties has already decided,
    // and re-sorting here by a score whose scale differs per path would be the calibration problem RRF exists
    // to avoid.
    // Repeated query variants and duplicate hits from one ranker are correlated,
    // not independent votes. Keep its strongest contribution per candidate.
    result.candidates.forEach((candidate, index) => {
      const rank = index + 1;
      const contribution = result.weight / (k + rank);
      const existing = fused.get(candidate.id) ?? { id: candidate.id, score: 0, contributions: [] };
      const previous = existing.contributions.find(c => c.path === result.path);
      if (!previous) {
        existing.contributions.push({ path: result.path, rank, contribution });
      } else if (contribution > previous.contribution) {
        previous.rank = rank;
        previous.contribution = contribution;
      }
      fused.set(candidate.id, existing);
    });
  }

  const candidates = [...fused.values()];
  for (const candidate of candidates) {
    candidate.evidenceScore = candidate.contributions.reduce((sum, c) => sum + c.contribution, 0);
    candidate.score = candidate.evidenceScore;
  }
  const protectedOrder = [...new Set(options.protectedOrder ?? [])];
  if (protectedOrder.length > 0) {
    // A step of one full RRF range keeps the evidence path's order. The
    // RRF score still combines the supporting paths within each rank.
    const step = candidates.reduce((highest, candidate) => Math.max(highest, candidate.score), 0);
    for (const [index, id] of protectedOrder.entries()) {
      const candidate = fused.get(id);
      if (candidate) candidate.score += step * (protectedOrder.length - index);
    }
  }
  return candidates
    .sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      // A tie broken by id, so the order never depends on Map insertion.
      return a.id.localeCompare(b.id);
    })
    .slice(0, Math.max(1, limit));
}

/**
 * Deterministic query rewrites.
 *
 * Each rewrite is a transformation with a stated intent, and the ORIGINAL query is always included first so a
 * rewrite can never displace the question that was actually asked.
 */
export function rewriteQuery(
  query: string,
  vocabulary: Set<string>,
  options: { maxVariants?: number } = {},
): { text: string; kind: "original" | "expanded" | "stemmed" | "focused" }[] {
  const maxVariants = options.maxVariants ?? 4;
  const variants: { text: string; kind: "original" | "expanded" | "stemmed" | "focused" }[] = [
    { text: query.trim(), kind: "original" },
  ];

  const tokens = lexicalTokens(query);

  // 1. STEM-EXPANDED. Every token replaced by its stem when the corpus contains that stem, which reaches the
  //    inflected forms a literal match misses without inventing a word the corpus does not have.
  const expanded = tokens
    .map((token) => (vocabulary.has(porterStem(token)) ? porterStem(token) : token))
    .join(" ");
  if (expanded !== query.trim() && expanded.length > 0) variants.push({ text: expanded, kind: "stemmed" });

  // 2. FOCUSED. Drop the terms that appear in almost every document, because they are what makes a query
  //    match everything. Only applied when enough terms remain to still be a question.
  const informative = tokens.filter((token) => !isUbiquitous(token, vocabulary));
  if (informative.length >= 2 && informative.length < tokens.length) {
    variants.push({ text: informative.join(" "), kind: "focused" });
  }

  // 3. SYNONYM-FREE EXPANSION. Add co-occurring corpus terms only when the query has a single informative
  //    term, which is the case where the question is too short to rank at all. This is term expansion from the
  //    corpus, not a thesaurus: the added word is one the corpus actually uses.
  if (informative.length === 1) {
    const extra = [...vocabulary]
      .filter((term) => term.length > 3 && term !== informative[0] && porterStem(term) === porterStem(informative[0]))
      .slice(0, 3);
    if (extra.length > 0) {
      variants.push({ text: `${informative[0]} ${extra.join(" ")}`, kind: "expanded" });
    }
  }

  return variants.slice(0, maxVariants);
}

/**
 * Whether a term is too common to discriminate.
 *
 * The threshold is a fraction of the vocabulary rather than a document frequency, because the vocabulary
 * passed here is the set of terms the corpus uses at all, and a term present in the vocabulary but in one
 * document is highly discriminative.
 */
function isUbiquitous(token: string, vocabulary: Set<string>): boolean {
  // A term that is not in the vocabulary at all is maximally informative and must be kept.
  if (!vocabulary.has(token) && !vocabulary.has(porterStem(token))) return false;
  return GENERIC.has(token);
}

/** Terms that carry no discriminating power in an operations corpus. */
const GENERIC = new Set([
  "what", "which", "where", "when", "why", "how", "the", "and", "for", "with", "from", "into",
  "does", "did", "was", "were", "are", "is", "be", "been", "this", "that", "these", "those",
  "service", "system", "problem", "issue", "thing", "stuff", "please", "tell", "explain",
]);

// ---------------------------------------------------------------------------- answerability

export type Answerability = "ANSWERABLE" | "WEAK" | "INSUFFICIENT";

export interface AnswerabilityReport {
  verdict: Answerability;
  signals: {
    coverage: { value: number; fired: boolean; note: string };
    margin: { value: number; fired: boolean; note: string };
    absolute: { value: number; fired: boolean; note: string };
  };
  /** The query terms the corpus does not contain, named so a caller can rephrase. */
  missing_terms: string[];
  /** Why the verdict came out as it did, in one line. */
  summary: string;
}

// A subject match alone says nothing about the property being requested.
// Limit the heuristic to short, explicit attribute questions. Open-ended
// requests and broader semantic paraphrases keep the general scoring path.
function requestedAttribute(query: string): { subject: string; terms: string[] } | undefined {
  const text = query.trim();
  if (text.length > 180) return;
  const english = /^(?:what|which) (?:is|was|are|were) ([^?]{1,80})['’]s ([\p{L}\p{N} -]{2,52})[?]?$/iu.exec(text);
  if (english && !/\b(?:and|or)\b/i.test(english[2])) {
    const phrase = english[2].replace(/^(?:current|latest|previous|new|former)\s+/i, "");
    const terms = tokenize(phrase.split(/\s+(?:at|on|in|for|as|during|before|after|when|according)\s+/i)[0]);
    if (terms.length && terms.length <= 3) {
      const subject = /^[A-Z][a-z]+(?: [A-Z][a-z]+){0,2}$/.test(english[1]) ? english[1] : "";
      return { subject, terms };
    }
  }
  const chinese = /^([^的？?]{1,40})的([\p{Script=Han}]{2,8}?)是(?:什么|多少|哪[个位天年])(?:[？?])?$/u.exec(text);
  if (chinese) return {
    subject: /^(?:我|你|他|她|我们|用户)$/.test(chinese[1]) ? "" : chinese[1],
    terms: lexicalTokens(chinese[2]),
  };
}

// For a request for a particular detail, distinguish the detail from the
// surrounding topic. Require both in one returned passage. A generic question
// or a disjunction may have many valid paraphrases, so leave it alone.
function unsupportedDetail(query: string, ranked: FusedCandidate[], nodes: Map<string, MemoryNode>) {
  if (query.length > 500) return;
  const match = /^(?:what|which|(?:can|could|would) you (?:provide|share|describe|explain|give me))\s+(?:(?:is|are|were|was|the|a|my|your)\s+){0,3}(specific|exact|detailed|precise)\s+(.+)$/iu.exec(query.trim());
  if (!match) return;
  const parts = match[2].split(/\s+(?:did|does|do|used|were|was|are|is|for|of|from|in|on|with|to|about|regarding|during|before|after|that|when|which|by|I|we|you)\s+/i);
  if (parts.length < 2 || /\b(?:or|and)\b/i.test(parts[0])) return;
  const focus = tokenize(parts[0]);
  const topic = tokenize(parts.slice(1).join(" ")).filter(t => t.length >= 4 && !GENERIC.has(t));
  if (!focus.length || focus.length > 3 || topic.length < 2) return;
  const supported = ranked.some(({ id }) => {
    const node = nodes.get(id);
    if (!node) return false;
    const words = new Set(tokenize(node.content).map(porterStem));
    return focus.some(t => words.has(porterStem(t))) && topic.some(t => words.has(porterStem(t)));
  });
  return supported ? undefined : focus;
}

/**
 * Decide whether the corpus can answer the question at all.
 *
 * The three signals are reported separately because they fail for different reasons and a caller can act on
 * the difference: missing terms means "the corpus does not discuss this", a flat margin means "the corpus
 * mentions it everywhere and discriminates nowhere", and a low absolute score means "the ranking found
 * something weak".
 */
export function assessAnswerability(
  query: string,
  ranked: FusedCandidate[],
  corpus: { nodes: Map<string, MemoryNode>; vocabulary: Set<string> },
  options: { coverageFloor?: number; marginFloor?: number; absoluteFloor?: number } = {},
): AnswerabilityReport {
  const coverageFloor = options.coverageFloor ?? 0.34;
  const marginFloor = options.marginFloor ?? 0.08;
  const absoluteFloor = options.absoluteFloor ?? 0.004;

  const tokens = lexicalTokens(query).filter((token) => !GENERIC.has(token));
  const missing = tokens.filter(
    (token) => !corpus.vocabulary.has(token) && !corpus.vocabulary.has(porterStem(token)),
  );
  // Coverage is about the DISTINCTIVE terms: a query of three generic words has no distinctive term, and
  // reporting 0% coverage for it would be a false negative.
  const coverage = tokens.length === 0 ? 1 : (tokens.length - missing.length) / tokens.length;

  // Margin is measured on the FUSED distribution, top against the fifth, because that is where a flat ranking
  // shows itself. Using the second would make a two-way tie look decisive.
  const top = ranked[0]?.evidenceScore ?? ranked[0]?.score ?? 0;
  const fifthCandidate = ranked[Math.min(4, ranked.length - 1)];
  const fifth = fifthCandidate?.evidenceScore ?? fifthCandidate?.score ?? 0;
  const margin = top === 0 ? 0 : Math.max(0, (top - fifth) / top);

  const signals = {
    coverage: {
      value: coverage,
      fired: coverage < coverageFloor,
      note:
        missing.length === 0
          ? "every distinctive query term appears in the corpus"
          : `${missing.length} of ${tokens.length} distinctive term(s) are absent: ${missing.slice(0, 5).join(", ")}`,
    },
    margin: {
      value: margin,
      fired: ranked.length > 1 && margin < marginFloor,
      note:
        ranked.length <= 1
          ? "too few candidates to measure a margin"
          : `top candidate is ${(margin * 100).toFixed(1)}% above the fifth`,
    },
    absolute: {
      value: top,
      fired: top < absoluteFloor,
      note: `top fused score is ${top.toFixed(5)} against a floor of ${absoluteFloor}`,
    },
  };

  const fired = [signals.coverage.fired, signals.margin.fired, signals.absolute.fired].filter(Boolean).length;

  // TOTAL COVERAGE FAILURE IS DECISIVE ON ITS OWN.
  //
  // Two-of-three is the general rule, and the first version applied it uniformly: a query whose EVERY
  // distinctive term was absent from the corpus came back WEAK, because coverage was the only signal that fired
  // (the top fused score was respectable and the margin was fine). That verdict is wrong in the way that
  // matters -- there is no fragment of the corpus that discusses this, so the ranking is ranking noise, and
  // "treat the top result as a lead" invites a caller to follow a coincidence.
  //
  // Coverage of zero is not a weak signal; it is proof that the question cannot be answered from this store.
  const zeroCoverage = tokens.length > 0 && coverage === 0;
  // Lexical absence is not proof against a semantic paraphrase. A vector hit
  // is a lead, not verified support; never label this case ANSWERABLE.
  const semanticLead = zeroCoverage && ranked.some(candidate =>
    candidate.contributions.some(c => c.path === "vector" && c.contribution > 0));
  const attribute = requestedAttribute(query);
  const unsupportedAttribute = attribute && !ranked.some(({ id }) => {
    const node = corpus.nodes.get(id);
    if (!node) return false;
    const terms = new Set(lexicalTokens(node.content).map(porterStem));
    const subject = lexicalTokens(attribute.subject);
    const sameSubject = !subject.length || (/\p{Script=Han}/u.test(attribute.subject)
      ? node.content.includes(attribute.subject)
      : subject.every(term => terms.has(porterStem(term))));
    return sameSubject && attribute.terms.every(term => terms.has(porterStem(term)));
  });
  const unsupported = unsupportedAttribute ? attribute.terms : unsupportedDetail(query, ranked, corpus.nodes);
  if (unsupported) {
    signals.coverage.fired = true;
    signals.coverage.note += "; no returned item supports the requested subject and attribute: " + unsupported.join(" ");
  }

  const verdict: Answerability =
    ranked.length === 0 || (zeroCoverage && !semanticLead) || unsupportedAttribute || fired >= 2 ? "INSUFFICIENT"
      : semanticLead || fired === 1 || unsupported ? "WEAK" : "ANSWERABLE";

  return {
    verdict,
    signals,
    missing_terms: missing,
    summary:
      semanticLead && verdict === "WEAK" ? "Semantic retrieval found a possible paraphrase, but the query terms are absent; verify the source before answering." :
      unsupported && verdict === "WEAK" ? "Check the requested detail against the sources: " + unsupported.join(" ") :
      unsupported ? "The retrieved evidence does not establish the requested attribute: " + unsupported.join(" ") :
      verdict === "ANSWERABLE"
        ? "the corpus contains the query's distinctive terms and the ranking separates a top candidate"
        : verdict === "WEAK"
          ? `${[signals.coverage.fired && "coverage", signals.margin.fired && "margin", signals.absolute.fired && "absolute score"].filter(Boolean).join(" and ")} is weak; treat the top result as a lead rather than an answer`
          : "the corpus cannot answer this as asked: " + (missing.length > 0 ? `it does not contain ${missing.slice(0, 3).join(", ")}` : "the ranking does not separate any candidate"),
  };
}

// ---------------------------------------------------------------------------- the run

export interface MixedRetrievalOptions {
  plan: RoutePlan;
  /** Candidate pool per path before fusion. */
  limit?: number;
  /** Query variants to run. */
  multiVector?: boolean;
  /** Corpus vocabulary for deterministic rewrites. */
  vocabulary?: Set<string>;
  /** Preserve candidates backed by structural evidence through the final cutoff. */
  protect?: (paths: PathResult[]) => readonly string[];
}

/** A path implementation: given a query variant, produce ranked candidates. */
export type PathRunner = (query: string, limit: number, path: RoutePath["path"]) => PathResult;

/**
 * Run a plan and fuse the results.
 *
 * The plan's paths are executed in order. A failed path is recorded so the other paths can still contribute.
 */
export function runPlan(
  query: string,
  run: PathRunner,
  options: MixedRetrievalOptions,
): {
  fused: FusedCandidate[];
  paths: PathResult[];
  rewrites: { text: string; kind: string }[];
  tookMs: number;
} {
  const started = performance.now();
  const limit = options.limit ?? 30;

  const variants = options.multiVector ? rewriteQuery(query, options.vocabulary ?? new Set()) : [{ text: query, kind: "original" as const }];

  const results: PathResult[] = [];
  const rewrites: { text: string; kind: string }[] = [];

  for (const variant of variants) {
    rewrites.push({ text: variant.text, kind: variant.kind });

    for (const path of options.plan.paths as RoutePath[]) {
      const startedPath = performance.now();
      try {
        const result = run(variant.text, Math.min(limit, path.limit), path.path);
        results.push({ ...result, weight: path.weight });
      } catch {
        results.push({
          path: path.path, weight: path.weight, candidates: [],
          tookMs: performance.now() - startedPath, status: "failed",
        });
      }
    }
  }

  return {
    fused: fuse(results, { limit, protectedOrder: options.protect?.(results) }),
    paths: results,
    rewrites,
    tookMs: performance.now() - started,
  };
}

const topicIndexes = new WeakMap<Map<string, MemoryNode>, Map<string, string[]>>();

function exactTopics(nodes: Map<string, MemoryNode>) {
  let index = topicIndexes.get(nodes);
  if (index) return index;
  index = new Map<string, string[]>();
  for (const node of nodes.values()) {
    const topic = lexicalTokens(node.topic).join(" ");
    if (topic.length === 0) continue;
    const ids = index.get(topic) ?? [];
    ids.push(node.id);
    index.set(topic, ids);
  }
  topicIndexes.set(nodes, index);
  return index;
}

/** Follow only effective successors when a precomputed chain points into the future. */
function effectiveReplacement(corpus: IndexedCorpus, start: string, now: number): string | undefined {
  const seen = new Set<string>();
  let id = start;
  while (!seen.has(id)) {
    seen.add(id);
    const candidates = (corpus.outEdges.get(id) ?? [])
      .filter(({ kind }) => kind === "REPLACED_BY")
      .map(({ to_id }) => corpus.nodes.get(to_id))
      .filter((node): node is MemoryNode => node !== undefined && (toMillis(node.valid_from) ?? Infinity) <= now)
      .sort((a, b) => toMillis(b.valid_from)! - toMillis(a.valid_from)! ||
        (toMillis(b.recorded_at) ?? 0) - (toMillis(a.recorded_at) ?? 0) || a.id.localeCompare(b.id));
    const next = candidates[0];
    if (!next) break;
    if (isTrueAt(next, now)) return next.id;
    id = next.id;
  }
}

// With no explicit edges, use rare shared terms as provisional links for
// nested lookups. This never creates a stored relationship or changes truth.
function expandNested(
  corpus: IndexedCorpus, query: string, seeds: { id: string; score: number }[],
  eligible: (id: string) => boolean, maxHops: number,
) {
  const postings = termPostings(corpus);
  const ignored = new Set(tokenize(query));
  const seen = new Set(seeds.map(hit => hit.id));
  const cap = Math.min(32, Math.max(3, Math.ceil(corpus.nodes.size * 0.01)));
  const expanded: typeof seeds = [];
  let frontier = seeds;
  for (let hop = 1; hop < Math.min(3, maxHops) && frontier.length; hop++) {
    const scores = new Map<string, number>();
    const used = new Set<string>();
    for (const { id, score } of frontier) {
      const tokens = new Set(tokenize(corpus.nodes.get(id)!.content.slice(0, 512)));
      for (const token of tokens) {
        if (ignored.has(token)) continue;
        const ids = postings.get("w:" + token);
        if (!ids || ids.length < 2 || ids.length > cap) continue;
        used.add(token);
        for (const next of ids) {
          if (seen.has(next) || !eligible(next) || corpus.nodes.get(next)!.is_guardrail) continue;
          scores.set(next, (scores.get(next) ?? 0) + score / ids.length);
        }
      }
    }
    for (const term of used) ignored.add(term);
    frontier = [...scores].map(([id, score]) => ({ id, score }))
      .sort((a, b) => b.score - a.score || a.id.localeCompare(b.id)).slice(0, 3);
    for (const hit of frontier) seen.add(hit.id);
    expanded.push(...frontier);
  }
  return expanded;
}

/** Execute the plan against the same immutable corpus used to classify it. */
export function executeRetrievalPlan(
  corpus: IndexedCorpus,
  query: string,
  plan: RoutePlan,
  config: SynPPRConfig,
  options: {
    historical: boolean;
    hanBM25?: boolean;
    adaptive?: boolean;
    queryEmbedding?: Float32Array;
    embeddingFailed?: boolean;
    vectorIndex?: DenseIndexMode;
    indexVectors?: ReadonlyMap<string, Float32Array>;
  },
) {
  const queryVector = weigh(buildTermCounts(query), corpus.idf);
  let lexical: { id: string; score: number }[] | undefined;
  let earlyLexicalMs = 0;
  const rank = <T extends { id: string; score: number }>(items: T[]): T[] =>
    items.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
  // Keep the graph seeder's document-frequency cutoff. Word postings establish a
  // vocabulary neighbourhood; shared trigrams still contribute to cosine scoring.
  const shortlist = new Set<string>();
  if (options.adaptive) {
    const postings = termPostings(corpus);
    for (const token of tokenize(query)) {
      const posting = postings.get(`w:${token}`);
      if (!posting || posting.length > corpus.nodes.size * 0.05) continue;
      for (const id of posting) shortlist.add(id);
    }
  }
  const getLexical = () => {
    if (lexical) return lexical;
    if (corpus.lowMemory) {
      const score = corpus.vectors.scorer(queryVector);
      const ids = new Set(shortlist);
      if (!ids.size) {
        const postings = termPostings(corpus);
        for (const term of queryVector.terms.keys()) {
          for (const id of postings.get(term) ?? []) ids.add(id);
        }
      }
      lexical = rank([...ids].map((id) => ({ id, score: score(id) })).filter((hit) => hit.score > 0));
      return lexical;
    }
    if (shortlist.size > 0) {
      lexical = rank([...shortlist].map((id) => ({
        id, score: cosine(queryVector, corpus.vectors.get(id)!),
      }))).filter(({ score }) => score > 0);
      return lexical;
    }
    const dots = new Map<string, number>();
    const postings = termPostings(corpus);
    for (const [term, value] of queryVector.terms) {
      for (const id of postings.get(term) ?? []) {
        const weight = corpus.vectors.get(id)!.terms.get(term)!;
        dots.set(id, (dots.get(id) ?? 0) + weight * value);
      }
    }
    lexical = rank([...dots].map(([id, dot]) => ({
      id,
      score: Math.min(1, dot / (queryVector.norm * corpus.vectors.get(id)!.norm)),
    }))).filter(({ score }) => score > 0);
    return lexical;
  };
  const isLive = (id: string) => isTrueAt(corpus.nodes.get(id)!, config.now);
  const atHistory = (id: string) => {
    const node = corpus.nodes.get(id)!;
    return isAnswerableAt(node, {
      validTime: config.now,
      transactionTime: plan.temporal?.transactionTime,
    }) && (node.valid_to !== null || isLive(id));
  };
  const hasTemporalPath = plan.paths.some(({ path }) => path === "temporal");
  const isCandidate = options.historical && !hasTemporalPath ? atHistory : isLive;
  if (shortlist.size > 0) plan.reasons.push("distinctive word postings narrow the lexical candidate pool");
  let redirected: { id: string; score: number } | undefined;
  // Resolve a strong old-vocabulary match even when the question has no temporal words.
  // This uses the captured graph and only promotes a destination that is live at the query clock.
  if (options.adaptive && !options.historical && !plan.paths.some(({ path }) => path === "graph")) {
    const replacements = replacementDestinations(corpus);
    if (replacements.size > 0 || corpus.edges.some(({ kind }) => kind === "REPLACED_BY")) {
      const started = performance.now();
      const best = getLexical()[0];
      earlyLexicalMs = performance.now() - started;
      const words = best && corpus.vectors.get(best.id)?.terms;
      if (best && best.score >= SEED_ABSOLUTE_FLOOR && !isLive(best.id) &&
          tokenize(query).some((token) => words?.has(`w:${token}`))) {
        const latest = replacements.get(best.id);
        const destination = latest && isLive(latest) ? latest : effectiveReplacement(corpus, best.id, config.now);
        if (destination) {
          redirected = { id: destination, score: best.score };
          plan.paths.push({ path: "redirect", weight: 1, limit: 1 });
          plan.reasons.push("strongest lexical match is retired: followed its effective replacement chain");
        }
      }
    }
  }
  const structural = options.adaptive &&
    (plan.intent === "causal" || plan.intent === "relational" || plan.intent === "procedural" || plan.intent === "composite");
  let expandedOrder: string[] | undefined;
  let protectGraph = false;
  let hanOrder: string[] | undefined;

  return runPlan(query, (_text, limit, path) => {
    const started = performance.now();
    let hits: { id: string; score: number }[] = [];
    let status: PathResult["status"];
    switch (path) {
      case "lexical":
        if (options.hanBM25 && options.adaptive && !options.historical && !corpus.lowMemory &&
            plan.intent === "entity" && !redirected) {
          const ranked = hanBM25(corpus.nodes, query, isCandidate);
          if (ranked?.length) {
            hits = ranked.slice(0, limit);
            hanOrder = hits.slice(0, Math.floor(config.topK * 0.8)).map(hit => hit.id);
            plan.reasons.push("Han BM25 uses characters and adjacent pairs, leaving the final slots to fusion");
            break;
          }
        }
        hits = getLexical().filter(({ id }) => isCandidate(id)).slice(0, limit);
        break;
      case "entity": {
        const phrase = lexicalTokens(query).join(" ");
        if (phrase.length > 0) {
          const matches = new Set(exactTopics(corpus.nodes).get(phrase));
          const postings = termPostings(corpus);
          let smallest: string[] | undefined;
          for (const token of tokenize(query)) {
            const posting = postings.get(`w:${token}`) ?? [];
            if (!smallest || posting.length < smallest.length) smallest = posting;
          }
          for (const id of smallest ?? []) {
            if (` ${lexicalTokens(corpus.nodes.get(id)!.content).join(" ")} `.includes(` ${phrase} `)) matches.add(id);
          }
          hits = rank([...matches].filter(isCandidate).map((id) => ({
            id, score: 1 + cosine(queryVector, corpus.vectors.get(id)!),
          }))).slice(0, limit);
        }
        break;
      }
      case "temporal":
        if (options.historical) {
          hits = getLexical().filter(({ id }) => !isLive(id) && atHistory(id)).slice(0, limit);
        } else {
          status = "skipped";
        }
        break;
      case "redirect":
        if (redirected) hits = [redirected];
        break;
      case "graph": {
        const graphConfig = configForPlan(plan, { ...config, topK: limit });
        const graphOptions = { config: graphConfig, fuseGuardrails: false };
        const graph = retrieve(corpus, query, { ...graphOptions, queryEmbedding: options.queryEmbedding });
        if (graph.seedFallback) plan.reasons.push("graph used lexical seeds after neural scoring returned none");
        const ranking = graph.ranked;
        protectGraph = Boolean(structural && ranking.slice(0, config.topK)
          .some(({ via }) => via === "graph" || via === "redirect"));
        hits = ranking.map(({ node, score }) => ({ id: node.id, score }));
        if (structural && !options.historical && !corpus.edges.length && nestedRelation(query) &&
            plan.intent === "relational" && !plan.local && plan.nodeBudget > 0) {
          const seeds = hits.filter(h => isCandidate(h.id) && !corpus.nodes.get(h.id)!.is_guardrail &&
            (shortlist.size === 0 || shortlist.has(h.id))).slice(0, 3);
          const extra = expandNested(corpus, query, seeds, isCandidate, plan.maxHops);
          if (extra.length) {
            const prefix = [...seeds, ...extra];
            const used = new Set(prefix.map(h => h.id));
            hits = [...prefix, ...hits.filter(h => !used.has(h.id))].slice(0, limit);
            expandedOrder = prefix.slice(0, config.topK).map(h => h.id);
            plan.reasons.push("nested lookup expanded via rare shared terms without stored links");
          }
        }
        break;
      }
      case "vector": {
        const embedding = options.queryEmbedding;
        if (!embedding || !corpus.embeddings) {
          status = options.embeddingFailed ? "failed" : "skipped";
          break;
        }
        const index = options.vectorIndex;
        if (index && index !== "exact" && corpus.embeddings.size >= Math.max(256, limit * 8)) {
          const approximate = searchApproximate(
            index, options.indexVectors ?? corpus.embeddings, embedding,
            (id) => corpus.nodes.has(id) && isCandidate(id), limit,
          );
          if (approximate) {
            const best = approximate.reduce((score, candidate) => Math.max(score, candidate.score), 0);
            hits = rank(approximate.filter(({ score }) => score >= Math.max(LEXICAL_BASELINE, best * 0.75))).slice(0, limit);
            plan.reasons.push(`vector path used ${index} with scoped candidate filtering and exact reranking`);
            break;
          }
          plan.reasons.push(`${index} was unavailable or returned too few scoped candidates`);
        }
        if (index) {
          const dense: typeof hits = [];
          for (const id of corpus.embeddings.keys()) {
            if (!isCandidate(id)) continue;
            dense.push({ id, score: cosineSimilarity(embedding, corpus.embeddings.get(id)!) });
          }
          const best = dense.reduce((score, candidate) => Math.max(score, candidate.score), 0);
          hits = rank(dense.filter(({ score }) => score >= Math.max(LEXICAL_BASELINE, best * 0.75))).slice(0, limit);
          plan.reasons.push("vector path used an exact scan of the eligible scope");
          break;
        }
        const dense: typeof hits = [];
        let best = 0;
        const liveShortlist = [...shortlist].filter(isCandidate);
        const narrow = liveShortlist.length >= config.topK;
        const vectors = narrow
          ? liveShortlist.map((id) => [id, corpus.embeddings!.get(id)] as const)
          : corpus.embeddings;
        for (const [id, vector] of vectors) {
          if (!vector) continue;
          const score = cosineSimilarity(embedding, vector);
          if (!Number.isFinite(score) || score < LEXICAL_BASELINE || !isCandidate(id)) continue;
          best = Math.max(score, best);
          dense.push({ id, score });
        }
        if (narrow) plan.reasons.push("vector path scored the live vocabulary shortlist");
        hits = rank(dense.filter(({ score }) => score >= best * 0.75)).slice(0, limit);
        break;
      }
      case "guardrail":
        if (plan.intent === "constraint" || plan.intent === "composite") {
          const scoreRule = corpus.lowMemory ? corpus.vectors.scorer(queryVector) : undefined;
          const rules = indexedGuardrails(corpus).filter(({ id }) => isLive(id)).map(({ id }) => {
            const lexicalScore = scoreRule ? scoreRule(id) : cosine(queryVector, corpus.vectors.get(id)!);
            const vector = corpus.embeddings?.get(id);
            const denseScore = vector && options.queryEmbedding
              ? Math.max(0, cosineSimilarity(vector, options.queryEmbedding))
              : 0;
            return { id, score: Math.max(lexicalScore, 0.75 * denseScore) };
          });
          hits = rank(rules.filter(({ score }) => score >= SEED_ABSOLUTE_FLOOR)).slice(0, limit);
        } else {
          status = "skipped";
        }
        break;
    }
    return {
      path,
      weight: 0, // runPlan applies the configured weight.
      candidates: hits.map((hit) => ({ ...hit, path })),
      tookMs: performance.now() - started + (path === "lexical" ? earlyLexicalMs : 0),
      status,
    };
  }, {
    plan,
    limit: Math.max(config.topK, 30),
    protect(paths) {
      if (redirected) return [redirected.id];
      if (expandedOrder) return expandedOrder;
      if (hanOrder) return hanOrder;
      if (!protectGraph) return [];
      plan.reasons.push("graph-supported candidates retain the graph order within the result cutoff");
      return paths.find(({ path }) => path === "graph")!.candidates
        .slice(0, config.topK).map(({ id }) => id);
    },
  });
}

/** Convert fused candidates back to the shape the compiler consumes. */
export function toScoredNodes(fused: FusedCandidate[], nodes: Map<string, MemoryNode>): ScoredNode[] {
  const out: ScoredNode[] = [];
  for (const candidate of fused) {
    const node = nodes.get(candidate.id);
    if (!node) continue;
    out.push({
      node,
      score: candidate.score,
      rawScore: candidate.score,
      seedScore: 0,
      activity: node.alpha,
      via: [...new Set(candidate.contributions.map(({ path }) => path))].join("+"),
    } as ScoredNode);
  }
  return out;
}

/** A vocabulary of every stemmed token in the corpus, for rewriting and coverage. */
export function corpusVocabulary(nodes: Iterable<MemoryNode>): Set<string> {
  const vocabulary = new Set<string>();
  for (const node of nodes) {
    for (const token of lexicalTokens(node.content)) {
      vocabulary.add(token);
      vocabulary.add(porterStem(token));
    }
  }
  return vocabulary;
}
