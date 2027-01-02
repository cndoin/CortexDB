/**
 * The eight core tool handlers (module 16).
 *
 * WHY THE BODIES LIVE HERE RATHER THAN IN THE TRANSPORT FILE. `server.ts` owns the SDK transport, the
 * read-only policy and the error envelope. The handlers own the semantics: what a search returns, what a
 * verify verdict means, which fields a caller must read. Keeping both in one file meant the semantics
 * could only be tested by launching an MCP client over stdio, so in practice they were tested by reading
 * them.
 *
 * Every handler takes the raw payload and a context, and returns a plain object or throws. The transport
 * decides how that becomes a response. That split is what lets these be exercised directly.
 *
 * EACH HANDLER'S JOB IS TO MAKE ITS RESULT HARD TO MISREAD. A `verdict: "UNDECIDED"` alone is ambiguous --
 * it looks like a soft pass. So the payload carries an `interpretation` string that says what it means,
 * because an agent that reads the JSON and stops there must still not conclude it was approved.
 */

import { InvalidWriteRequestId } from "../storage/operation-errors.js";
import { DENSE_INDEX_MODES, type DenseIndexMode } from "../engine/dense-index.js";
import { workerSearch } from "./search-pool.js";
import { RATED_ROUTE_PATHS, recordRouteFeedback, type RatedRoutePath } from "../storage/route-feedback.js";
import { readEntities, saveEntities } from "../storage/entity-directory.js";
import { detectFactConflicts } from "../engine/conflict.js";
import { canonicalInstant } from "../engine/temporal.js";
import { assessAnswerability, corpusVocabulary } from "../engine/retrieval-mixed.js";
import { isHistoricallyEligible } from "../engine/historical-retrieval.js";
import { RETRIEVAL_MODES, type RetrievalMode } from "../engine/router.js";
import { EDGE_KINDS, type EdgeKind } from "../engine/types.js";
import { TYPE_PROFILES } from "../engine/memory-types.js";
import { eraseFacts } from "../storage/erase.js";
import { canPromote, extractCandidates, promotedAlpha } from "../engine/learning.js";
import { listCandidates, reviewCandidate, submitCandidate, taskHistory } from "../storage/candidate-review.js";
import { importGitHistory } from "../ingest/git.js";
import { importDocuments, listDocuments } from "../ingest/documents.js";
import { parseRetentionPolicy } from "../storage/retention.js";
import type { MemoryService } from "../storage/service.js";
import { projectMutation } from "./mutations.js";
import { admitWrite } from "../storage/write-admission.js";

export interface HandlerContext {
  /** Exact application result, excluding HTTP headers and the client-supplied JSON-RPC id. */
  serializeResult?: (result: unknown) => string;
  service: MemoryService;
  now: number;
  /** Whether a real tokenizer is available; recorded in the response so a caller knows what counted. */
  countTokens?: (text: string) => number;
  signal?: AbortSignal;
  allowSearchWorker?: boolean;
  /** Transport-local signal, never serialized into the public receipt. */
  onWriteReplay?: () => void;
  /** Recheck the project grant and set the clock after asynchronous admission. */
  mayWrite?: () => boolean;
  writeClock?: () => number;
  /** Absolute monotonic request cutoff, including time spent queued. */
  deadline?: number;
}


export type ToolHandler = (
  input: Record<string, unknown>,
  context: HandlerContext,
) => Promise<Record<string, unknown>>;

/**
 * Normalise a tool payload before any handler sees it.
 *
 * WHY THIS EXISTS AT THE BOUNDARY RATHER THAN IN EACH HANDLER. Every handler reads `input.query`,
 * `input.id` and so on, so `null` and `undefined` produced `Cannot read properties of null` -- a TypeError
 * from the runtime rather than a message about the request. Measured: an MCP client sending `null` as
 * `arguments` got a stack-shaped error naming a JavaScript property, which tells it nothing about what to fix.
 *
 * A non-object payload is REFUSED rather than coerced to `{}`. Coercing would turn "you sent the wrong shape"
 * into "query is required", which is a different and misleading complaint -- the caller would add a query to a
 * payload that still had the wrong shape.
 */
export function normaliseInput(raw: unknown): Record<string, unknown> {
  if (raw === undefined || raw === null) {
    throw new Error("arguments must be an object; received " + (raw === null ? "null" : "undefined"));
  }
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error(`arguments must be an object; received ${Array.isArray(raw) ? "an array" : typeof raw}`);
  }
  // A prototype-polluted payload is not something to sanitise quietly: the handlers read named fields, and an
  // inherited `query` would let a caller supply one through the prototype chain.
  return { ...(raw as Record<string, unknown>) };
}

const requires = (input: Record<string, unknown>, field: string): string => {
  const raw = input[field];
  if (raw === undefined || raw === null) throw new Error(`${field} is required`);
  if (typeof raw !== "string") throw new Error(`${field} must be a string`);
  const value = raw.trim();
  if (value.length === 0) throw new Error(`${field} is required`);
  return value;
};

/**
 * Read an optional instant, accepting either an ISO-8601 string or epoch milliseconds.
 *
 * WHY BOTH. An MCP client sends a string; a program using the SDK often has a `number` already and would
 * otherwise have to convert it. `Date.parse(String(1750000000000))` is NaN, so the string-only version
 * rejected a perfectly good epoch with a message claiming it was not ISO-8601 -- which is true and unhelpful,
 * since the caller never claimed it was.
 *
 * A FINITE NUMBER IS STILL VALIDATED. A negative or absurd value is a caller bug, and silently treating it as
 * 1970 or as the far future would produce a query that looks answered and is not.
 */
const optionalInstant = (input: Record<string, unknown>, field: string): number | undefined => {
  const raw = input[field];
  if (raw === undefined) return undefined;

  if (typeof raw === "number") {
    if (!Number.isFinite(raw)) throw new Error(`${field} must be an ISO-8601 instant or epoch milliseconds`);
    // Milliseconds, matching `Date.now()` and every other instant in this codebase. A seconds value would be
    // ~1000x too small and land in 1970, which is the kind of silent wrong answer worth rejecting.
    if (raw < 0 || raw > 8.64e15) throw new Error(`${field} is outside the representable date range`);
    return raw;
  }

  // Use the same strict calendar/zone contract as validity writes. A bare
  // date is UTC; a full date-time must identify its offset. Never coerce
  // arbitrary request values or let Date.parse normalise an impossible date.
  if (typeof raw === "string") {
    try { return Date.parse(canonicalInstant(raw)); } catch { /* field-specific error below */ }
  }
  throw new Error(`${field} must be an ISO-8601 instant (with Z or offset for date-times) or epoch milliseconds`);
};

