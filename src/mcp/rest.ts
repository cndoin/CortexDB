/**
 * REST API over the same handlers the MCP tools use (module 16).
 *
 * WHY A REST SURFACE AT ALL WHEN MCP EXISTS. MCP is a protocol for a model talking to a tool. It is the wrong shape
 * for a build script, a CI job, a dashboard, a Python client or `curl`, and every one of those is a real consumer of
 * a memory engine. This module adds a plain HTTP surface without adding a second implementation: both go through
 * `HANDLERS`, so a behaviour fixed in one is fixed in both, and a divergence would be a visible test failure rather
 * than two code paths drifting.
 *
 * FOUR DECISIONS THAT ARE THE WHOLE MODULE:
 *
 *   1. ONE IMPLEMENTATION. Every route dispatches into `HANDLERS[name]`. There is no REST-specific memory logic to
 *      get out of sync, and the same `normaliseInput` guard rejects a malformed payload identically.
 *
 *   2. THE SAME AUTH RULE AS MCP. A non-loopback bind without a token is refused at startup, not warned about.
 *      A shared memory database reachable from the network without authentication is a write target; the failure
 *      mode is not "someone reads my notes" but "someone rewrites what my agent believes".
 *
 *   3. A REQUEST BODY CEILING AND A TIMEOUT. An unbounded body is a memory exhaustion path, and an unbounded handler
 *      is a hung connection. Both are cheap to add and both are the kind of thing that is only noticed in an
 *      incident.
 *
 *   4. ERRORS ARE TYPED, NOT 500. A handler that throws because the caller sent a bad field is a 400 with the
 *      message. Only an unexpected throw is a 500, and it does not echo the stack to the client.
 *
 */

import { listenHttp } from "./listen.js";
import { isLoopbackHost, requestOriginAllowed } from "./request-origin.js";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { timingSafeEqual } from "node:crypto";

import { HANDLERS } from "./handlers.js";
import { RateLimiter, type RateLimitOptions } from "./rate-limit.js";
import { WorkQueue, workQueueFromEnv, type WorkQueueOptions } from "./work-queue.js";
import { createHash } from "node:crypto";
import { normaliseInput } from "./handlers.js";
import { commitEvent, type WebhookDispatcher } from "./webhooks.js";
import { CORE_TOOLS } from "./tools.js";
import type { TenantAccess } from "./tenancy.js";
import type { HandlerContext } from "./handlers.js";
import { prepareTokenizer } from "../engine/local-tokenizer.js";
import { knownRejection } from "./error-response.js";
import { operationErrorInfoSchema, rejectionInfo } from "./error-contract.js";
import { parseUniqueJson } from "../sdk/unique-json.js";

/** Every route, in one place, so the OpenAPI document and the router cannot disagree. */
export const REST_ROUTES = [
  { method: "GET", path: "/health", tool: null, description: "Liveness and version. No store access." },
  { method: "POST", path: "/v1/search", tool: "memory_search", description: "Unified retrieval." },
  { method: "POST", path: "/v1/write", tool: "memory_write", description: "Store or correct a fact." },
  { method: "POST", path: "/v1/context", tool: "memory_context", description: "Compile a task context." },
  { method: "POST", path: "/v1/history", tool: "memory_history", description: "Versions and evidence." },
  { method: "POST", path: "/v1/link", tool: "memory_link", description: "Link two facts." },
  { method: "POST", path: "/v1/feedback", tool: "memory_feedback", description: "Record an outcome." },
  { method: "POST", path: "/v1/verify", tool: "memory_verify", description: "Check an action against guardrails." },
  { method: "POST", path: "/v1/manage", tool: "memory_manage", description: "Authorised maintenance." },
] as const;

/**
 * The OpenAPI document, generated FROM `REST_ROUTES` rather than written beside it.
 *
 * A hand-maintained spec drifts the first time a route is added, and a stale spec is worse than none: a client
 * generated from it calls an endpoint that no longer exists. Generating it from the same array the router uses means
 * the two cannot disagree.
 */
