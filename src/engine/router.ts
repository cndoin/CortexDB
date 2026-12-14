/**
 * CortexRouter: deterministic query routing (module 06).
 *
 * THE PROBLEM. Retrieval has become several distinct problems wearing one interface. "What is the
 * timeout" is an entity lookup; "what was the timeout last March" is a temporal query; "why did the
 * release break" is a walk; "where does the events bucket write" is a redirect. Running the graph walk
 * for every question is what the previous version did, and it is both slower than necessary and worse
 * than necessary: a graph walk dilutes a single-fact lookup with propagated mass.
 *
 * THE CONSTRAINT THAT SHAPES THE DESIGN. Routing must be LOCAL and DETERMINISTIC. A router that calls a
 * model to classify the query adds a network round trip, a per-query cost, and a failure mode where the
 * same question routes differently on two machines. Everything here is a function of the query string
 * and of cheap statistics over the corpus, so the same input routes the same way everywhere, and the
 * decision can be logged and audited.
 *
 * WHAT A ROUTE IS. Not one algorithm -- a set of independent candidate generators, each with a budget,
 * fused afterwards. That is the same shape the mixed-retrieval module needs, so the router decides
 * which paths run rather than which single path wins.
 *
 * COST CAPS ARE PART OF THE ROUTE. Every plan carries a node budget and a hop cap, because a route that
 * cannot finish is not a route. When a budget is exceeded the plan degrades along a stated order
 * (graph -> lexical) rather than silently returning fewer results.
 *
 * THE HONEST LIMIT, stated in the type: the classifier is a set of lexical and structural heuristics.
 * It is not an intent model. It will misroute a question phrased in a way its rules do not cover, and
 * `confidence` reports how much evidence the classification had -- a route chosen on a single weak token
 * says so, and a caller may then escalate rather than trust it.
 */

import { lexicalTokens } from "./text.js";
import { parseTimeExpression, toMillis } from "./temporal.js";
import type { MemoryNode, SynPPRConfig } from "./types.js";
import { DEFAULT_WEIGHTS } from "./weights.js";

export type QueryIntent =
  | "entity"      // a specific fact: "what is the billing timeout"
  | "temporal"    // a version or a time-bounded question: "what was the timeout in March"
  | "causal"      // why-something-happened: a graph walk
  | "relational"  // how two things connect: also a walk, but shallower and broader
  | "procedural"  // how to do something: favours procedural memories and guards
  | "constraint"  // what the rules are: must include guardrails regardless of rank
  | "composite";  // several of the above; every path runs

export interface RoutePath {
  /** Candidate generator to run. */
  path: "lexical" | "entity" | "vector" | "graph" | "temporal" | "redirect" | "guardrail";
  /** Relative weight in the fusion. */
  weight: number;
  /** Upper bound on candidates this path may produce. */
  limit: number;
}

export interface RoutePlan {
  intent: QueryIntent;
  /** 0..1: how much evidence the classification had. Low means the route is a guess. */
  confidence: number;
  paths: RoutePath[];
  /** Hard cap on nodes touched by the graph walk; 0 means no walk. */
  nodeBudget: number;
  /** Hop cap for the walk; 0 means no walk. */
  maxHops: number;
  /** Parsed bounds, when the question carried them. */
  temporal?: {
    at?: number;
    from?: number;
    to?: number;
    transactionTime?: number | null;
    expressions: string[];
  };
  /** Run the graph walk locally around the seeds instead of over the whole corpus. */
  local: boolean;
  /** One line per rule that fired, so the decision is auditable. */
  reasons: string[];
  /** Which router version produced this plan. Plans are logged with it. */
  version: 1;
}

export interface RouteContext {
  /** Corpus size, used to decide whether a full walk is affordable. */
  nodeCount: number;
  edgeCount: number;
  /** Injected clock: a route about "now" must not depend on the wall clock in tests. */
  now: number;
  /**
   * Whether a dense encoder is available.
   *
   * A route that includes a vector path when no embedder is loaded would produce an empty candidate
   * list and look like a retrieval failure rather than an unavailable capability.
   */
  hasEmbedder: boolean;
  /** Cost ceiling in milliseconds; 0 means no ceiling. */
  latencyBudgetMs?: number;
}

// ---------------------------------------------------------------------------- signals