const edgeKinds = (input: Record<string, unknown>, field = "kinds"): EdgeKind[] | undefined => {
  if (!Array.isArray(input[field])) return undefined;
  const kinds = input[field].map(String) as EdgeKind[];
  const invalid = kinds.filter((kind) => !EDGE_KINDS.includes(kind));
  if (invalid.length > 0) throw new Error(`${field} must be drawn from ${EDGE_KINDS.join(", ")}`);
  return kinds;
};

function optionalString(input: Record<string, unknown>, field: string): string | undefined {
  const raw = input[field];
  if (raw === undefined) return undefined;
  if (typeof raw !== "string") throw new Error(field + " must be a string");
  return raw;
}

function optionalFiniteNumber(input: Record<string, unknown>, field: string): number | undefined {
  const raw = input[field];
  if (raw === undefined) return undefined;
  if (typeof raw !== "number" || !Number.isFinite(raw)) throw new Error(field + " must be a finite number");
  return raw;
}

function pageInteger(input: Record<string, unknown>, field: string, fallback: number, minimum: number): number {
  const value = optionalFiniteNumber(input, field) ?? fallback;
  if (!Number.isSafeInteger(value) || value < minimum) {
    throw new Error(field + " must be an integer greater than or equal to " + minimum);
  }
  return value;
}

// ---------------------------------------------------------------------------- memory_search

function retrievalMode(input: Record<string, unknown>): RetrievalMode {
  const mode = (input.mode ?? "auto") as RetrievalMode;
  if (!RETRIEVAL_MODES.includes(mode)) {
    throw new Error(`mode must be one of: ${RETRIEVAL_MODES.join(", ")}`);
  }
  return mode;
}

function routeForce(mode: RetrievalMode) {
  return mode === "auto" || mode === "blended" || mode === "routed" ? undefined : { force: mode };
}

/**
 * Rank facts for a query.
 *
 * Deliberately does NOT compile a context. Merging the two made the cheap question expensive -- a caller
 * who wanted ids paid for a token-budgeted envelope -- and hid the distinction that matters: search says
 * what the store knows, context fits it into what you can afford.
 */
// Every index rebuild creates a new node map. Scope the vocabulary to that
// snapshot so reviews and tenant-scoped searches never share vocabulary.
const vocabularies = new WeakMap<object, Set<string>>();
export type SearchPayload = Awaited<ReturnType<typeof searchInProcess>>;

export const search = async (input: Record<string, unknown>, context: HandlerContext): Promise<SearchPayload> => {
  // Validate before allocating a search worker as well as on the direct path.
  requires(input, "query");
  optionalFiniteNumber(input, "top_k");
  optionalFiniteNumber(input, "latency_budget_ms");
  if (context.allowSearchWorker && process.env.CORTEXDB_SEARCH_WORKERS !== undefined && process.env.CORTEXDB_SEARCH_WORKERS !== "0") {
    const profile = context.service.searchWorkerProfile(input.mode);
    const job = profile && workerSearch({ profile, input, now: context.now }, context.signal, context.service.searchWorkerLifetime);
    if (job) return { ...await job, count_mode: context.countTokens ? "tokenizer" : "estimated" };
  }
  return searchInProcess(input, context);
};

function retrievalOptions(input: Record<string, unknown>) {
  const topic = input.topic;
  const sessionId = input.session_id;
  const vectorIndex = input.vector_index as DenseIndexMode | undefined;
  if (topic !== undefined && typeof topic !== "string") throw new Error("topic must be a string");
  if (sessionId !== undefined && typeof sessionId !== "string") throw new Error("session_id must be a string");
  if (vectorIndex !== undefined && !DENSE_INDEX_MODES.includes(vectorIndex)) {
    throw new Error("vector_index must be one of: " + DENSE_INDEX_MODES.join(", "));
  }
  const scoped = topic !== undefined || sessionId !== undefined;
  if (input.use_feedback !== undefined && typeof input.use_feedback !== "boolean") throw new Error("use_feedback must be a boolean");
  const useFeedback = input.use_feedback === true;
  const mode = input.mode === undefined && (scoped || vectorIndex || useFeedback)
    ? (vectorIndex && !useFeedback ? "semantic" : "routed")
    : retrievalMode(input);
  const usePaths = mode !== "auto" && mode !== "blended";
  if ((scoped || vectorIndex) && !usePaths) throw new Error("scope and vector_index require a routed retrieval mode");
  if (vectorIndex && (mode === "graph" || mode === "lexical")) {
    throw new Error("vector_index requires a retrieval mode that can run the vector path");
  }
  if (useFeedback && mode !== "routed") throw new Error("use_feedback requires mode=routed");
  return { mode, usePaths, topic, sessionId, vectorIndex, useFeedback };
}