export function openApiDocument(options: { version?: string } = {}): Record<string, unknown> {
  const paths: Record<string, unknown> = {};
  const errorEnvelope = { "application/json": { schema: { $ref: "#/components/schemas/CortexErrorEnvelope" } } };
  for (const route of REST_ROUTES) {
    const entry = (paths[route.path] ?? {}) as Record<string, unknown>;
    const schema = route.tool === "memory_search" || route.tool === "memory_context"
      ? CORE_TOOLS.find(({ name }) => name === route.tool)!.inputSchema
      : { type: "object", additionalProperties: true };
    entry[route.method.toLowerCase()] = {
      summary: route.description,
      ...(route.tool === null
        ? {}
        : {
            requestBody: {
              required: false,
              content: { "application/json": { schema } },
            },
            responses: {
              "200": {
                description: `Result of the ${route.tool} handler, wrapped as {result}`,
                content: { "application/json": { schema: { type: "object" } } },
              },
              // MEASURED DEFECT this replaces: the document declared 400 and 401 only, while the router had been
              // returning 404, 405, 413, 429 and 503 for rounds. A client generated from this spec would have no branch
              // for any of them -- it would treat a rate limit as an unknown error, and a refused body as a crash.
              //
              // The list below is every status `clientErrorStatus` can produce plus the two the request path emits
              // directly, which is why it is written beside the router rather than in a separate spec file: the whole
              // point of generating the document from the route table is that the two cannot disagree.
              "400": { description: "Invalid request or write-key conflict. Only recognized error_info proves rejection.", content: errorEnvelope },
              "401": { description: "A bearer token is required and was missing or wrong" },
              "403": { description: "Request origin or project access was denied" },
              "404": { description: "No route matches this path and method combination" },
              "405": { description: "The path exists but not for this method" },
              ...(route.tool === "memory_write" ? {
                "409": { description: "Strict correction predecessor is no longer eligible; refresh current memory before deciding whether to retry. No correction was committed.", content: errorEnvelope },
              } : route.tool === "memory_manage" ? {
                "409": { description: "The candidate already has the opposite final review decision; refresh its state. No new decision was committed.", content: errorEnvelope },
              } : {}),
              "413": { description: "The request body exceeded maxBodyBytes" },
              "429": {
                description:
                  "The client is over its request allowance. The request was NOT executed; retry after retry_after_ms. " +
                  "Headers: Retry-After (seconds), X-RateLimit-Limit, X-RateLimit-Remaining.",
                content: errorEnvelope,
                headers: {
                  "retry-after": {
                    description: "Whole seconds until at least one request is available",
                    schema: { type: "integer" },
                  },
                  "x-ratelimit-limit": {
                    description: "The request allowance this client is held to",
                    schema: { type: "integer" },
                  },
                },
              },
              "500": { description: "Unexpected server failure; mutation outcome may be unknown", content: errorEnvelope },
              "503": { description: "Queue or writer admission refusal (known error_info) or deadline expiration (outcome may be unknown)", content: errorEnvelope },
            },
          }),
    };
    paths[route.path] = entry;
  }

  return {
    openapi: "3.1.0",
    info: {
      title: "CortexDB memory API",
      version: options.version ?? "0.1.0",
      description:
        "Local-first temporal memory for AI agents. Every route dispatches into the same handler the MCP tools use, " +
        "so this surface cannot diverge from the tool surface in behaviour.",
    },
    // The version contract, declared in the document rather than only in the router. A client generated from this spec
    // learns the parameter exists and what its values are; a spec that omitted it would produce a client that can never
    // pin a version and would break silently the day a v2 appears.
    servers: [{ url: "/", description: `API version ${API_VERSION}` }],
    paths,
    components: {
      schemas: {
        CortexErrorEnvelope: {
          type: "object", required: ["error"],
          properties: { error: { type: "string" }, error_info: operationErrorInfoSchema() },
          additionalProperties: true,
        },
      },
      securitySchemes: {
        bearer: { type: "http", scheme: "bearer" },
      },
      parameters: {
        apiVersion: {
          name: "X-API-Version",
          in: "header",
          required: false,
          description:
            `The API version the caller expects. Supported: ${SUPPORTED_API_VERSIONS.join(", ")}. A value this build does ` +
            "not serve is refused with 400 rather than silently downgraded, because a caller pinning a version depends on " +
            "that version's field names.",
          schema: { type: "string", enum: [...SUPPORTED_API_VERSIONS] },
        },
      },
    },
  };
}