/**
 * Tokens that mark a question about a version or a time.
 *
 * SPLIT INTO STRONG AND WEAK, because a flat set routes on grammar words. "which node wins when two
 * write last" scored 0.9 as temporal purely from `when` and `last`, which are ordinary English in a
 * question about concurrency. The strong set contains words that cannot appear in a non-temporal
 * question ("yesterday", "previously", "version"); the weak set contains words that usually imply time
 * ("when", "before", "now", "was") and only counts when several of them co-occur or a real time
 * expression resolved.
 */
const TEMPORAL_TOKENS_STRONG = new Set([
  "yesterday", "today", "tomorrow", "history", "historical", "version", "versions",
  "formerly", "previously", "originally", "ago", "since", "until", "during",
  "previous", "earlier", "changed", "change",
]);

const TEMPORAL_TOKENS_WEAK = new Set([
  "when", "before", "after", "last", "was", "used", "now", "current", "still",
]);

/** Tokens that mark a why-question, which is where graph propagation earns its cost. */
const CAUSAL_TOKENS = new Set([
  "why", "because", "cause", "caused", "reason", "root", "led", "triggered", "explains",
  "due", "blame", "regression", "broke", "fails", "failed", "failing",
]);

/** Narrow Chinese intent cues matched on raw query text (lexicalTokens splits Han characters individually). */
const ZH_TEMPORAL = /昨天|今天|明天|历史|版本|之前|以前|曾经|过去|何时|什么时候|多久前/g;
const ZH_CAUSAL = /为什么|为何|原因|根因|导致|引发|触发|故障|回归|失败/g;
const ZH_PROCEDURAL = /如何|怎么|步骤|流程|手册|部署|迁移|回滚|配置|安装/g;
const ZH_CONSTRAINT = /必须|禁止|不得|不能|不允许|允许|规则|策略|权限|限制|红线|合规/g;
const ZH_RELATIONAL = /关联|依赖|关系|连接|引用|影响/g;
const ZH_PROPOSED_ACTION = /(?:可以|能否|能不能|是否可以|应不应该|要不要)(?!查|找|看|读|了解|知道|检索)[\p{Script=Han}]{2,}/u;

/** Tokens that mark a how-to or a procedure. */
const PROCEDURAL_TOKENS = new Set([
  "how", "steps", "procedure", "process", "runbook", "playbook", "checklist", "deploy",
  "migrate", "rollback", "setup", "configure", "install", "recipe",
]);

/** Tokens that mark a question about rules, policy, or permission. */
const CONSTRAINT_TOKENS = new Set([
  "must", "never", "always", "allowed", "forbidden", "policy", "rule", "rules", "require",
  "required", "requires", "permission", "may", "cannot", "prohibited", "guardrail",
]);

/** Tokens that mark a relation between two named things. */
const RELATIONAL_TOKENS = new Set([
  "related", "connect", "connection", "link", "linked", "depends", "dependency", "between",
  "associated", "references", "uses", "supports", "constrains",
]);