async function searchInProcess(input: Record<string, unknown>, { service, now, countTokens, signal }: HandlerContext) {
  const query = requires(input, "query");
  const topK = Math.max(1, Math.trunc(optionalFiniteNumber(input, "top_k") ?? 20) || 20);
  const asOf = optionalInstant(input, "as_of") ?? optionalInstant(input, "at");
  const { mode, usePaths, topic, sessionId, vectorIndex, useFeedback } = retrievalOptions(input);
  const latencyBudgetMs = optionalFiniteNumber(input, "latency_budget_ms");

  const started = performance.now();
  const routed = usePaths
    ? await service.executeRoute(query, {
        topK, now, asOf, latencyBudgetMs, router: routeForce(mode), topic, sessionId, vectorIndex, useFeedback, signal,
      })
    : undefined;
  const legacy = mode === "auto" ? service.routeQuery(query, { topK, now, asOf, latencyBudgetMs }) : undefined;
  const snapshot = routed || legacy ? undefined :
    await service.querySnapshotAsync(query, { topK, now, asOf, seedMode: "blended", signal });
  const trace = legacy?.trace ?? snapshot?.trace;
  const plan = routed?.plan ?? legacy?.plan;
  const ranked = routed?.ranked ?? trace!.ranked;
  const originalNodes = routed?.nodes ?? snapshot?.nodes ?? service.indexed.nodes;
  const effectiveTime = routed?.now ?? asOf ?? now;
  // Future vocabulary cannot be evidence for a past answer. Current requests
  // still use the whole vocabulary so retired terms can resolve redirects.
  const nodes = effectiveTime < now
    ? new Map([...originalNodes].filter(([,node]) => isHistoricallyEligible(node,effectiveTime)))
    : originalNodes;
  let vocabulary = vocabularies.get(nodes);
  if (!vocabulary) {
    vocabulary = corpusVocabulary(nodes.values());
    vocabularies.set(nodes, vocabulary);
  }
  const answerability = assessAnswerability(
    query,
    routed?.fused ?? ranked.map((entry) => ({
      id: entry.node.id,
      score: entry.score,
      contributions: [{ path: entry.via ?? "graph", rank: 0, contribution: entry.score }],
    })),
    { nodes, vocabulary },
  );

  return {
    query,
    as_of: new Date(routed?.now ?? asOf ?? now).toISOString(),
    ranked: ranked.map((entry) => ({
      id: entry.node.id,
      content: entry.node.content,
      score: Number(entry.score.toFixed(6)),
      via: entry.via ?? null,
      valid_from: entry.node.valid_from,
      memory_type: entry.node.memory_type || "SEMANTIC",
    })),
    // The verdict is here rather than buried because it changes what a caller should do with `ranked`:
    // INSUFFICIENT means the top result is a coincidence, not an answer.
    answerability: {
      verdict: answerability.verdict,
      summary: answerability.summary,
      missing_terms: answerability.missing_terms,
      signals: answerability.signals,
    },
    retrieval_mode: mode,
    ...(trace?.seedFallback ? { seed_fallback: trace.seedFallback } : {}),
    route: plan && {
      intent: plan.intent,
      confidence: Number(plan.confidence.toFixed(2)),
      paths: plan.paths.map((path) => path.path),
      reasons: plan.reasons,
      ...(routed ? { execution: routed.execution } : {}),
    },
    took_ms: Number((performance.now() - started).toFixed(2)),
    error_bound: trace?.errorBound ?? null,
    count_mode: countTokens ? "tokenizer" : "estimated",
  };
}


// ---------------------------------------------------------------------------- memory_write

function validateWriteInput(input: Record<string, unknown>): void {
  // Both REST and MCP validate the outer arguments object only.
  // Do not turn a malformed memory into a successful, different write.
  if (input.content !== undefined && typeof input.content !== "string") throw new Error("content must be a string");
  if (input.is_guardrail !== undefined && typeof input.is_guardrail !== "boolean") {
    throw new Error("is_guardrail must be a boolean");
  }
  if (input.request_id !== undefined && typeof input.request_id !== "string") {
    throw new InvalidWriteRequestId("request_id must be a string");
  }
  for (const key of ["topic", "session_id", "memory_type"] as const) {
    if (input[key] !== undefined && typeof input[key] !== "string") throw new Error(key + " must be a string");
  }
  if (input.memory_type !== undefined && !Object.hasOwn(TYPE_PROFILES, input.memory_type as string)) {
    throw new Error("memory_type must be one of: " + Object.keys(TYPE_PROFILES).join(", "));
  }
  if (input.strict_replaces !== undefined && typeof input.strict_replaces !== "boolean") {
    throw new Error("strict_replaces must be a boolean");
  }
  if (input.replaces !== undefined &&
      (!Array.isArray(input.replaces) || input.replaces.some(id => typeof id !== "string" || !id.trim()))) {
    throw new Error("replaces must be an array of non-empty fact id strings");
  }
  if (input.links !== undefined && (!Array.isArray(input.links) || input.links.some(link => {
    return !link || typeof link !== "object" || Array.isArray(link) ||
      typeof link.to !== "string" || !link.to.trim() || !EDGE_KINDS.includes(link.kind);
  }))) {
    throw new Error("links must be an array of objects with a fact id 'to' and a valid edge 'kind'");
  }
}

async function withWriter<T>(context: HandlerContext, action: (now: number) => T): Promise<T> {
  const { service, signal, writeClock, mayWrite, deadline } = context;
  const commit = () => {
    if (mayWrite && !mayWrite()) {
      throw Object.assign(new Error("Project access changed while waiting to write"), { statusCode: 403 });
    }
    // A blocked event loop can postpone the timeout callback itself.
    if (deadline !== undefined && performance.now() >= deadline) {
      throw Object.assign(new Error("request timed out"), { statusCode: 503 });
    }
    if (!writeClock) return action(context.now);
    const now = writeClock();
    return service.withPinnedClock(now, () => action(now));
  };
  return signal ? admitWrite(service.store.db, signal, commit) : commit();
}

export const write: ToolHandler = async (input, context) => {
  const { service, onWriteReplay } = context;
  validateWriteInput(input);
  const content = requires(input, "content");
  // REFUSED RATHER THAN IGNORED. A new fact is always written open-ended: it becomes true at `valid_from` and
  // nothing has closed it yet. A caller who sends `valid_to` is describing a fact that was already historical
  // when they wrote it, which is what `valid_from` plus a later `replaces` expresses -- and silently dropping
  // their field would store a fact that is still true when they meant one that is not. Measured: the first
  // version of this handler accepted `valid_to` and discarded it, so the write looked successful and the
  // resulting row answered questions the caller had explicitly closed.
  if (input.valid_to !== undefined && input.valid_to !== null) {
    throw new Error(
      "valid_to cannot be set on write: a new fact is open-ended. To record a fact that is already historical, " +
        "set valid_from and then close it with a successor using `replaces`, or invalidate it explicitly.",
    );
  }

  const payload = {
    content,
    request_id: input.request_id === undefined ? undefined : String(input.request_id),
    // An agent cannot upgrade its own write. The schema omits `source` for exactly this reason; hard-coding
    // it means a client that sends one anyway is ignored rather than trusted.
    source: "AI_INFERRED",
    is_guardrail: Boolean(input.is_guardrail),
    replaces: Array.isArray(input.replaces) ? input.replaces.map(String) : [],
    strict_replaces: input.strict_replaces as boolean | undefined,
    links: Array.isArray(input.links)
      ? (input.links as { to: string; kind: string }[]).map((link) => ({
          to: String(link.to),
          kind: link.kind as EdgeKind,
        }))
      : [],
    topic: String(input.topic ?? ""),
    session_id: String(input.session_id ?? ""),
    valid_from: input.valid_from === undefined ? undefined : String(input.valid_from),
    valid_to: input.valid_to == null ? input.valid_to : String(input.valid_to),
    ...(input.memory_type === undefined ? {} : { memory_type: String(input.memory_type) }),
  } as Parameters<MemoryService["upsert"]>[0];
  const result = await withWriter(context, () => service.upsert(payload));
  if (result.replayed) onWriteReplay?.();

  return {
    id: result.node.id,
    content: result.node.content,
    valid_from: result.node.valid_from,
    memory_type: result.node.memory_type || "SEMANTIC",
    superseded: result.superseded,
    ...(result.replacement_outcomes && {replacement_outcomes:result.replacement_outcomes}),
    source: result.node.source_authority,
    commit: result.commit,
  };
};