/**
 * The API version this build serves.
 *
 * WHY A CONSTANT AND NOT A CONFIGURATION. A version number that an operator can change is a version number a client cannot
 * rely on: two deployments of the same build would answer differently, and a caller could not tell which contract it is
 * talking to. The version describes the shape of this build's routes and bodies, so it moves only when they do.
 */
export const API_VERSION = "1";

/**
 * Every API version this build can serve, newest last.
 *
 * One entry today. The list exists so the negotiation below has a place to grow rather than needing to be rewritten the
 * first time a v2 appears, and so `supported` in the refusal message is generated rather than remembered.
 */
export const SUPPORTED_API_VERSIONS: readonly string[] = [API_VERSION];

/**
 * Work out which version a request is asking for, from the header and the path.
 *
 * THE RULE THAT MATTERS, and the reason this is explicit rather than "just use the latest": **a client that asks for a
 * version this build does not serve must be refused, not silently downgraded.** A caller pinning `X-API-Version: 2` believes
 * it is talking to a v2 contract whose fields it depends on; answering with v1 removes or renames those fields and the
 * caller finds out through a parse error in production, or worse, through a silently wrong value. A 400 that names the
 * supported versions is the only answer that tells the truth.
 *
 * Three inputs are consulted, in this order:
 *
 *   1. `X-API-Version`, when present. Explicit intent beats a path convention.
 *   2. The path prefix, `/v1/...`. The routes are already versioned there, so a client sending no header is asking for
 *      exactly what its URL says.
 *   3. Neither present: the current version. `/health` carries no prefix and no header, and refusing it would make the
 *      liveness probe unusable.
 *
 * A malformed header is treated as a request for a version that is not served, which is the same refusal -- a client that
 * sends `X-API-Version: v1` (with a `v`) has a spelling bug, and silently accepting it would teach them that the header
 * value is free-form.
 */
export function negotiateApiVersion(
  headerValue: string | undefined,
  pathname: string
): { ok: true; version: string } | { ok: false; requested: string; supported: readonly string[] } {
  const fromHeader = headerValue?.trim();
  const fromPath = /^\/v(\d+)(?:\/|$)/.exec(pathname)?.[1];
  const requested = fromHeader !== undefined && fromHeader.length > 0 ? fromHeader : fromPath;

  if (requested === undefined) return { ok: true, version: API_VERSION };
  if (SUPPORTED_API_VERSIONS.includes(requested)) return { ok: true, version: requested };

  return { ok: false, requested, supported: SUPPORTED_API_VERSIONS };
}

export type RestServerOptions = {
  host?: string;
  port?: number;
  token?: string;
  /** Request body ceiling. A memory engine's writes are small; 1 MB is generous and bounded. */
  maxBodyBytes?: number;
  /** Per-request deadline. A handler that never returns must not hold a socket open forever. */
  requestTimeoutMs?: number;
  workQueue?: WorkQueueOptions;
  /** Optional request clock for long-running servers. Embedded callers may pin context.now. */
  clock?: () => number;
  /** Reported by /health so a client can tell which build it reached. */
  version?: string;
  /**
   * The webhook dispatcher, when the operator wants commit notifications.
   *
   * Optional and absent by default, because a notification channel is an outbound network dependency and a local-first engine
   * must be complete without one. When present, a successful write emits `commit.created` and a successful rollback emits
   * `commit.rolled-back` -- both after the handler has returned, so no delivery can fail or slow a write.
   */
  webhooks?: WebhookDispatcher;
  /**
   * Request rate limiting. ABSENT MEANS NO LIMIT, because a local single-agent setup should not be throttled by
   * default and a limit nobody configured is a surprise. The key is the bearer token when one is set, since on
   * loopback every client shares one address.
   */
  rateLimit?: RateLimitOptions;
} & ({ context: HandlerContext; tenancy?: never } | { tenancy: TenantAccess; context?: never });