/** A token that looks like an identifier carries more signal than a word like "the". */
const IDENTIFIER = /\b[A-Za-z][A-Za-z0-9]*(?:[_-][A-Za-z0-9]+)+\b|\b[a-z]+[A-Z][A-Za-z0-9]*\b|["'`][^"'`]{2,}["'`]|\/[A-Za-z0-9_.\/-]{2,}|\b\d+(?:\.\d+)+\b/;

export function nestedRelation(query: string): boolean {
  const links = query.match(/\b(?:of|associated with|married to|owned by|connected to|linked to)\b/gi);
  return (links?.length ?? 0) >= 2 || (query.match(/的/g)?.length ?? 0) >= 2;
}

/**
 * Classify the question.
 *
 * Scores rather than first-match: a question can be both temporal and causal ("why did the timeout
 * change last week"), and taking the first rule that fires is how a router ends up ignoring half the
 * question. The highest score wins, several close scores produce `composite`, and `confidence` is the
 * margin between the top two -- a route chosen by a hair is reported as such.
 */
export function classify(query: string, now: number): {
  intent: QueryIntent;
  confidence: number;
  scores: Record<QueryIntent, number>;
  reasons: string[];
} {
  const tokens = lexicalTokens(query);
  const lower = query.toLowerCase();
  const reasons: string[] = [];

  const scores: Record<QueryIntent, number> = {
    entity: 0.3, temporal: 0, causal: 0, relational: 0, procedural: 0, constraint: 0, composite: 0,
  };

  const count = (set: Set<string>) => tokens.filter((token) => set.has(token)).length;
  const countMatches = (pattern: RegExp) => query.match(pattern)?.length ?? 0;

  const strongTemporalHits = count(TEMPORAL_TOKENS_STRONG) + countMatches(ZH_TEMPORAL);
  const weakTemporalHits = count(TEMPORAL_TOKENS_WEAK);
  const temporalHits = strongTemporalHits + weakTemporalHits;

  if (strongTemporalHits > 0) {
    scores.temporal += 0.45 * Math.min(2, strongTemporalHits);
    const matched = [...tokens.filter((t) => TEMPORAL_TOKENS_STRONG.has(t)), ...(query.match(ZH_TEMPORAL) ?? [])];
    reasons.push(`temporal tokens: ${matched.join(", ")}`);
  }
  // Weak tokens only count in bulk. One "when" is grammar; two or more co-occurring temporal words is a
  // question about time ("when was the timeout changed before").
  if (weakTemporalHits >= 2) {
    scores.temporal += 0.2;
    reasons.push(`several weak temporal tokens: ${tokens.filter((t) => TEMPORAL_TOKENS_WEAK.has(t)).join(", ")}`);
  }

  // A real time expression is much stronger evidence than any word.
  const expressions: string[] = [];
  let resolvedExpressions = 0;
  for (const candidate of extractTimeExpressions(query)) {
    try {
      const parsed = parseTimeExpression(candidate, now);
      expressions.push(parsed.iso);
      resolvedExpressions++;
      scores.temporal += 0.5;
      reasons.push(`time expression "${candidate}" -> ${parsed.iso}`);
    } catch {
      // Not a time expression after all; the token score still applies.
    }
  }
  if (resolvedExpressions === 0 && strongTemporalHits === 0 && weakTemporalHits > 0) {
    reasons.push("weak temporal tokens without a resolvable time expression");
  }

  const causalHits = count(CAUSAL_TOKENS) + countMatches(ZH_CAUSAL);
  if (causalHits > 0) {
    scores.causal += 0.5 * Math.min(2, causalHits);
    const matched = [...tokens.filter((t) => CAUSAL_TOKENS.has(t)), ...(query.match(ZH_CAUSAL) ?? [])];
    reasons.push(`causal tokens: ${matched.join(", ")}`);
  }

  const proceduralHits = count(PROCEDURAL_TOKENS) + countMatches(ZH_PROCEDURAL);
  if (proceduralHits > 0) {
    scores.procedural += 0.4 * Math.min(2, proceduralHits);
    const matched = [...tokens.filter((t) => PROCEDURAL_TOKENS.has(t)), ...(query.match(ZH_PROCEDURAL) ?? [])];
    reasons.push(`procedural tokens: ${matched.join(", ")}`);
  }

  const constraintHits = count(CONSTRAINT_TOKENS) + countMatches(ZH_CONSTRAINT);
  if (constraintHits > 0) {
    scores.constraint += 0.5 * Math.min(2, constraintHits);
    const matched = [...tokens.filter((t) => CONSTRAINT_TOKENS.has(t)), ...(query.match(ZH_CONSTRAINT) ?? [])];
    reasons.push(`constraint tokens: ${matched.join(", ")}`);
  }
  const proposedAction = /(?:^|[,:;]\s*)(?:can|could|may|should)\s+(?:i|we)\s+(?:just\s+)?(?!just\b|find\b|see\b|look\b|check\b|read\b|know\b|recall\b|retrieve\b)\p{L}/iu;
  const asksForApproval = /^is\s+(?:it\s+(?:safe|ok(?:ay)?|acceptable|advisable|permissible)\s+to\b|[^?]{1,140}\s+(?:a|an)\s+(?:reasonable|safe|acceptable|advisable)\s+(?:approach|change|fix|idea)\b)/i;
  if (proposedAction.test(lower.trim()) || asksForApproval.test(lower.trim()) || ZH_PROPOSED_ACTION.test(query.trim())) {
    scores.constraint += 1.2;
    reasons.push("question asks whether a proposed action is acceptable");
  }

  const nested = nestedRelation(query);
  const relationalHits = count(RELATIONAL_TOKENS) + countMatches(ZH_RELATIONAL) + (nested ? 2 : 0);
  if (nested) reasons.push("nested relationship query");
  if (relationalHits > 0) {
    scores.relational += 0.4 * Math.min(2, relationalHits);
    if (!nested) {
      const matched = [...tokens.filter((t) => RELATIONAL_TOKENS.has(t)), ...(query.match(ZH_RELATIONAL) ?? [])];
      reasons.push(`relational tokens: ${matched.join(", ")}`);
    }
  }
  if (/\bbetween\b.+\band\b/.test(lower)) {
    scores.relational += 0.3;
    reasons.push("two named ends joined by \"between ... and\"");
  }

  const identifier = IDENTIFIER.exec(query);
  if (identifier) {
    // A concrete identifier makes this a lookup for a named thing, not an exploration.
    scores.entity += 0.4;
    reasons.push(`identifier-shaped token: ${identifier[0]}`);
  }

  // A short question with no structural marker is a fact lookup. Length is a weak but honest signal:
  // "the billing timeout" is not a why-question however it is punctuated.
  if (tokens.length <= 4 && temporalHits === 0 && causalHits === 0 && constraintHits === 0) {
    scores.entity += 0.3;
    reasons.push(`short query (${tokens.length} tokens) with no structural marker`);
  }

  // Longer questions that carry no structural marker are likely exploratory, which is a walk.
  if (tokens.length >= 10 && Math.max(temporalHits, causalHits, relationalHits) === 0) {
    scores.relational += 0.2;
    reasons.push(`long query (${tokens.length} tokens) with no structural marker`);
  }

  const ranked = (Object.entries(scores) as [QueryIntent, number][])
    .filter(([intent]) => intent !== "composite")
    .sort((a, b) => (b[1] !== a[1] ? b[1] - a[1] : a[0].localeCompare(b[0])));

  const [top, second] = ranked;
  const margin = top[1] - second[1];

  // COMPOSITE IS DECIDED BY WHETHER BOTH QUESTIONS ARE REAL, not by the size of the gap.
  //
  // An earlier version promoted to composite when the top two scores were within 0.2, which is the
  // wrong rule in both directions: "why did the deploy break after the release" became composite because
  // one temporal preposition scored 0.45, while "why did the timeout change last week" was routed to
  // temporal alone even though it asks both a cause and a time. The question that matters is whether each
  // signal rests on structural evidence -- a why-token or a real time expression -- rather than on how
  // close the arithmetic happened to land.
  const strongTemporal = scores.temporal >= 0.75;
  const strongCausalOrRelational =
    (scores.causal >= 0.4 && causalHits > 0) || (scores.relational >= 0.4 && relationalHits > 0);

  if (strongTemporal && strongCausalOrRelational) {
    reasons.push(
      `both a real time bound (${scores.temporal.toFixed(2)}) and a structural relation (${Math.max(scores.causal, scores.relational).toFixed(2)}) -> composite`,
    );
    return { intent: "composite", confidence: Math.min(1, top[1] / (top[1] + 0.75)), scores, reasons };
  }

  if (top[1] === 0) {
    reasons.push("no structural signal fired; defaulting to a fact lookup");
    return { intent: "entity", confidence: 0.2, scores, reasons };
  }

  // Confidence is evidence strength, not the margin. A single weak token against nothing is not a
  // confident route, and `top / (top + 0.75)` says so: 0.30 scores 0.29, 1.00 scores 0.57, 1.40 scores
  // 0.65. The margin is reported through `scores` for a caller that wants to reason about the tie.
  void margin;
  return { intent: top[0], confidence: Math.max(0.1, Math.min(1, top[1] / (top[1] + 0.75))), scores, reasons };
}

/**
 * Extract candidate time expressions from a query.
 *
 * Deliberately narrow: the recognised shapes are the ones `parseTimeExpression` accepts, and anything
 * else is passed through and rejected there. A broader extractor that guesses would route a question to
 * the temporal path on a phrase that is not a time at all.
 */
function extractTimeExpressions(query: string): string[] {
  const out: string[] = [];
  const patterns = [
    /\b\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2})?(?:Z)?)?\b/g,
    /\b(?:last|this|next)\s+(?:day|week|month|year)\b/gi,
    /\b\d{1,4}\s+(?:seconds?|minutes?|hours?|days?|weeks?)\s+ago\b/gi,
    /\b(?:yesterday|today|tomorrow)\b/gi,
    /\bin\s+\d{1,4}\s+(?:seconds?|minutes?|hours?|days?|weeks?)\b/gi,
    /\b(?:last|previous|earlier)\s+(?:week|month|year|tuesday|monday|wednesday|thursday|friday|saturday|sunday)\b/gi,
    /\d{1,4}\s*(?:个)?(?:秒|分钟|小时|天|周)(?:前|后)/g,
    /前天|昨天|今天|明天|上周|本周|下周/g,
  ];
  for (const pattern of patterns) {
    for (const match of query.matchAll(pattern)) {
      const value = match[0].trim();
      if (value && !out.includes(value)) out.push(value);
    }
  }
  return out;
}

// ---------------------------------------------------------------------------- planning

export interface RouterOptions {
  /** Graph walk cap, in nodes. Above this the walk is local. */
  fullWalkNodeLimit?: number;
  /** Candidate count per path before fusion. */
  candidateLimit?: number;
  /** Default latency ceiling for the degrade decision. */
  latencyBudgetMs?: number;
  /**
   * Pin retrieval to one path, ignoring the classifier's plan.
   *
   * A CALLER-SELECTED MODE MUST ACTUALLY WORK, or it is worse than not offering it: a client that asks for
   * `lexical` and silently receives the adaptive plan has no way to tell, and will conclude the lexical
   * path performs like the fused one. So this replaces the planned paths outright rather than reordering
   * them, and the plan's reasons say it was forced.
   *
   * The guardrail path is still appended, because rule visibility is not a ranking decision (see below).
   */
  force?: "lexical" | "graph" | "semantic" | "hybrid";
}

export const RETRIEVAL_MODES = ["auto", "blended", "routed", "lexical", "graph", "semantic", "hybrid"] as const;
export type RetrievalMode = typeof RETRIEVAL_MODES[number];

interface PlannedPaths {
  paths: RoutePath[];
  nodeBudget: number;
  maxHops: number;
  local: boolean;
}

const INTENT_PATHS: Record<QueryIntent, (context: RouteContext, options: Required<RouterOptions>) => PlannedPaths> = {
  // A fact lookup. No walk: propagating mass from a single-fact query dilutes the answer with
  // neighbours that merely cite it.
  entity: (_context, options) => ({
    paths: [
      { path: "lexical", weight: 1.0, limit: options.candidateLimit },
      { path: "entity", weight: 0.8, limit: options.candidateLimit },
    ],
    nodeBudget: 0,
    maxHops: 0,
    local: false,
  }),

  // A version question. The temporal path is first because the redirect index answers "which version
  // was effective then" directly; the walk is small and only used to reach the chain.
  temporal: (_context, options) => ({
    paths: [
      { path: "temporal", weight: 1.0, limit: options.candidateLimit },
      { path: "lexical", weight: 0.7, limit: options.candidateLimit },
      { path: "graph", weight: 0.3, limit: options.candidateLimit },
    ],
    nodeBudget: 64,
    maxHops: 2,
    local: true,
  }),

  // A why-question: this is where the walk is worth its cost.
  causal: (_context, options) => ({
    paths: [
      { path: "graph", weight: 1.0, limit: options.candidateLimit },
      { path: "lexical", weight: 0.9, limit: options.candidateLimit },
      { path: "entity", weight: 0.4, limit: options.candidateLimit },
    ],
    nodeBudget: 4_000,
    maxHops: 4,
    local: false,
  }),

  // "How are A and B related": broad and shallow rather than deep.
  relational: (_context, options) => ({
    paths: [
      { path: "graph", weight: 1.0, limit: options.candidateLimit },
      { path: "lexical", weight: 0.8, limit: options.candidateLimit },
      { path: "entity", weight: 0.6, limit: options.candidateLimit },
    ],
    nodeBudget: 2_000,
    maxHops: 3,
    local: false,
  }),

  // How-to: procedures and their guards, with a light walk for the dependencies they mention.
  procedural: (_context, options) => ({
    paths: [
      { path: "lexical", weight: 1.0, limit: options.candidateLimit },
      { path: "graph", weight: 0.6, limit: options.candidateLimit },
      { path: "entity", weight: 0.4, limit: options.candidateLimit },
    ],
    nodeBudget: 1_000,
    maxHops: 2,
    local: false,
  }),

  // Rules: the guardrail path ALWAYS runs, at full weight, independent of rank. A rule that only
  // surfaces when it ranks is a rule the retrieval can silently drop.
  constraint: (_context, options) => ({
    paths: [
      { path: "guardrail", weight: 1.0, limit: options.candidateLimit },
      { path: "lexical", weight: 1.0, limit: options.candidateLimit },
      { path: "graph", weight: 0.5, limit: options.candidateLimit },
    ],
    nodeBudget: 1_000,
    maxHops: 2,
    local: false,
  }),

  // Several questions at once: run everything and let the fusion decide.
  composite: (_context, options) => ({
    paths: [
      { path: "lexical", weight: 1.0, limit: options.candidateLimit },
      { path: "entity", weight: 0.8, limit: options.candidateLimit },
      { path: "temporal", weight: 0.8, limit: options.candidateLimit },
      { path: "graph", weight: 0.7, limit: options.candidateLimit },
      { path: "guardrail", weight: 0.5, limit: options.candidateLimit },
    ],
    nodeBudget: 2_000,
    maxHops: 3,
    local: false,
  }),
};

/**
 * Build a route plan.
 *
 * The degrade rule is stated in the reasons rather than applied silently: when the corpus is larger than
 * `fullWalkNodeLimit` the walk becomes local, and when a latency ceiling is supplied and the estimated
 * cost exceeds it the walk is dropped and the reason says so. A caller reading the plan can tell what it
 * actually ran.
 */
export function route(
  query: string,
  context: RouteContext,
  options: RouterOptions = {},
): RoutePlan {
  const resolved: Required<Omit<RouterOptions, "force">> = {
    fullWalkNodeLimit: options.fullWalkNodeLimit ?? 20_000,
    candidateLimit: options.candidateLimit ?? 30,
    latencyBudgetMs: options.latencyBudgetMs ?? 0,
  };

  const classified = classify(query, context.now);
  const planned = INTENT_PATHS[classified.intent](context, resolved as Required<RouterOptions>);
  const reasons = [...classified.reasons];

  let paths = [...planned.paths];
  let nodeBudget = planned.nodeBudget;
  let maxHops = planned.maxHops;
  let local = planned.local;

  // A FORCED MODE REPLACES THE PLAN, it does not reorder it.
  //
  // Reordering would leave the other paths in place, so a caller asking for `lexical` would still receive a
  // fused ranking and have no way to know. Replacing is the only reading under which "compare the paths"
  // means anything -- and the forced plan says so in `reasons`, so an inspection of the plan is not
  // misleading either.
  if (options.force) {
    const weight = 1.0;
    const limit = resolved.candidateLimit;
    switch (options.force) {
      case "lexical":
        paths = [
          { path: "lexical", weight, limit },
          { path: "entity", weight: 0.8, limit },
        ];
        nodeBudget = 0;
        maxHops = 0;
        local = false;
        break;
      case "graph":
        paths = [{ path: "graph", weight, limit }];
        nodeBudget = resolved.fullWalkNodeLimit;
        maxHops = 3;
        local = false;
        break;
      case "semantic":
        // Without an encoder there is no semantic path to force. Saying so beats returning an empty ranking
        // that looks like a retrieval failure.
        paths = context.hasEmbedder ? [{ path: "vector", weight, limit }] : [];
        nodeBudget = 0;
        maxHops = 0;
        local = false;
        if (!context.hasEmbedder) {
          reasons.push("mode=semantic was requested but no dense encoder is loaded: no path can run");
        }
        break;
      case "hybrid":
        paths = [
          { path: "lexical", weight, limit },
          { path: "graph", weight, limit },
          ...(context.hasEmbedder ? [{ path: "vector" as const, weight, limit }] : []),
        ];
        nodeBudget = resolved.fullWalkNodeLimit;
        maxHops = 3;
        local = false;
        break;
    }
    reasons.push(`retrieval forced to "${options.force}" by the caller: the classifier's plan was replaced`);
  }

  // A vector path with no encoder produces an empty candidate list and looks like a retrieval failure.
  if (!options.force && context.hasEmbedder) {
    paths.push({ path: "vector", weight: 0.7, limit: resolved.candidateLimit });
    reasons.push("dense encoder available: vector path added");
  } else if (!options.force) {
    reasons.push("no dense encoder loaded: vector path omitted");
  }

  // THE GUARDRAIL PATH IS UNCONDITIONAL.
  //
  // This started as "only for constraint questions", and a test caught why that is wrong: the fixture
  // asked "how many billing invoices were retried" -- classified `procedural` -- and the rule "never drop
  // a production table without a verified backup" was not injected at all. Procedural questions are
  // exactly the ones that lead to a destructive action, and a safety floor that depends on the intent
  // classifier is a floor with a hole in it sized like the classifier's mistakes.
  //
  // The intent still changes the WEIGHT, so a policy question ranks rules first while a lookup merely
  // carries them. Rule inclusion is not a ranking decision and must not be subject to one.
  const guardrailWeight = classified.intent === "constraint" || classified.intent === "composite" ? 1.0 : 0.35;
  if (!paths.some((path) => path.path === "guardrail")) {
    paths.push({ path: "guardrail", weight: guardrailWeight, limit: resolved.candidateLimit });
    reasons.push(
      guardrailWeight === 1.0
        ? "intent makes rules first-class: guardrail path at full weight"
        : "guardrail path added unconditionally: a rule must not depend on the classifier to be seen",
    );
  }

  // The walk must be affordable. Local propagation keeps the cost bounded; a full walk over a corpus
  // larger than the limit would spend the whole request on nodes with no path to the query.
  const wantsWalk = nodeBudget > 0;
  const affordableFullWalk = context.nodeCount <= resolved.fullWalkNodeLimit;
  if (wantsWalk && !affordableFullWalk) {
    local = true;
    nodeBudget = Math.min(nodeBudget, 512);
    reasons.push(
      `corpus has ${context.nodeCount} nodes (limit ${resolved.fullWalkNodeLimit}): the walk is local, budget ${nodeBudget}`,
    );
  }

  // Temporal bounds are parsed once, here, so the retrieval path receives instants rather than strings.
  let temporal: RoutePlan["temporal"];
  if (classified.intent === "temporal" || classified.intent === "composite") {
    const expressions = extractTimeExpressions(query);
    if (expressions.length > 0) {
      temporal = { expressions: [], transactionTime: null };
      for (const expression of expressions) {
        try {
          const parsed = parseTimeExpression(expression, context.now);
          temporal.expressions.push(parsed.iso);
          if (temporal.at === undefined) temporal.at = parsed.at;
        } catch {
          // Rejected by the parser; classify() already reported which ones resolved.
        }
      }
    }
  }

  // A cost ceiling, when supplied, resolves by dropping the walk -- the same order the module doc
  // states. The estimate is deliberately crude (a walk costs roughly the node budget in node visits)
  // because a precise estimate would need the graph, which is what the route is deciding whether to
  // read.
  const budget = context.latencyBudgetMs ?? resolved.latencyBudgetMs;
  if (budget > 0 && nodeBudget > 0) {
    const estimatedMs = nodeBudget / 200;
    if (estimatedMs > budget) {
      const dropped = paths.filter((path) => path.path !== "graph");
      reasons.push(
        `estimated walk cost ${estimatedMs.toFixed(1)}ms exceeds the ${budget}ms ceiling: graph path dropped`,
      );
      paths = dropped;
      nodeBudget = 0;
      maxHops = 0;
      local = false;
    }
  }

  // Deterministic order: weight descending, then name. A plan whose path order depended on object
  // iteration would make the fusion input order vary between runs.
  paths.sort((a, b) => (b.weight !== a.weight ? b.weight - a.weight : a.path.localeCompare(b.path)));

  return {
    intent: classified.intent,
    confidence: classified.confidence,
    paths,
    nodeBudget,
    maxHops,
    local,
    temporal,
    reasons,
    version: 1,
  };
}