// ---------------------------------------------------------------------------- memory_link

export const link: ToolHandler = async (input, context) => {
  const from = requires(input, "from");
  const to = requires(input, "to");
  const kind = requires(input, "kind") as EdgeKind;
  if (!EDGE_KINDS.includes(kind)) throw new Error(`kind must be one of ${EDGE_KINDS.join(", ")}`);

  const weight = input.weight;
  if (weight !== undefined && (typeof weight !== "number" || !Number.isFinite(weight))) {
    throw new Error("weight must be a finite number");
  }
  const result = await withWriter(context, () => context.service.recordCausal(from, to, kind, weight));
  return {
    ...result,
    interpretation: result.created
      ? "the edge was created"
      : "the edge already existed; nothing was duplicated",
  };
};

// ---------------------------------------------------------------------------- memory_feedback

/**
 * Report whether an action worked.
 *
 * Negative feedback lowers activity; it does NOT invalidate. A fact that led to a bad outcome may still be
 * true, and inverting truth because an action failed would be the store learning the wrong lesson.
 */
export const feedback: ToolHandler = async (input, context) => {
  const ids = input.node_ids;
  if (ids === undefined || (Array.isArray(ids) && ids.length === 0)) throw new Error("node_ids is required");
  if (!Array.isArray(ids) || ids.some(id => typeof id !== "string" || !id.trim())) {
    throw new Error("node_ids must be an array of non-empty fact id strings");
  }

  const outcome = input.outcome === undefined ? "success" : input.outcome;
  if (outcome !== "success" && outcome !== "failure") throw new Error("outcome must be success or failure");

  const note = optionalString(input, "note") ?? "";
  const reinforced = await withWriter(context, () => context.service.reinforceNodes(ids, { outcome, note }));

  return {
    ...reinforced,
    outcome,
    interpretation:
      outcome === "success"
        ? "activity raised for these facts. Reinforce on re-observation, not on every read: reinforcing on read makes a fact permanent."
        : "activity lowered for these facts. Nothing was invalidated or deleted: a fact that contributed to a failure may still be true.",
  };
};

// ---------------------------------------------------------------------------- memory_verify

export const verify: ToolHandler = async (input, { service, now }) => {
  const action = requires(input, "action");
  const principal = optionalString(input, "principal");
  const project = optionalString(input, "project");
  const environment = optionalString(input, "environment");

  const decision = service.verifyStoredAction({ action, principal, project, environment, now });

  return {
    verdict: decision.verdict,
    // In the payload, not only the description: an agent that reads the JSON and stops there must still see
    // what UNDECIDED means.
    interpretation:
      decision.verdict === "DENY"
        ? "Do not run this. The fired rules name the violation and the matched text."
        : decision.verdict === "REQUIRE_CONFIRMATION"
          ? "A human must independently confirm this exact action. The action-bound token is correlation metadata only, not execution authorization or evidence of approval."
          : decision.verdict === "UNDECIDED"
            ? "NOT approved. A rule that could have prevented this action could not be evaluated mechanically."
            : "No applicable rule fired. This is the absence of a match, not a proof of safety.",
    summary: decision.summary,
    confirmation: decision.confirmation,
    fired: decision.fired,
    applicable: decision.applicable,
    skipped: decision.skipped,
    evaluated: decision.evaluated,
    action,
    principal: principal ?? null,
    project: project ?? null,
    environment: environment ?? null,
  };
};

// ---------------------------------------------------------------------------- memory_context

/**
 * One page of the facts a compile could not fit, with the content so the caller can actually read them.
 *
 * The `omitted` list in the main payload carries only ids and reasons, because including content there would defeat
 * the budget it was computed under. This page is the escape hatch: it returns text, and its own token count so a
 * caller can decide whether the next page fits before asking for it.
 *
 * `next_offset` is null at the end rather than the offset of a full page. A caller reading a full page and inferring
 * "there may be more" would make one extra request every time; a caller reading a short page and inferring "done"
 * would silently stop early when the total happened to be an exact multiple of the limit.
 */