export interface RunningRestServer {
  server: Server;
  port: number;
  host: string;
  close(): Promise<void>;
}



/** Read a body with a hard ceiling, so a large upload cannot exhaust memory before it is rejected. */
async function readBody(req: IncomingMessage, maxBytes: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buffer.length;
    if (total > maxBytes) {
      // Destroying the request rather than buffering and then refusing: the point of a ceiling is to stop reading.
      throw Object.assign(new Error(`request body exceeds ${maxBytes} bytes`), { statusCode: 413 });
    }
    chunks.push(buffer);
  }
  return Buffer.concat(chunks);
}

/**
 * Classify a thrown handler error as a client error or an internal one.
 *
 * MEASURED DEFECT: the first version mapped everything without an explicit `statusCode` to 500, so
 * `memory_search({})` returned "internal error" with status 500 when the truth was "query is required" and the
 * status should have been 400. A handler's validation message is the most useful thing the caller can receive, and
 * turning it into an opaque 500 both hides it and tells the caller to retry instead of fixing their request.
 *
 * Legacy handler field validation still uses plain `throw new Error(...)`, while domain state conflicts are typed.
 * The compatibility heuristic is deliberately narrow: only a message that NAMES a field or
 * states a requirement becomes a 400. Anything else stays a 500, because guessing "client error" for a real crash
 * would hide a bug from the caller and from the logs.
 */
function clientErrorStatus(error: Error): number | undefined {
  const explicit = (error as { statusCode?: number }).statusCode;
  if (typeof explicit === "number" && Number.isInteger(explicit) && explicit >= 400 && explicit <= 599) return explicit;

  const message = error.message ?? "";
  // The shapes the handlers actually produce, verified against their source rather than imagined:
  //   "<field> is required"
  //   "op must be one of ..."
  //   "<field> must be ..."
  //   "import expects ..."
  //   "not a CortexDB export ..."
  const isValidation =
    // MEASURED: `unknown op: not-a-real-op` was classified as a 500, because no pattern matched it. It is plainly a
    // bad request -- the caller sent an op the handler does not serve -- and a 500 tells them to retry a call that
    // will always fail the same way.
    /^retention (rule|action)\b/i.test(message) ||
    /\bunknown op\b/i.test(message) ||
    // MEASURED, second defect: `op=erase requires confirm: true` was also a 500. My pattern was `is required`, but the
    // handler writes `requires`. A refusal that names the missing field is a bad request whether it says "requires" or
    // "is required", and matching only one form made half the refusals look like server faults.
    /\brequires?\b/i.test(message) ||
    /\bis required\b/i.test(message) ||
    /\bmust be\b/i.test(message) ||
    /\bis not one of\b/i.test(message) ||
    /\bexpects\b/i.test(message) ||
    /\bnot a CortexDB export\b/i.test(message) ||
    /\bnot valid JSON\b/i.test(message) ||
    /\bhas no \w+ string\b/i.test(message) ||
    /\bunknown metadata key\b/i.test(message) ||
    /\bline \d+ has type\b/i.test(message) ||
    /\brefuses\b/i.test(message) ||
    /\bcannot be set on write\b/i.test(message);

  return isValidation ? 400 : undefined;
}

function send(res: ServerResponse, status: number, body: unknown): void {
  if (res.destroyed || res.writableEnded) return;
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(payload),
    // A memory engine's responses are per-request; caching them would serve a caller an answer computed for a
    // different clock or a different store state.
    "cache-control": "no-store",
  });
  res.end(payload);
}