// ---------------------------------------------------------------------------- feedback

export interface RouteOutcome {
  intent: QueryIntent;
  /** Candidates the top-ranked path produced. */
  candidates: number;
  /** Hits the caller judged relevant, when known. */
  useful?: number;
  latencyMs: number;
}

export interface RouterStats {
  routes: number;
  byIntent: Record<QueryIntent, { count: number; meanLatencyMs: number; meanUseful: number }>;
  /** Intents whose observed usefulness is below the margin the router claims for them. */
  warnings: string[];
}

/**
 * Summarise observed routes.
 *
 * This is the shape real feedback would take, and it is deliberately NOT wired into routing yet. The
 * task list calls for adjusting the router from real task feedback, and doing that before there is
 * evidence is how a heuristics table becomes untraceable folklore. What exists now is the accumulator and
 * the warning: an intent that consistently produces nothing is reported, so the next change is made
 * because of a measurement rather than a hunch.
 */
export function summariseRoutes(outcomes: RouteOutcome[]): RouterStats {
  const empty = (): { count: number; meanLatencyMs: number; meanUseful: number } => ({
    count: 0,
    meanLatencyMs: 0,
    meanUseful: 0,
  });
  const byIntent: RouterStats["byIntent"] = {
    entity: empty(), temporal: empty(), causal: empty(), relational: empty(),
    procedural: empty(), constraint: empty(), composite: empty(),
  };

  const latencySum = new Map<QueryIntent, number>();
  const usefulSum = new Map<QueryIntent, number>();

  for (const outcome of outcomes) {
    byIntent[outcome.intent].count++;
    latencySum.set(outcome.intent, (latencySum.get(outcome.intent) ?? 0) + outcome.latencyMs);
    usefulSum.set(outcome.intent, (usefulSum.get(outcome.intent) ?? 0) + (outcome.useful ?? 0));
  }

  for (const [intent, entry] of Object.entries(byIntent) as [QueryIntent, { count: number; meanLatencyMs: number; meanUseful: number }][]) {
    if (entry.count === 0) continue;
    entry.meanLatencyMs = (latencySum.get(intent) ?? 0) / entry.count;
    entry.meanUseful = (usefulSum.get(intent) ?? 0) / entry.count;
  }

  const warnings: string[] = [];
  for (const [intent, entry] of Object.entries(byIntent) as [QueryIntent, { count: number; meanUseful: number }][]) {
    // Small samples are not evidence: a single misrouted question must not rewrite the table.
    if (entry.count >= 5 && entry.meanUseful < 0.5) {
      warnings.push(`${intent}: ${entry.count} routes, mean useful ${entry.meanUseful.toFixed(2)}`);
    }
  }

  return { routes: outcomes.length, byIntent, warnings };
}