function pageOmitted(
  omitted: { id: string; content: string; score: number; reason: string }[],
  options: { offset: number; limit: number; countTokens?: (text: string) => number },
) {
  const start = Math.min(options.offset, omitted.length);
  const slice = omitted.slice(start, start + options.limit);
  const next = start + slice.length;

  return {
    offset: start,
    limit: options.limit,
    total: omitted.length,
    returned: slice.length,
    // Content included here on purpose: this is the page a caller asked for, not the budgeted response.
    items: slice.map((entry) => ({
      id: entry.id,
      content: entry.content,
      score: Number(entry.score.toFixed(4)),
      reason: entry.reason,
    })),
    page_tokens: options.countTokens
      ? options.countTokens(slice.map((entry) => entry.content).join("\n"))
      : slice.reduce((sum, entry) => sum + Math.ceil(entry.content.length / 3.6), 0),
    next_offset: next < omitted.length ? next : null,
  };
}
export const context: ToolHandler = async (input, { service, now, countTokens, signal, serializeResult }) => {
  const query = requires(input, "query");
  const resultLimit = input.max_result_tokens;
  if (resultLimit !== undefined) {
    if (typeof resultLimit !== "number" || !Number.isSafeInteger(resultLimit) || resultLimit < 1) {
      throw new Error("max_result_tokens must be a positive integer");
    }
    if (!countTokens) throw new Error("max_result_tokens requires a configured tokenizer");
  }
  const maxTokens = optionalFiniteNumber(input, "max_tokens") ?? 800;
  const topK = optionalFiniteNumber(input, "top_k") ?? 20;
  const asOf = optionalInstant(input, "as_of") ?? optionalInstant(input, "at");
  if (input.route !== undefined && typeof input.route !== "boolean") throw new Error("route must be a boolean");
  const useRouter = input.route ?? true;
  const { mode, usePaths, topic, sessionId, vectorIndex, useFeedback } = retrievalOptions(input);
  if (!useRouter && mode !== "auto") throw new Error("mode must be auto when route is false");

  const budget = {
    maxTokens: Math.max(1, maxTokens),
    countTokens,
    tokenizerName: countTokens ? "model tokenizer" : undefined,
  };
  const options = {
    ...budget,
    signal,
    now,
    asOf,
    topK,
    latencyBudgetMs: optionalFiniteNumber(input, "latency_budget_ms"),
  };

  // Only the routed call carries a plan, so the two are computed separately and the plan is read from the
  // routed result rather than probed on a union.
  // PAGED RETRIEVAL OF WHAT DID NOT FIT (module 13: "omitted content is retrievable in pages").
  //
  // WHY THIS EXISTS RATHER THAN "ASK AGAIN WITH A BIGGER BUDGET". The `omitted` list told a caller that ten facts
  // did not fit and suggested a larger `max_tokens` -- which is advice, not a capability: a caller that has already
  // spent its context window cannot take it, and a caller with a hard 200-token ceiling can never retrieve fact
  // eleven. `omitted_offset` / `omitted_limit` let the same query be walked page by page, so the whole result set
  // is reachable under any budget.
  //
  // The page is returned as `omitted_page` with its own token count, so a caller can decide whether the next page
  // fits before asking for it.
  const omittedOffset = pageInteger(input, "omitted_offset", 0, 0);
  const omittedLimit = pageInteger(input, "omitted_limit", 10, 1);

  const resolved = useRouter && usePaths
    ? await service.compilePlanForResponse(query, { ...options, now, asOf, router: routeForce(mode), topic, sessionId, vectorIndex, useFeedback })
    : undefined;
  const routed = useRouter && mode === "auto" ? service.compileRouteForResponse(query, options) : undefined;
  const compiled = resolved ?? routed ?? (mode === "blended"
    ? await service.compileBlendedForResponse(query, options)
    : service.compileForResponse(query, options));
  const plan = resolved?.plan ?? routed?.plan;

  const result = {
    context: compiled.text,
    max_tokens: compiled.maxTokens,
    response_tokens: compiled.responseTokens,
    tokenizer: compiled.tokenizer,
    // First field a caller should read: INFEASIBLE means the budget could not hold the rules that apply,
    // which is a budget problem rather than an answer.
    verdict: compiled.verdict,
    deficit: compiled.deficit > 0 ? compiled.deficit : undefined,
    omitted_count: compiled.omitted.length,
    omitted: compiled.omitted.map((entry) => ({ id: entry.id, reason: entry.reason })),
    // The page itself, with enough metadata to walk the whole set: a caller reads `next_offset === null` to know it
    // is done rather than guessing from a short page.
    omitted_page: pageOmitted(compiled.omitted, { offset: omittedOffset, limit: omittedLimit, countTokens }),
    deduplicated_count: compiled.deduplicated.length,
    adjustments: compiled.adjustments,
    blocks: compiled.blocks,
    route: plan
      ? {
          intent: plan.intent,
          confidence: Number(plan.confidence.toFixed(2)),
          paths: plan.paths.map((path) => path.path),
          reasons: plan.reasons,
          ...(resolved ? { execution: resolved.execution } : {}),
        }
      : undefined,
    now: asOf === undefined ? undefined : new Date(asOf).toISOString(),
  };
  if (typeof resultLimit === "number" && countTokens) {
    const tokens = countTokens(serializeResult ? serializeResult(result) : JSON.stringify(result));
    if (!Number.isSafeInteger(tokens) || tokens < 0) throw new Error("Invalid tokenizer result");
    if (tokens > resultLimit) {
      throw new Error(`Complete result requires ${tokens} tokens, exceeding max_result_tokens=${resultLimit}. Reduce max_tokens or omitted_limit.`);
    }
  }
  return result;
};

// ---------------------------------------------------------------------------- memory_history

export const history: ToolHandler = async (input, { service, now }) => {
  const wantsCommits = Boolean(input.commits);

  if (wantsCommits) {
    const limit = Number(input.limit ?? 20);
    if (!Number.isFinite(limit)) throw new Error("limit must be a number");
    const since = optionalInstant(input, "since");
    const commits = service.log(Math.min(200, Math.max(1, Math.trunc(limit))));
    const filtered =
      since === undefined
        ? commits
        : commits.filter((commit) => {
            const at = Date.parse(String((commit as { created_at?: string }).created_at ?? ""));
            return Number.isFinite(at) && at >= since;
          });
    return {
      commits: filtered,
      since: input.since ?? null,
      interpretation:
        "This is the store's own ledger: it says what was recorded, not whether the recorded fact was true. Use memory_manage op=conflicts for that.",
    };
  }

  const id = input.id === undefined ? undefined : String(input.id);
  if (id) {
    // `service.history` already returns `{ versions, replacements, conflicts }`, so spreading it under a
    // `versions` key produced `versions: { versions: [...] }`. A caller reading `versions[0]` would get the
    // outer object's first element -- undefined -- and conclude the fact had no history.
    if (input.follow_replacements !== undefined && typeof input.follow_replacements !== "boolean") {
      throw new Error("follow_replacements must be a boolean");
    }
    const chain = service.history(id, { now, followReplacements: input.follow_replacements === true });
    return { id, ...chain };
  }

  const topic = input.topic === undefined ? undefined : String(input.topic);
  const from = optionalInstant(input, "from");
  const to = optionalInstant(input, "to");

  const chains = service.topicTimelines({ now, topic });

  // Filtering on VALID time, not recorded time: "what was true between these instants" is about the world.
  const filtered =
    from === undefined && to === undefined
      ? chains
      : Object.fromEntries(
          Object.entries(chains).map(([key, entries]) => [
            key,
            entries.filter((entry) => {
              const start = Date.parse(entry.valid_from);
              const end = entry.valid_to === null ? Number.POSITIVE_INFINITY : Date.parse(entry.valid_to);
              if (from !== undefined && end <= from) return false;
              if (to !== undefined && start >= to) return false;
              return true;
            }),
          ]),
        );

  return { topic: topic ?? null, from: input.from ?? null, to: input.to ?? null, chains: filtered };
};