export async function startRestServer(options: RestServerOptions): Promise<RunningRestServer> {
  // ONE LIMITER PER SERVER, keyed per client identity, sharing the injected clock the handlers use.
  const limiter = new RateLimiter(options.rateLimit);
  const host = options.host ?? "127.0.0.1";
  const maxBody = options.maxBodyBytes ?? 1024 * 1024;
  const timeoutMs = options.requestTimeoutMs ?? 30_000;
  const queue = new WorkQueue(options.workQueue ?? workQueueFromEnv());

  if (options.tenancy && (options.token !== undefined || options.webhooks !== undefined || options.context !== undefined)) {
    throw new Error("Scoped REST cannot use a shared bearer token, context or webhook dispatcher");
  }
  if (!isLoopbackHost(host) && !options.token && !options.tenancy) {
    throw new Error(
      `refusing to bind ${host} without a token: this API can write to the store, and a shared memory database ` +
        `reachable from the network without authentication is a write target. Set CORTEXDB_HTTP_TOKEN, or bind ` +
        `127.0.0.1 and let each client run its own process.`,
    );
  }

  const expected = options.token === undefined ? undefined : Buffer.from(options.token);

  const server = createServer((req, res) => {
    const abort = new AbortController();
    const deadline = performance.now() + timeoutMs;
    const timer = setTimeout(() => {
      if (!req.complete) res.once("finish", () => req.destroy());
      send(res, 503, { error: "request timed out", timeout_ms: timeoutMs });
      abort.abort(new Error("request timed out"));
    }, timeoutMs);
    res.once("close", () => {
      clearTimeout(timer);
      if (!res.writableFinished) abort.abort(new Error("client disconnected"));
    });

    void (async () => {
      try {
        await route(req, res, abort.signal, deadline);
      } catch (error) {
        const thrown = error instanceof Error ? error : undefined;
        const rejected = knownRejection(thrown);
        const status = rejected?.status ?? (thrown ? clientErrorStatus(thrown) : undefined) ?? 500;
        // Only explicit admission rejections may expose a 5xx message.
        if (!res.headersSent && rejected?.status === 503) res.setHeader("retry-after", "1");
        const message = status >= 500 && !rejected ? "internal error" : (thrown?.message ?? "internal error");
        if (!res.writableEnded && !res.destroyed) send(res, status, { error: message, ...(rejected && { error_info: rejected.info }) });
      } finally {
        clearTimeout(timer);
      }
    })();
  });

  async function route(req: IncomingMessage, res: ServerResponse, signal: AbortSignal, deadline: number): Promise<void> {
    if (!requestOriginAllowed(req, host)) {
      send(res, 403, { error: "Request origin is not allowed" });
      return;
    }
    const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);

    // ------------------------------------------------------------------ version negotiation
    //
    // Runs before authentication, deliberately. A caller asking for a version this build does not serve is told so even
    // without a token: the answer reveals nothing about the store, and withholding it would send the caller to look for a
    // credential problem when the real problem is that it is talking to the wrong release. The refusal names the supported
    // versions for the same reason.
    const versionHeader = req.headers["x-api-version"];
    const negotiated = negotiateApiVersion(
      Array.isArray(versionHeader) ? versionHeader[0] : versionHeader,
      url.pathname,
    );
    if (!negotiated.ok) {
      send(res, 400, {
        error: `API version ${negotiated.requested} is not served by this build`,
        requested: negotiated.requested,
        supported: negotiated.supported,
      });
      return;
    }
    // Echoed on every response that gets this far, including the ones that fail later. A caller can then confirm what it
    // was actually served rather than inferring it from the shape of the body.
    res.setHeader("x-api-version", negotiated.version);

    const grant = options.tenancy?.authenticate(req.headers);
    const authenticated = options.tenancy ? grant !== undefined : (() => {
      if (expected === undefined) return true;
      const header = req.headers.authorization ?? "";
      const presented = header.startsWith("Bearer ") ? Buffer.from(header.slice(7)) : Buffer.alloc(0);
      return presented.length === expected.length && presented.length > 0 && timingSafeEqual(presented, expected);
    })();

    // LIVENESS IS EXEMPT FROM THE TOKEN, DELIBERATELY, AND RETURNS LESS WHEN UNAUTHENTICATED.
    //
    // The tension is real: a container HEALTHCHECK or a Kubernetes probe cannot carry a secret, so requiring one
    // makes the service unmonitorable. But an unauthenticated endpoint that names every route is an enumeration
    // aid. The resolution is that liveness needs to know only WHETHER the process answers, so an unauthenticated
    // caller gets exactly that -- `{ok: true}` and nothing about the surface.
    //
    // MEASURED DEFECT this replaces: auth ran before routing, so `/health` returned 401 whenever a token was set. A
    // client could not tell "the server is up and I have the wrong token" from "nothing is listening", and the
    // Docker healthcheck in this repository would have marked a healthy server unhealthy.
    if (req.method === "GET" && url.pathname === "/health") {
      send(res, 200, {
        ok: true,
        ...(authenticated
          ? { version: options.version ?? "0.1.0", routes: REST_ROUTES.length }
          : {}),
      });
      return;
    }

    // Authentication before the REST routes, so an unauthenticated scanner cannot enumerate them by collecting
    // 404s and 405s.
    if (!authenticated) {
      res.writeHead(401, { "WWW-Authenticate": 'Bearer realm="cortexdb"' }).end();
      return;
    }
    if (grant ? !options.tenancy!.matchesScope(grant, req.headers) : req.headers["x-cortexdb-require-scope"] !== undefined) {
      send(res, 403, { error: "Project access denied" });
      return;
    }

    // Rate limiting, keyed on the credential so one agent cannot starve the others (see src/mcp/rate-limit.ts).
    //
    // 429, not 503: the request was well formed and the server is healthy -- the CLIENT is over its allowance. A 503
    // would tell a caller to treat this as a server fault, and a supervisor reading status codes would page someone.
    if (limiter.enabled) {
      // Trim the bucket map before deciding, so a long-running server cannot accumulate one bucket per token ever
      // presented. Pruning on the same clock keeps it free of a background timer.
      // WALL CLOCK, deliberately, not the handlers' injected clock. The injected clock is the STORE's notion of time --
      // a pinned instant used to make a test's temporal queries reproducible. Rate limiting is about real elapsed time
      // between requests, and pinning it would mean a test could never exhaust a bucket, so the branch would be
      // untestable in the way that matters.
      const nowMs = Date.now();
      limiter.prune(nowMs);
      const key = grant?.credential ??
        (options.token === undefined ? "anonymous" : createHash("sha256").update(options.token).digest("hex"));
      const decision = limiter.take(key, nowMs);
      if (!decision.allowed) {
        // Retry-After is required by the usual conventions and is the difference between a client that backs off and
        // one that hammers; the JSON body carries the same number for a caller that reads bodies rather than headers.
        res
          .writeHead(429, {
            "content-type": "application/json; charset=utf-8",
            "retry-after": String(Math.ceil(decision.retryAfterMs / 1000)),
            "x-ratelimit-limit": String(decision.limit),
            "x-ratelimit-remaining": "0",
          })
          .end(
            JSON.stringify({
              error: "rate limited",
              error_info: rejectionInfo("rate_limited"),
              limit: decision.limit,
              retry_after_ms: decision.retryAfterMs,
              interpretation:
                "You have exceeded this server's request allowance. The request was not executed. Retry after the " +
                "given interval; the allowance refills continuously rather than resetting on a fixed boundary.",
            }),
          );
        return;
      }
      // Surface the remaining budget on the way through, so a client can slow down before it is refused rather than
      // only after.
      res.setHeader("x-ratelimit-limit", String(decision.limit));
      res.setHeader("x-ratelimit-remaining", String(decision.remaining));
    }

    const match = REST_ROUTES.find((entry) => entry.path === url.pathname && entry.method === req.method);
    if (!match) {
      // Distinguish "no such path" from "wrong method" so a client can fix its call, without listing alternatives
      // to an unauthenticated caller.
      const pathExists = REST_ROUTES.some((entry) => entry.path === url.pathname);
      send(res, pathExists ? 405 : 404, {
        error: pathExists ? `method ${req.method} is not allowed on ${url.pathname}` : "no such route",
      });
      return;
    }

    if (match.tool === null) {
      send(res, 200, { ok: true });
      return;
    }

    const raw = await readBody(req, maxBody);
    signal.throwIfAborted();
    let parsed: unknown;
    try {
      // An empty body is treated as an empty object rather than an error, because `memory_manage op=stats` needs no
      // arguments and a client sending `{}` is doing the right thing.
      // Refuse byte sequences and duplicate decoded fields instead of
      // silently replacing text or accepting the last member of a write.
      const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(raw);
      parsed = text.trim().length === 0 ? {} : parseUniqueJson(text);
    } catch {
      send(res, 400, { error: "request body is not valid JSON" });
      return;
    }

    const handler = HANDLERS[match.tool as keyof typeof HANDLERS];
    if (handler === undefined) {
      send(res, 500, { error: `route ${match.path} names a tool that is not registered: ${match.tool}` });
      return;
    }

    // The SAME input guard the MCP path uses. A REST client sending `null` gets the same clear refusal rather than
    // a TypeError from a property read, which is the defect `normaliseInput` exists to prevent.
    const input = normaliseInput(parsed);
    let writeReplayed = false;
    const invoke = async () => {
      const now = options.clock?.() ?? options.context?.now ?? Date.now();
      const context: HandlerContext = grant
        ? { service: await options.tenancy!.service(grant, signal), now }
        : { ...options.context!, now };
      if (context.countTokens === undefined && (match.tool === "memory_context" || match.tool === "memory_search")) {
        context.countTokens = await prepareTokenizer();
      }
      signal.throwIfAborted();
      if (grant || options.clock !== undefined) context.service.pinClock(context.now);
      return handler(input, {
        ...context, signal, deadline, serializeResult: (result) => JSON.stringify({ result }),
        allowSearchWorker: true, onWriteReplay: () => { writeReplayed = true; },
        writeClock: options.clock ?? (grant ? Date.now : () => context.now),
        mayWrite: grant ? () => options.tenancy!.isCurrent(grant) : undefined,
      });
    };
    const outcome = await queue.run(signal, async () => grant
      ? await options.tenancy!.runTool(grant, "rest", match.tool!, input, invoke)
      : { allowed: true, result: await invoke() });
    if (!outcome.allowed) {
      send(res, 403, { error: "Project operation denied" });
      return;
    }

    // ------------------------------------------------------------------ notifications, after the fact
    //
    // Only two things are announced, and both are LEDGER events rather than request events: a write produced a commit, or a
    // rollback stopped one. Announcing every route would make a webhook a request log, which is a very different and much
    // larger privacy surface than "your memory changed".
    //
    // The emit happens AFTER `await handler(...)` returned and AFTER the body is sent below, so a delivery can never delay or
    // fail a write. The dispatcher itself is bounded and non-throwing; see src/mcp/webhooks.ts.
    const notify = (): void => {
      const dispatcher = options.webhooks;
      if (dispatcher === undefined || match.tool === null) return;

      const rolledBack = match.tool === "memory_manage" && (input as { op?: string }).op === "rollback";
      const isWrite = match.tool === "memory_write";
      if (!isWrite && !rolledBack) return;
      // The ledger created no new commit for an idempotent retry. Replaying
      // old memory content to a newly registered webhook is also incorrect.
      if (isWrite && writeReplayed) return;
      const body = outcome.result as { commit?: { id: number }; content?: string; undone?: number };
      if (rolledBack && !body.undone) return;
      const id = isWrite ? body.commit?.id : Number(input.commit_id);
      if (id === undefined || !Number.isSafeInteger(id)) return;
      const commit = options.context!.service.store.commitEntry(id);
      if (!commit) return;

      dispatcher.emit(
        commitEvent(commit, {
          at: new Date().toISOString(),
          // The namespace is a property of the PROCESS, not of a request: `CORTEXDB_NAMESPACE` selects a database file at
          // startup and no route can change it. Reading it here rather than from the service keeps that visible -- there is
          // no per-request namespace to get wrong.
          namespace: process.env.CORTEXDB_NAMESPACE ?? "default",
          type: rolledBack ? "commit.rolled-back" : "commit.created",
        }),
        isWrite ? body.content : undefined,
      );
    };

    send(res, 200, { result: outcome.result });
    notify();
  }

  const port = await listenHttp(server, host, options.port ?? 0);

  return {
    server,
    port,
    host,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}