/**
 * Guardrails are carried by every plan, so this is true for any route.
 *
 * It exists rather than being inlined because callers ask the question, and answering it from `paths`
 * keeps the single source of truth in the plan. The value is now always true: the constant is the point.
 * A false here would mean a route exists that the safety floor cannot see.
 */
export function requiresGuardrails(plan: RoutePlan): boolean {
  return plan.paths.some((path) => path.path === "guardrail") || plan.intent === "constraint";
}

/** A live guardrail, as the compiler and the verifier both need it. */
export function liveGuardrails(nodes: Iterable<MemoryNode>, now: number): MemoryNode[] {
  const out: MemoryNode[] = [];
  for (const node of nodes) {
    if (!node.is_guardrail) continue;
    if (node.invalidated_at !== null) continue;
    const start = toMillis(node.valid_from);
    if (start !== null && start > now) continue;
    const end = node.valid_to === null ? null : toMillis(node.valid_to);
    if (end !== null && end <= now) continue;
    out.push(node);
  }
  return out.sort((a, b) => a.id.localeCompare(b.id));
}

/** The engine configuration a plan implies, without mutating the caller's config. */
export function configForPlan(plan: RoutePlan, base: SynPPRConfig): SynPPRConfig {
  const wantsWalk = plan.nodeBudget > 0;
  // Keep benchmark and existing SDK defaults unchanged. Experimental graph
  // weights are deterministic and intent-dependent, not a trained model.
  let selected = base;
  if (wantsWalk && base.adaptiveGraph && !base.weights) {
    const structural = plan.intent === "causal" || plan.intent === "relational" || plan.intent === "composite";
    const procedural = plan.intent === "procedural";
    selected = {
      ...base,
      weights: {
        ...DEFAULT_WEIGHTS,
        confidence: true,
        confidenceBasis: "target",
        relevance: structural || procedural,
        temporal: true,
        utility: procedural,
      },
    };
  }
  if (!wantsWalk) {
    // A zero budget means "do not walk", which the solver expresses as a single-node local subgraph
    // rather than as a special case it would have to know about.
    return { ...selected, local: { maxHops: 0, maxNodes: 0 } };
  }
  if (plan.local) {
    return { ...selected, local: { maxHops: plan.maxHops, maxNodes: plan.nodeBudget } };
  }
  return { ...selected, local: undefined };
}