// ---------------------------------------------------------------------------- memory_manage

function maintenanceIds(input: Record<string, unknown>, op: string): string[] {
  if (input.ids !== undefined &&
      (!Array.isArray(input.ids) || input.ids.some(id => typeof id !== "string" || !id.trim()))) {
    throw new Error("ids must be an array of non-empty fact id strings");
  }
  if (input.id !== undefined && (typeof input.id !== "string" || !input.id.trim())) {
    throw new Error("id must be a non-empty fact id string");
  }
  const ids = Array.isArray(input.ids) ? input.ids : input.id === undefined ? [] : [input.id as string];
  if (ids.length === 0) throw new Error("ids is required for op=" + op);
  return ids;
}

function maintenanceCommitId(input: Record<string, unknown>): number {
  const id = input.commit_id;
  if (typeof id !== "number" || !Number.isSafeInteger(id) || id <= 0) {
    throw new Error("commit_id must be an integer greater than zero and within the safe numeric range");
  }
  return id;
}

export const manage: ToolHandler = async (input, context) => {
  const op = requires(input, "op");
  const run = (now: number) => manageSync(input, op, context.service, now);
  return projectMutation("memory_manage", { op }) ? withWriter(context, run) : run(context.now);
};

function manageSync(input: Record<string, unknown>, op: string, service: MemoryService, now: number): Record<string, unknown> {

  switch (op) {
    case "route_feedback": {
      const query = input.query;
      const path = input.path as RatedRoutePath;
      const requestId = input.request_id;
      const helpful = input.helpful;
      if (typeof query !== "string" || !query.trim() || query.length > 4096) throw new Error("query must contain 1–4096 characters");
      if (!RATED_ROUTE_PATHS.includes(path)) throw new Error("path must be one of: " + RATED_ROUTE_PATHS.join(", "));
      if (typeof requestId !== "string" || !/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(requestId)) {
        throw new Error("request_id must be a UUID");
      }
      if (typeof helpful !== "boolean") throw new Error("helpful must be a boolean");
      return recordRouteFeedback(service.store.db, { query, path, helpful, requestId: requestId.toLowerCase(), now });
    }
    case "stats": {
      const stats = service.stats() as Record<string, unknown>;
      if (!input.topics) return stats;
      const byTopic: Record<string, number> = Object.create(null);
      for (const node of service.indexed.nodes.values()) {
        byTopic[node.topic || "(none)"] = (byTopic[node.topic || "(none)"] ?? 0) + 1;
      }
      return { ...stats, by_topic: { ...byTopic } };
    }

      case "import-docs": {
        // MODULE 10's bulk document half. Like `capture` and `import-git`, this returns CANDIDATES and writes nothing.
        //
        // `dryRun` lists what WOULD be read without reading it. A user pointing at a directory wants to know the file count
        // before the extraction runs, and a preview is the only way to answer that without paying for it.
        const paths = Array.isArray(input.paths)
          ? input.paths.map(String)
          : input.path === undefined
            ? []
            : [String(input.path)];
        if (paths.length === 0) throw new Error("paths is required for op=import-docs");

        if (input.dry_run === true) {
          const listing = listDocuments({ paths, maxFiles: input.max_files === undefined ? undefined : Number(input.max_files) });
          return {
            dryRun: true,
            files: listing.files.map((path) => path.replace(`${process.cwd()}/`, "").replace(`${process.cwd()}\\`, "")),
            skipped: listing.skipped,
            note: `${listing.files.length} file(s) would be read. Nothing was read and nothing was written.`,
          };
        }

        const imported = importDocuments({
          paths,
          maxFiles: input.max_files === undefined ? undefined : Number(input.max_files),
          maxFileBytes: input.max_file_bytes === undefined ? undefined : Number(input.max_file_bytes),
          now,
        });
        if (imported.error !== undefined) return { read: 0, candidates: [], error: imported.error };
        return {
          read: imported.read.length,
          skipped: imported.skipped,
          candidates: imported.candidates,
          note:
            imported.candidates.length === 0
              ? "No candidates were extracted. Nothing was written."
              : `Extracted ${imported.candidates.length} candidate(s) from ${imported.read.length} file(s). Nothing was written. ` +
                `Promote one with memory_manage op=promote, citing its source file as evidence.`,
        };
      }
      case "import-git": {
        // MODULE 10's git half. Like `capture`, this returns CANDIDATES and writes nothing: a commit subject is a note to
        // oneself, not a verified statement, and promoting it stays a separate evidenced act.
        //
        // `now` is the clock the candidates are stamped with, NOT the commits' own dates -- those become the text's
        // provenance (the sha) and are reported in `commits`, so a reviewer can tell when a fact was authored from when it
        // was read.
        const imported = importGitHistory({
          cwd: input.cwd === undefined ? undefined : String(input.cwd),
          limit: input.limit === undefined ? undefined : Number(input.limit),
          range: input.range === undefined ? undefined : String(input.range),
          paths: Array.isArray(input.paths) ? input.paths.map(String) : undefined,
          now,
        });
        if (imported.error !== undefined) {
          // Returned rather than thrown: "this directory is not a git repository" is an answer a caller can act on, and a
          // thrown error over MCP loses the distinction between that and a malformed request.
          return { commits: 0, candidates: [], error: imported.error };
        }
        return {
          commits: imported.commits.length,
          candidates: imported.candidates,
          note:
            imported.candidates.length === 0
              ? "No candidates were extracted. Nothing was written: a commit message often says \"fix bug\" and nothing more."
              : `Extracted ${imported.candidates.length} candidate(s) from ${imported.commits.length} commit(s). Nothing was ` +
                `written. Promote one with memory_manage op=promote, citing its commit as evidence.`,
        };
      }
      case "capture": {
      // MODULE 10's capture half, exposed rather than left as a library nobody calls.
      //
      // WHAT IT RETURNS AND WHAT IT REFUSES TO DO. Extraction produces CANDIDATES with a confidence and the reason
      // each was extracted. Nothing is written. A caller that wants a candidate to become a fact must call
      // `op=promote` with evidence, because a system where extraction equals belief is a store full of an agent's
      // guesses holding the same standing as things the user said -- and three months later nobody can tell them
      // apart.
      //
      // Deterministic on purpose: same text, same now, same list. No model is called, so a disagreement can be
      // located in a pattern rather than in a sampling temperature.
      const text = String(input.text ?? input.content ?? "");
      if (text.trim().length === 0) throw new Error("op=capture requires `text` to extract from");

      const candidates = extractCandidates(text, String(input.provenance ?? "conversation"), {
        now: optionalInstant(input, "as_of") ?? now,
      });

      return {
        candidates: candidates.map((candidate) => ({
          id: candidate.id,
          content: candidate.content,
          confidence: candidate.confidence,
          because: candidate.because,
          state: candidate.state,
          established_by: candidate.established_by,
          // `injection` is attached at runtime by the extractor when the sentence reads as an instruction. It is
          // not on the interface, so it is read through a narrow cast rather than widening the type for one field
          // that only the capture path produces.
          ...((candidate as { injection?: string[] }).injection === undefined
            ? {}
            : { injection: (candidate as { injection?: string[] }).injection }),
        })),
        candidate_count: candidates.length,
        // The distinction a caller must not miss, stated in the payload because a reader who stops at the array
        // would otherwise assume these are now memories.
        stored: 0,
        note:
          candidates.length === 0
            ? "Nothing in this text matched a capture signal. No candidates were produced and nothing was stored."
            : `${candidates.length} candidate(s) extracted. NONE ARE STORED and none are searchable: a candidate becomes a fact only through op=promote with evidence (test, commit, user or runtime).`,
      };
    }

    case "entity_list":
      return readEntities(service);
    case "entity_save":
      return saveEntities(service, input);
    case "task_history":
      return taskHistory(service, input, now);
    case "candidate_submit":
      return submitCandidate(service, input, now);
    case "candidate_list": {
      const state = input.state ?? "pending";
      const after = input.after ?? "";
      const limit = input.limit ?? 25;
      if (state !== "pending" && state !== "approved" && state !== "rejected") throw new Error("Candidate state must be pending, approved or rejected.");
      if (typeof after !== "string" || after.length > 36 || typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > 100) {
        throw new Error("Candidate pagination requires a valid cursor and a limit from 1 to 100.");
      }
      return listCandidates(service, state, after, limit);
    }
    case "candidate_review": {
      const id = requires(input, "id");
      const decision = input.decision;
      if (decision !== "approve" && decision !== "reject") throw new Error("decision must be approve or reject.");
      return reviewCandidate(service, id, decision, input, now);
    }
    case "promote": {
      // MODULE 11's verification half. Promotion is HARD and rejection is easy, deliberately: a wrong fact damages
      // every future answer that touches it and is invisible, while a rejected candidate costs one review.
      //
      // The evidence set is closed. `canPromote` refuses anything outside {test, commit, user, runtime}, because
      // "the model was confident" is not evidence and a system that accepts it can always justify itself.
      const id = String(input.id ?? input.candidate_id ?? "");
      const content = String(input.content ?? "");
      if (content.trim().length === 0) throw new Error("op=promote requires the candidate `content`");

      const evidence = Array.isArray(input.evidence) ? input.evidence : [];
      const candidate = {
        id: id || `cand_${content.length}`,
        content,
        provenance: String(input.provenance ?? "conversation"),
        confidence: Number(input.confidence ?? 0.5),
        because: "supplied for promotion",
        state: "candidate" as const,
        // `at` is required by the Evidence interface and is not optional for a reason: an evidence record with no
        // timestamp cannot be checked for staleness, and a 90-day-old test result is not evidence about today.
        established_by: evidence.map((item) => {
          const record = item as { kind?: string; ref?: string; at?: string };
          return {
            kind: String(record.kind ?? ""),
            ref: String(record.ref ?? ""),
            at: String(record.at ?? new Date(now).toISOString()),
          };
        }),
        digest: content,
        captured_at: new Date(now).toISOString(),
      };

      const verdict = canPromote(candidate as never, { now });

      if (!verdict.promote) {
        // NOT promoted, and the reason is the payload. A caller told only "false" would retry with the same
        // evidence, or worse, write the fact directly and bypass the gate the message exists to enforce.
        return {
          promoted: false,
          reason: verdict.reason,
          candidate_id: candidate.id,
          evidence_supplied: candidate.established_by,
          note: "The candidate remains a candidate. Supply evidence from {test, commit, user, runtime} and try again.",
        };
      }

      // Promoted: written as a fact whose alpha is CAPPED below a user statement (0.58 vs 0.6), so an extraction
      // corroborated twice can rank as well as something the user said and never better.
      const alpha = promotedAlpha(candidate as never);
      const written = service.upsert({
        content,
        source: "AI_INFERRED",
        inferredAlpha: alpha,
        ...(input.topic === undefined ? {} : { topic: String(input.topic) }),
      });

      return {
        promoted: true,
        reason: verdict.reason,
        candidate_id: candidate.id,
        node_id: written.node.id,
        commit: written.commit,
        alpha,
        evidence_supplied: candidate.established_by,
        // Stated so the caller knows the ceiling is a design decision rather than a rounding artefact.
        note: `Promoted with alpha ${alpha}, which is capped below the 0.6 a user statement receives. Evidence made this a fact; it did not make it a user's word.`,
      };
    }
      case "archive": {
        // THE MECHANISM `retention` ONLY ADVISED. `op=retention` reports what a policy WOULD do and refuses to act, which is
        // correct for an automatic rule. This op is the human decision that follows: a named set of facts, archived now,
        // reversibly.
        //
        // `archived: false` restores. One op rather than two, because archiving and restoring are the same edit and separate
        // ops would drift.
        const ids = maintenanceIds(input, "archive");
        if (input.archived !== undefined && typeof input.archived !== "boolean") {
          throw new Error("archived must be a boolean");
        }
        const result = service.archive(ids, {
          archived: input.archived === false ? false : true,
          at: now,
        });
        return {
          ...result,
          // The refusals are reported, not thrown: a batch caller needs to know which rows were skipped and why, and the two
          // reasons (guardrail, already archived) are not errors.
          note:
            result.archived + result.restored === 0
              ? "Nothing changed. See `skipped` for why each id was left alone."
              : "Archiving hides a fact from retrieval. It stays readable through memory_history and export, and can be undone " +
                "with archived: false.",
        };
      }
      case "retention": {
      // A PLAN, not an application. `memory_manage op=retention` answers "what would this policy remove",
      // because the question an operator needs answered before approving a deletion schedule is exactly that.
      // Applying it is not implemented, deliberately: an automated `erase` needs the same explicit confirmation
      // as `op=erase`, and a retention rule able to destroy history a human never approved is worse than no
      // retention feature at all.
      const spec = input.policy === undefined ? undefined : String(input.policy);
      const policy = parseRetentionPolicy(spec);
      const plan = service.planRetention(policy, { now: optionalInstant(input, "as_of") ?? now });

      return {
        ...plan,
        applied: false,
        // Stated in the payload, not only in the docs: a caller that reads the JSON and stops there must not
        // conclude anything was deleted.
        note:
          plan.decisions.length === 0
            ? "Nothing matched. No data was changed. This operation only reports."
            : [
                "NOTHING WAS CHANGED. Review each decision separately.",
                plan.summary.archive ? `For the ${plan.summary.archive} archive decision(s), use op=archive with only the reviewed archive IDs. This is reversible.` : "",
                plan.summary.erase ? `The ${plan.summary.erase} erase decision(s) require separate explicit approval. Only op=erase permanently deletes data. Never include archive IDs.` : "",
              ].filter(Boolean).join(" "),
      };
    }

    case "conflicts": {
      const asOf = optionalInstant(input, "as_of") ?? now;
      const topic = input.topic === undefined ? undefined : String(input.topic);
      const entities = input.entities === undefined ? readEntities(service).entities : input.entities;
      const report = detectFactConflicts(
        service.allNodesAsNodes().filter((node) => topic === undefined || node.topic === topic),
        asOf,
        { entities: Array.isArray(entities) && !entities.length ? undefined : entities },
      );

      const minimum = String(input.severity ?? "all");
      const order: Record<string, number> = { critical: 0, warning: 1, info: 2, all: 3 };
      if (!(minimum in order)) throw new Error("severity must be critical, warning, info or all");
      const conflicts =
        minimum === "all"
          ? report.conflicts
          : report.conflicts.filter((conflict) => order[conflict.severity] <= order[minimum]);

      return {
        conflicts,
        counts: report.counts,
        undecided_pairs: report.undecided.length,
        // A clean report is not a clean corpus: the extractor cannot parse everything, and the nodes it
        // could not read are listed rather than dropped.
        unparsed_count: report.unparsed.length,
        unparsed: report.unparsed.slice(0, 50),
        examined: report.examined,
        interpretation:
          report.conflicts.length === 0
            ? report.unparsed.length > 0
              ? `No conflict detected, but ${report.unparsed.length} of ${report.examined} facts yielded no assertion. A clean report here does not mean a consistent store.`
              : "No conflict detected among the facts the extractor could read."
            : `${report.counts.critical} critical, ${report.counts.warning} warning, ${report.counts.info} informational. Nothing has been resolved: each suggestion is a proposal.`,
      };
    }

    case "related": {
      const id = requires(input, "id");
      if (!service.indexed.nodes.has(id)) throw new Error(`no such fact: ${id}`);
      const direction = String(input.direction ?? "out");
      if (!["out", "in", "both"].includes(direction)) throw new Error("direction must be out, in or both");

      const result = service.related(id, {
        direction: direction as "out" | "in" | "both",
        depth: input.depth === undefined ? 2 : Number(input.depth),
        kinds: edgeKinds(input),
      });

      return {
        ...result,
        interpretation:
          result.nodes.length === 0
            ? "No edge reached another fact within the requested depth and kinds. That is not evidence that no relationship exists: an indirect call the engine cannot resolve is absent from a static walk."
            : result.truncated
              ? "Stopped at the depth cap with facts still reachable. Ask again with a larger depth if the far side matters."
              : `Reached ${result.nodes.length} fact(s).`,
      };
    }

    case "rollback": {
      const commitId = maintenanceCommitId(input);
      return service.rollback(commitId) as unknown as Record<string, unknown>;
    }

    case "rollback_preview": {
      const commitId = maintenanceCommitId(input);

      const { affected, diff } = service.store.db.transaction(() => ({
        affected: service.store.rollbackCandidates(commitId),
        diff: service.diff(commitId),
      }))();

      return {
        would_revert_commits: affected.length,
        commits: affected.map((entry) => ({ id: entry.id, message: entry.message })),
        changes_in_target_commit: diff.changes,
        note: "Nothing was changed. Rollback replays these operations in reverse.",
      };
    }

    case "erase": {
      // ERASURE IS NOT INVALIDATION, and conflating them is the mistake this op exists to avoid. Invalidation
      // keeps history on purpose; erasure removes every copy in this database. The report names what remains
      // outside it, because a backup taken last week still holds the text and saying otherwise would be false.
      const ids = maintenanceIds(input, "erase");
      if (input.include_chain !== undefined && typeof input.include_chain !== "boolean") {
        throw new Error("include_chain must be a boolean");
      }
      if (input.reason !== undefined && typeof input.reason !== "string") {
        throw new Error("reason must be a string");
      }
      if (input.confirm !== true) {
        throw new Error(
          "op=erase requires confirm: true. It cannot be undone: unlike invalidation, there is no history to restore.",
        );
      }

      const report = eraseFacts(
        service.store.db,
        ids.map((id) => ({
          id,
          include_chain: Boolean(input.include_chain),
          reason: input.reason === undefined ? undefined : String(input.reason),
        })),
        { now, encryptionKey: service.store.encryptionKeyForLedger },
      );
      if (report.erased.length) service.refresh(now);
      return report as unknown as Record<string, unknown>;
    }

    default:
      throw new Error(`unknown op: ${op}`);
  }
}

/** The dispatch table, so the transport has no switch and a new tool cannot be half-wired. */
export const HANDLERS: Record<string, ToolHandler> = {
  memory_search: search,
  memory_write: write,
  memory_context: context,
  memory_history: history,
  memory_link: link,
  memory_feedback: feedback,
  memory_verify: verify,
  memory_manage: manage,
};
