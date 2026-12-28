/**
 * TypeScript client for CortexDB (module 16).
 *
 * WHY A CLIENT AND NOT A WRAPPER AROUND `fetch`. A thin wrapper that takes a method name and an
 * argument bag is what an MCP tool already is, and an SDK that adds nothing over that is a
 * maintenance cost with no benefit. Three things here are worth having:
 *
 * 1. THE TYPES ARE THE EIGHT CAPABILITIES, not the wire format. A caller writes
 *    `memory.write({ content })` and gets a `WriteResult`; they do not construct a JSON-RPC
 *    envelope, negotiate a session, or know that `memory_manage` multiplexes on an `op` field.
 *
 * 2. ERRORS ARE TYPED. A protocol error, an HTTP error and a tool-level failure are three
 *    different problems with three different fixes, and collapsing them into a rejected promise
 *    with a string message is how a caller ends up retrying a validation error.
 *
 * 3. THE TRANSPORT IS SWAPPABLE. stdio and HTTP speak the same protocol, and a client that only
 *    supports one of them forces a deployment decision on the caller.
 *
 * WHAT IT DELIBERATELY DOES NOT DO: no retry, no caching, no batching. A retry policy belongs to
 * the application -- a write that failed may have succeeded, and only the caller knows whether a
 * duplicate matters. Batching is a real optimisation and it is not built.
 */

// ---------------------------------------------------------------------------- result types

import type { PolicyDecision } from "../engine/policy.js";
import type { TimelineEntry, ConflictPair } from "../engine/temporal.js";
import type { BudgetBlock, CompressionVerdict } from "../engine/compiler-v2.js";
import type { AnswerabilityReport } from "../engine/retrieval-mixed.js";
import { readRejectionInfo, rejectionMatchesTool, sameRejection, type OperationErrorCode, type OperationErrorInfo,
  type OperationOutcome, type OperationRecovery } from "../mcp/error-contract.js";
import { parseUniqueJson } from "./unique-json.js";
export type { OperationErrorCode, OperationErrorInfo, OperationOutcome, OperationRecovery } from "../mcp/error-contract.js";

export type EdgeKind = "CAUSED_BY" | "SUPPORTS" | "CONSTRAINED_BY" | "REPLACED_BY";
export type SourceAuthority = "USER_STATED" | "AI_INFERRED";
export type Verdict = "PASS" | "WARN" | "BLOCKED";
export type RetrievalMode = "auto" | "blended" | "routed" | "lexical" | "graph" | "semantic" | "hybrid";

export interface MemoryHit {
  id: string;
  content: string;
  score: number;
  valid_from: string;
  via: string | null;
  memory_type: string;
}

export interface SearchResult {
  query: string;
  ranked: MemoryHit[];
  retrieval_mode?: RetrievalMode;
  seed_fallback?: "lexical";
  route?: {
    intent: string;
    confidence: number;
    paths: string[];
    reasons: string[];
    execution?: {
      path: string; weight: number; status: "executed" | "skipped" | "failed"; candidates: number; tookMs: number;
    }[];
  };
  as_of: string;
  answerability: AnswerabilityReport;
  took_ms: number;
  error_bound: number | null;
  count_mode: "estimated" | "tokenizer";
}

export interface WriteResult {
  id: string;
  content: string;
  /** The validity clock the server assigned (or the caller supplied). */
  valid_from: string;
  memory_type: string;
  /** Facts this write superseded, if `replaces` was used. */
  superseded: string[];
  replacement_outcomes?: {id:string;status:"superseded"|"historical_link"|"not_found"}[];
  source: SourceAuthority;
  commit: { id: number; hash: string };
}

export interface ContextResult {
  /** The compiled context, already inside the token budget. */
  context: string;
  blocks: BudgetBlock[];
  max_tokens: number;
  response_tokens: number;
  tokenizer: string;
  verdict: CompressionVerdict;
  deficit?: number;
  omitted_count: number;
  omitted: { id: string; reason: string }[];
  omitted_page: {
    offset: number; limit: number; total: number; returned: number;
    items: { id: string; content: string; score: number; reason: string }[];
    page_tokens: number; next_offset: number | null;
  };
  deduplicated_count: number;
  adjustments: string[];
  route?: SearchResult["route"];
  now?: string;
}

export type TaskReference = {
  runtime?: Partial<Record<"os" | "arch" | "engine" | "version", string>>;
  id: string;
  stage: "plan" | "outcome" | "failure" | "cause" | "fix" | "verification";
};

export interface ReviewEvidence {
  kind: "test" | "commit" | "user" | "runtime";
  ref: string;
  at?: string;
}

export interface CandidateStatus {
  id: string;
  state: "pending" | "approved" | "rejected";
  created_at: string;
  reviewed_at: string | null;
  node_id: string | null;
}

export interface CandidateEntry extends CandidateStatus {
  task?: TaskReference;
  content?: string;
  topic?: string;
  provenance?: string;
  evidence?: Required<ReviewEvidence>[];
}

export interface HistoryResult {
  id: string;
  versions: TimelineEntry[];
  replacements: string[];
  conflicts: ConflictPair[];
}

export interface VerifyResult extends Pick<PolicyDecision,
  "verdict" | "summary" | "confirmation" | "fired" | "applicable" | "skipped" | "evaluated"> {
  interpretation: string;
  action: string;
  principal: string | null;
  project: string | null;
  environment: string | null;
}

// ---------------------------------------------------------------------------- errors

/**
 * The base class, so a caller can catch everything this client throws with one clause.
 *
 * `kind` exists because the three subclasses have genuinely different recoveries and a caller
 * that has to inspect a message string to tell them apart will get it wrong.
 */
export class CortexError extends Error {
  /** Proof from a recognized server error envelope, not an inferred HTTP status. */
  readonly code: OperationErrorCode | undefined;
  readonly outcome: OperationOutcome;
  readonly recovery: OperationRecovery;
  constructor(
    message: string,
    readonly kind: "transport" | "protocol" | "tool",
    readonly detail?: unknown,
    readonly errorInfo?: OperationErrorInfo,
  ) {
    super(message);
    this.name = "CortexError";
    this.code = errorInfo?.code;
    this.outcome = errorInfo?.outcome ?? "unknown";
    this.recovery = errorInfo?.recovery ?? "verify_outcome";
  }
}

/** A request or response failed in transport. Its mutation outcome may be unknown. */
export class TransportError extends CortexError {
  constructor(message: string, detail?: unknown) {
    super(message, "transport", detail);
    this.name = "TransportError";
  }
}

/** The server answered, but not with a valid JSON-RPC response. A bug, not a transient failure. */
export class ProtocolError extends CortexError {
  constructor(message: string, detail?: unknown) {
    super(message, "protocol", detail);
    this.name = "ProtocolError";
  }
}

/**
 * The server returned a tool-level error, not a successful result. This alone
 * does not prove the tool made no changes. Inspect outcome/recovery, and never
 * automatically retry an uncertain mutation or a current-state conflict.
 */
export class ToolError extends CortexError {
  constructor(message: string, detail?: unknown, info?: OperationErrorInfo) {
    super(message, "tool", detail, info);
    this.name = "ToolError";
  }
}

// ---------------------------------------------------------------------------- transport

/** What a transport has to provide: one request, one response. */
export interface Transport {
  /** Send a JSON-RPC request and resolve its `result`. Rejects with a `CortexError`. */
  request(method: string, params: unknown): Promise<unknown>;
  /**
   * Send a JSON-RPC NOTIFICATION: no id, no response.
   *
   * This is a separate method because a notification has no reply by definition, and sending one through
   * `request` means waiting for an answer that will never come. The first version of `initialize` did exactly
   * that and every call hung until its timeout -- a 30-second stall before the first real request.
   */
  notify(method: string, params: unknown): Promise<void>;
  close(): Promise<void>;
}

/** The wire shape of a JSON-RPC 2.0 response, narrowed to what this client consumes. */
interface JsonRpcResponse {
  jsonrpc?: string;
  id?: number | string | null;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

/**
 * HTTP transport.
 *
 * Retains the optional server-issued session ID until close sends DELETE.
 * Closing uses a separate deadline so cancellation can still release server state.
 */
export class HttpTransport implements Transport {
  private nextId = 1;
  /**
   * The session id the server assigned at handshake.
   *
   * MCP IS STATEFUL, and this is the field that makes that concrete. `initialize` negotiates a protocol
   * version and a capability set, and the server keeps that state keyed on a session id it returns in the
   * `mcp-session-id` header. A client that does not send it back gets a fresh, uninitialized session on every
   * request and "Server not initialized" on every call after the handshake -- which is exactly what happened
   * the first time this client was run against a real server.
   */
  private sessionId: string | undefined;

  constructor(
    private readonly endpoint: string,
    private readonly token?: string,
    private readonly timeoutMs = 30_000,
    private readonly scopeHeaders: Readonly<Record<string, string>> = {},
    private readonly signal?: AbortSignal,
  ) {
    // Node timers clamp an invalid or overflowing timeout to ~1ms. Catch a
    // configuration error before it masquerades as an unreachable server.
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2_147_483_647) {
      throw new ProtocolError("timeoutMs must be a positive integer no greater than 2147483647");
    }
    let url: URL;
    try { url = new URL(endpoint); }
    catch { throw new ProtocolError("endpoint must be an HTTP(S) URL"); }
    if ((url.protocol !== "http:" && url.protocol !== "https:") || url.username || url.password || url.hash) {
      throw new ProtocolError("endpoint must be an HTTP(S) URL without credentials or fragment");
    }
  }

  async request(method: string, params: unknown): Promise<unknown> {
    const id = this.nextId++;
    const encoded = encodeRequest({ jsonrpc: "2.0", id, method, params });
    const controller = new AbortController();
    // A timeout is not a nicety: without one, a server that accepts a connection and never answers
    // leaves the caller waiting forever with no diagnostic, which is indistinguishable from a hang
    // in the caller's own code.
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);

    try {
      const response = await fetch(this.endpoint, {
        method: "POST",
        redirect: "error",
        headers: {
          ...this.scopeHeaders,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          ...(this.token === undefined ? {} : { authorization: `Bearer ${this.token}` }),
          ...(this.sessionId === undefined ? {} : { "mcp-session-id": this.sessionId }),
        },
        body: encoded,
        signal: this.signal ? AbortSignal.any([controller.signal, this.signal]) : controller.signal,
      });

      if (!response.ok) await response.body?.cancel().catch(() => undefined);
      if (response.status === 401) {
        throw new TransportError(
          "the server refused the bearer token. Set CORTEXDB_HTTP_TOKEN on both sides, or omit it on a loopback bind.",
        );
      }
      if (!response.ok) {
        throw new TransportError(`HTTP ${response.status} ${response.statusText}`);
      }

      // Only initialization may establish a session. A late or malformed
      // ordinary response cannot replace a session the client already owns.
      const assigned = response.headers.get("mcp-session-id");
      if (assigned !== null) {
        if (method === "initialize" && this.sessionId === undefined) this.sessionId = assigned;
        else if (assigned !== this.sessionId) {
          await response.body?.cancel().catch(() => undefined);
          throw new ProtocolError("response tried to change the active MCP session");
        }
      }

      let body: unknown;
      try {
        // Raw text is required here: response.json() would erase duplicate
        // JSON-RPC or structured receipt fields before we could reject them.
        const bytes = await response.arrayBuffer();
        let raw: string;
        try { raw = new TextDecoder("utf-8", { fatal: true }).decode(bytes); }
        catch { throw new SyntaxError("invalid UTF-8 JSON-RPC response"); }
        body = parseUniqueJson(raw);
      } catch (error) {
        if (error instanceof SyntaxError) throw new ProtocolError("invalid JSON-RPC response JSON", error);
        throw error;
      }
      return this.unwrap(body, id);
    } catch (error) {
      if (error instanceof CortexError) throw error;
      if (this.signal?.aborted) throw new TransportError("request cancelled", error);
      if (error instanceof Error && error.name === "AbortError") {
        throw new TransportError(`request timed out after ${this.timeoutMs} ms`);
      }
      throw new TransportError(error instanceof Error ? error.message : String(error), error);
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Turn a JSON-RPC response into a result or a typed error.
   *
   * A JSON-RPC `error` object is a TOOL failure when the server reports one with a tool message,
   * and a PROTOCOL failure otherwise. The distinction is the code: `-32601` means the method does
   * not exist, which is a version mismatch rather than a refused operation.
   */
  private unwrap(body: unknown, expectedId: number): unknown {
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      throw new ProtocolError("expected a JSON-RPC response object");
    }
    const response = body as JsonRpcResponse;
    if (response.jsonrpc !== "2.0") throw new ProtocolError("expected JSON-RPC version 2.0");
    // Correlate before classifying either result or error; a different
    // operation's refusal is not evidence that this request failed.
    if (response.id !== expectedId) {
      throw new ProtocolError(`response id ${String(response.id)} does not match request ${expectedId}`);
    }
    const hasResult = Object.hasOwn(response, "result");
    const hasError = Object.hasOwn(response, "error");
    if (hasResult === hasError) throw new ProtocolError("expected exactly one JSON-RPC result or error");
    if (hasError) {
      const error = response.error;
      if (!error || typeof error !== "object" || !Number.isInteger(error.code) || typeof error.message !== "string") {
        throw new ProtocolError("invalid JSON-RPC error object");
      }
      const message = error.message;
      // Method-not-found and invalid-request are protocol problems: retrying the same call on the
      // same server will fail identically, and the fix is a version or a client bug.
      if (error.code === -32601 || error.code === -32600) {
        throw new ProtocolError(message, error);
      }
      throw new ToolError(message, error);
    }
    return response.result;
  }

  /**
   * Send a notification and do not wait for a reply.
   *
   * The server answers 202 with no body for a notification. Reading the body would be harmless; waiting for a
   * JSON-RPC result would not, because there is not one.
   */
  async notify(method: string, params: unknown): Promise<void> {
    const encoded = encodeRequest({ jsonrpc: "2.0", method, params });
    try {
      const response = await fetch(this.endpoint, {
        method: "POST",
        redirect: "error",
        headers: {
          ...this.scopeHeaders,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          ...(this.token === undefined ? {} : { authorization: `Bearer ${this.token}` }),
          ...(this.sessionId === undefined ? {} : { "mcp-session-id": this.sessionId }),
        },
        signal: this.signal
          ? AbortSignal.any([this.signal, AbortSignal.timeout(this.timeoutMs)])
          : AbortSignal.timeout(this.timeoutMs),
        body: encoded,
      });
      await response.body?.cancel().catch(() => undefined);
      if (!response.ok) throw new TransportError(`HTTP ${response.status} sending MCP notification`);
      if (this.signal?.aborted) throw new TransportError("request cancelled");
    } catch (error) {
      if (error instanceof CortexError) throw error;
      if (this.signal?.aborted) throw new TransportError("request cancelled", error);
      throw new TransportError("MCP notification did not complete", error);
    }
  }

  async close(): Promise<void> {
    const sessionId = this.sessionId;
    if (!sessionId) return;
    this.sessionId = undefined;
    try {
      const response = await fetch(this.endpoint, {
        method: "DELETE",
        redirect: "error",
        signal: AbortSignal.timeout(this.timeoutMs),
        headers: {
          ...this.scopeHeaders,
          ...(this.token === undefined ? {} : { authorization: `Bearer ${this.token}` }),
          "mcp-session-id": sessionId,
        },
      });
      await response.body?.cancel();
      // An expired session is already gone. Some servers disable explicit termination.
      if (!response.ok && response.status !== 404 && response.status !== 405) {
        throw new TransportError(`HTTP ${response.status} closing MCP session`);
      }
    } catch (error) {
      if (error instanceof CortexError) throw error;
      throw new TransportError("Failed to close MCP session", error);
    }
  }
}

// ---------------------------------------------------------------------------- the client

export interface ClientOptions {
  /** HTTP endpoint, e.g. `http://127.0.0.1:7777/mcp`. Mutually exclusive with `transport`. */
  url?: string;
  /** Require the HTTP server to match this token to the expected project. */
  scope?: { tenant: string; project: string };
  /** Bearer token for `url`. */
  token?: string;
  /** A custom transport. Takes precedence over `url`. */
  transport?: Transport;
  timeoutMs?: number;
  /** Cancels HTTP requests for this client. Call close() to release the session. */
  signal?: AbortSignal;
}

/** The eight capabilities, as methods. */
export class CortexClient {
  private readonly transport: Transport;
  private handshake?: Promise<{ name: string; version: string }>;
  private closing?: Promise<void>;
  /** Calls admitted before close must settle before their transport is released. */
  private readonly activeCalls = new Set<Promise<unknown>>();
  private serverInfo: { name: string; version: string } | null = null;

  constructor(options: ClientOptions) {
    const headers: Record<string, string> = {};
    if (options.scope !== undefined) {
      const valid = (id: string) => typeof id === "string" && /^[a-z0-9][a-z0-9_-]{0,62}$/.test(id);
      if (options.transport || !options.token?.trim() || !valid(options.scope?.tenant) || !valid(options.scope?.project)) {
        throw new CortexError("Project scope requires HTTP, a bearer token and valid tenant and project IDs", "protocol");
      }
      headers["x-cortexdb-tenant"] = options.scope.tenant;
      headers["x-cortexdb-project"] = options.scope.project;
      headers["x-cortexdb-require-scope"] = "1";
    }
    if (options.transport) {
      if (options.signal) throw new CortexError("Configure cancellation on the custom transport", "protocol");
      this.transport = options.transport;
    } else if (options.url) {
      this.transport = new HttpTransport(options.url, options.token, options.timeoutMs, headers, options.signal);
    } else {
      throw new CortexError(
        "a transport or a url is required. For a local store, start the server with CORTEXDB_HTTP_PORT=7777 and pass url.",
        "protocol",
      );
    }
  }

  /** What the server reported at handshake, or null before `initialize`. */
  get info(): { name: string; version: string } | null {
    return this.serverInfo;
  }

  /**
   * Negotiate the session.
   *
   * Called automatically by every capability method, so a caller never has to remember it -- but
   * exposed because a caller may want to fail fast at startup rather than on the first write.
   */
  async initialize(): Promise<{ name: string; version: string }> {
    if (this.closing) await this.closing;
    if (this.serverInfo) return this.serverInfo;
    this.handshake ??= this.negotiate().finally(() => { this.handshake = undefined; });
    return this.handshake;
  }

  private async negotiate(): Promise<{ name: string; version: string }> {
    try {
      const result = await this.transport.request("initialize", {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "cortexdb-sdk", version: "0.1.0" },
      }) as { serverInfo?: { name?: string; version?: string } } | null;
      if (!result || typeof result !== "object" ||
          typeof result.serverInfo?.name !== "string" || !result.serverInfo.name ||
          typeof result.serverInfo.version !== "string" || !result.serverInfo.version) {
        throw new ProtocolError("malformed MCP initialization response");
      }
      const info = { name: result.serverInfo.name, version: result.serverInfo.version };
      await this.transport.notify("notifications/initialized", {});
      this.serverInfo = info;
      return info;
    } catch (error) {
      // A server may have allocated a session before sending a bad response,
      // or before rejecting the initialized notification. Release it before
      // another initialize attempt; never mask the original error.
      await this.transport.close().catch(() => undefined);
      throw error;
    }
  }

  /**
   * Call a tool.
   *
   * The MCP response wraps tool output in a content array with `isError`. Both layers have to be
   * unwrapped, and a tool that reports `isError: true` must become a `ToolError` rather than a
   * successful result carrying an error string -- otherwise `try/catch` silently stops working.
   */
  private async call(name: string, args: Record<string, unknown>): Promise<unknown> {
    // A call made while close is in progress belongs to a fresh session; it
    // is not admitted to the old session's drain set (which would deadlock).
    if (this.closing) await this.closing;
    const pending = this.callAdmitted(name, args);
    this.activeCalls.add(pending);
    try {
      return await pending;
    } finally {
      this.activeCalls.delete(pending);
    }
  }

  private async callAdmitted(name: string, args: Record<string, unknown>): Promise<unknown> {
    await this.initialize();

    const wire = await this.transport.request("tools/call", { name, arguments: args });
    if (!wire || typeof wire !== "object" || Array.isArray(wire)) {
      throw new ProtocolError(`malformed tool response for ${name}`);
    }
    const result = wire as {
      content?: { type: string; text?: string }[];
      structuredContent?: unknown;
      isError?: boolean;
    };
    if ((result.isError !== undefined && typeof result.isError !== "boolean")
      || (result.content !== undefined && (!Array.isArray(result.content)
        || result.content.some((item) => !item || typeof item !== "object" || typeof item.type !== "string"
          || (item.type === "text" && typeof item.text !== "string"))))) {
      throw new ProtocolError(`malformed tool response for ${name}`);
    }

    const text = result.content?.find((item) => item.type === "text")?.text;
    const textPayload = text === undefined ? undefined : safeParse(text);
    const payload = result?.structuredContent ?? textPayload;

    if (result?.isError) {
      const message =
        typeof payload === "object" && payload !== null && "error" in payload
          ? String((payload as { error: unknown }).error)
          : (text ?? `tool ${name} failed`);
      // Legacy servers return just a JSON text error. When both structured
      // and JSON text error copies are present, they must agree before the
      // refusal can be treated as a known rejection. Unrecognized, malformed
      // or contradictory metadata is not a receipt of non-execution.
      let info = readRejectionInfo(payload);
      if ((result.content?.filter(item => item.type === "text").length ?? 0) > 1) info = undefined;
      if (result.structuredContent !== undefined && textPayload !== undefined
          && (!sameRejection(info, readRejectionInfo(result.structuredContent))
              || !sameRejection(info, readRejectionInfo(textPayload))
              || typeof textPayload !== "object" || textPayload === null
              || !("error" in textPayload) || textPayload.error !== message)) info = undefined;
      if (info && !rejectionMatchesTool(info, name, args)) info = undefined;
      throw new ToolError(message, payload, info);
    }

    // A successful write may carry both a structured receipt and a JSON
    // text copy. Do not trust one while ignoring a contradictory second
    // receipt. Ordinary human-readable text is not a receipt mirror.
    if (name === "memory_write" && isWriteResult(payload)) {
      const expected = result.structuredContent === undefined ? payload : result.structuredContent;
      if (result.content?.some(item => item.type === "text" &&
          !consistentWriteMirror(item.text!, expected))) {
        throw new ProtocolError("contradictory or ambiguous write receipt; write outcome is unknown");
      }
    }
    return payload;
  }

  // ---------------------------------------------------------------- the eight capabilities

  /** Search without a token budget. Says what the store knows. */
  async search(
    query: string,
    options: {
      topK?: number; topic?: string; sessionId?: string; at?: string; mode?: RetrievalMode;
      latencyBudgetMs?: number;
      vectorIndex?: "exact" | "ivf" | "ivf-pq" | "hnsw"; useFeedback?: boolean;
    } = {},
  ): Promise<SearchResult> {
    return (await this.call("memory_search", {
      query,
      ...(options.topK === undefined ? {} : { top_k: options.topK }),
      ...(options.mode === undefined ? {} : { mode: options.mode }),
      ...(options.topic === undefined ? {} : { topic: options.topic }),
      ...(options.sessionId === undefined ? {} : { session_id: options.sessionId }),
      ...(options.latencyBudgetMs === undefined ? {} : { latency_budget_ms: options.latencyBudgetMs }),
      ...(options.vectorIndex === undefined ? {} : { vector_index: options.vectorIndex }),
      ...(options.useFeedback === undefined ? {} : { use_feedback: options.useFeedback }),
      ...(options.at === undefined ? {} : { as_of: options.at }),
    })) as SearchResult;
  }

  /**
   * Fit what the store knows into a token budget.
   *
   * Separate from `search` on purpose: this is the expensive call, and a caller who only wants ids
   * should not pay for a compiled envelope.
   */
  async context(
    query: string,
    options: {
      maxResultTokens?: number;
      omittedOffset?: number; omittedLimit?: number;
      maxTokens?: number; topic?: string; sessionId?: string; at?: string; topK?: number; mode?: RetrievalMode;
      latencyBudgetMs?: number;
      vectorIndex?: "exact" | "ivf" | "ivf-pq" | "hnsw"; useFeedback?: boolean;
    } = {},
  ): Promise<ContextResult> {
    return (await this.call("memory_context", {
      query,
      ...(options.maxResultTokens === undefined ? {} : { max_result_tokens: options.maxResultTokens }),
      ...(options.omittedOffset === undefined ? {} : { omitted_offset: options.omittedOffset }),
      ...(options.omittedLimit === undefined ? {} : { omitted_limit: options.omittedLimit }),
      ...(options.maxTokens === undefined ? {} : { max_tokens: options.maxTokens }),
      ...(options.topK === undefined ? {} : { top_k: options.topK }),
      ...(options.mode === undefined ? {} : { mode: options.mode }),
      ...(options.topic === undefined ? {} : { topic: options.topic }),
      ...(options.sessionId === undefined ? {} : { session_id: options.sessionId }),
      ...(options.latencyBudgetMs === undefined ? {} : { latency_budget_ms: options.latencyBudgetMs }),
      ...(options.vectorIndex === undefined ? {} : { vector_index: options.vectorIndex }),
      ...(options.useFeedback === undefined ? {} : { use_feedback: options.useFeedback }),
      ...(options.at === undefined ? {} : { as_of: options.at }),
    })) as ContextResult;
  }

  /**
   * Write a fact. `replaces` closes the predecessor's validity rather than deleting it.
   * Persist requestId before submitting; reuse it only for the exact same
   * write to the same store after an ambiguous acknowledgement. No automatic retry.
   */
  async write(
    input: {
      content: string;
      /** Stable user-generated idempotency key, sent as request_id on the wire. */
      requestId?: string;
      /** Wire-name alias retained for existing JavaScript integrations. */
      request_id?: string;
      id?: string;
      topic?: string;
      session_id?: string;
      source?: SourceAuthority;
      guardrail?: boolean;
      valid_from?: string;
      valid_to?: string;
      replaces?: string[];
      /** Atomically reject if every target cannot be currently corrected (requires updated server). */
      strict_replaces?: boolean;
    },
  ): Promise<WriteResult> {
    const { guardrail, requestId, request_id, ...args } = input;
    if (requestId !== undefined && request_id !== undefined && requestId !== request_id) {
      throw new ProtocolError("requestId and request_id must agree");
    }
    if (input.strict_replaces !== undefined && typeof input.strict_replaces !== "boolean") {
      throw new ProtocolError("strict_replaces must be a boolean");
    }
    if (input.strict_replaces && (!input.replaces?.length || new Set(input.replaces).size !== input.replaces.length ||
        input.replaces.some(id=>typeof id !== "string" || !id.trim()))) {
      throw new ProtocolError("strict_replaces requires distinct nonempty replacement IDs");
    }
    const key = requestId ?? request_id;
    const result = await this.call("memory_write", {
      ...args,
      ...(key === undefined ? {} : { request_id: key }),
      ...(guardrail === undefined ? {} : { is_guardrail: guardrail }),
    });
    // A write may have committed despite a damaged response. Do not present
    // missing or malformed receipts as success (or as a definite rejection).
    if (!isWriteResult(result)) throw new ProtocolError("malformed write receipt; write outcome is unknown");
    if (input.strict_replaces && (!result.replacement_outcomes ||
        result.replacement_outcomes.length !== input.replaces!.length ||
        result.superseded.length !== input.replaces!.length ||
        !input.replaces!.every((id,i)=>result.replacement_outcomes![i].id===id &&
          result.replacement_outcomes![i].status==="superseded" && result.superseded[i]===id))) {
      throw new ProtocolError("strict replacement receipt not confirmed; write outcome is unknown (verify server version and history)");
    }
    return result;
  }

  /** Link two facts. `weight` reaches the transition matrix; it is not decorative. */
  async link(
    from: string,
    to: string,
    kind: EdgeKind,
    options: { weight?: number } = {},
  ): Promise<{ id: number; created: boolean; commit: WriteResult["commit"]; interpretation: string }> {
    return (await this.call("memory_link", {
      from,
      to,
      kind,
      ...(options.weight === undefined ? {} : { weight: options.weight }),
    })) as { id: number; created: boolean; commit: WriteResult["commit"]; interpretation: string };
  }

  /**
   * Report whether a memory helped.
   *
   * `outcome: "failure"` LOWERS the fact's activity. It never invalidates: a fact that led to a
   * failed action may still be true, and inverting truth because an action failed would teach the
   * store the wrong lesson.
   */
  async feedback(
    ids: string[],
    options: { outcome?: "success" | "failure"; note?: string } = {},
  ): Promise<{ reinforced: string[]; nodes: number; edges: number; commit: { id: number; hash: string }; outcome: "success" | "failure" }> {
    return (await this.call("memory_feedback", {
      node_ids: ids,
      ...(options.outcome === undefined ? {} : { outcome: options.outcome }),
      ...(options.note === undefined ? {} : { note: options.note }),
    })) as { reinforced: string[]; nodes: number; edges: number; commit: { id: number; hash: string }; outcome: "success" | "failure" };
  }

  /** Check a proposed action against stored rules, before running it. */
  async verify(action: string, scope: { principal?: string; project?: string; environment?: string } = {}): Promise<VerifyResult> {
    return (await this.call("memory_verify", { ...scope, action })) as VerifyResult;
  }

  /** A fact's version chain, replacements and conflicts. */
  async history(id: string, options: { follow?: boolean } = {}): Promise<HistoryResult> {
    return (await this.call("memory_history", {
      id,
      ...(options.follow === undefined ? {} : { follow_replacements: options.follow }),
    })) as HistoryResult;
  }

  /** Reuse requestId on retry. Pending submissions are invisible to search. */
  async submitCandidate(content: string, options: {
    requestId: string; task?: TaskReference; topic?: string; provenance?: string; evidence?: ReviewEvidence[];
  }): Promise<CandidateStatus & { created: boolean }> {
    return await this.call("memory_manage", {
      op: "candidate_submit", request_id: options.requestId, content,
      task_id: options.task?.id, task_stage: options.task?.stage, runtime: options.task?.runtime,
      topic: options.topic, provenance: options.provenance, evidence: options.evidence,
    }) as CandidateStatus & { created: boolean };
  }

  async taskHistory(taskId: string, options: { runtime?: TaskReference["runtime"]; afterCommit?: number; limit?: number } = {}) {
    return await this.call("memory_manage", {
      op: "task_history", task_id: taskId, runtime: options.runtime, after_commit: options.afterCommit, limit: options.limit,
    }) as { task_id: string; next: number | null; entries: {
      node_id: string; stage: TaskReference["stage"]; content: string; commit_id: number; reviewed_at: string;
    }[] };
  }

  async listCandidates(options: { state?: CandidateStatus["state"]; after?: string; limit?: number } = {}) {
    return await this.call("memory_manage", { ...options, op: "candidate_list" }) as {
      entries: CandidateEntry[]; next: string | null;
    };
  }

  /** An approval attempt can remain pending when evidence is insufficient. */
  async reviewCandidate(id: string, decision: "approve" | "reject", evidence?: ReviewEvidence[]) {
    return await this.call("memory_manage", { op: "candidate_review", id, decision, evidence }) as
      CandidateStatus & { reason?: string; commit?: WriteResult["commit"] };
  }

  /** Maintenance: stats, conflicts, related, rollback, and erasure. */
  async manage(
    op: "entity_list" | "entity_save" | "stats" | "conflicts" | "related" | "rollback" | "rollback_preview" | "route_feedback",
    args: Record<string, unknown> = {},
  ): Promise<unknown> {
    return this.call("memory_manage", { ...args, op });
  }

  /**
   * Erase facts permanently.
   *
   * Separate from `manage` even though it routes there, because it is the one operation that cannot
   * be undone and a caller should have to name it. `confirm` is set here rather than exposed: a
   * method named `erase` is already an explicit intent.
   */
  async erase(
    ids: string[],
    options: { includeChain?: boolean; reason?: string } = {},
  ): Promise<{
    erased: { id: string; versions_removed: number; ledger_entries_scrubbed: number }[];
    not_found: string[];
    receipt_fingerprints_scrubbed?: number;
    outside_database: string[];
    summary: string;
  }> {
    return (await this.call("memory_manage", {
      op: "erase",
      ids,
      confirm: true,
      ...(options.includeChain === undefined ? {} : { include_chain: options.includeChain }),
      ...(options.reason === undefined ? {} : { reason: options.reason }),
    })) as {
      erased: { id: string; versions_removed: number; ledger_entries_scrubbed: number }[];
      not_found: string[];
      receipt_fingerprints_scrubbed?: number;
      outside_database: string[];
      summary: string;
    };
  }

  async close(): Promise<void> {
    this.closing ??= this.release().finally(() => { this.closing = undefined; });
    return this.closing;
  }

  private async release(): Promise<void> {
    // Drain previously admitted calls, including writes whose acknowledgements
    // would otherwise be interrupted by a DELETE on the same session.
    await Promise.allSettled([...this.activeCalls]);
    await this.handshake?.catch(() => undefined);
    this.serverInfo = null;
    await this.transport.close();
  }
}

function isWriteResult(value: unknown): value is WriteResult {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const receipt = value as Partial<WriteResult>;
  return typeof receipt.id === "string" && receipt.id.length > 0
    && typeof receipt.content === "string"
    && typeof receipt.valid_from === "string" && Number.isFinite(Date.parse(receipt.valid_from))
    && typeof receipt.memory_type === "string" && receipt.memory_type.length > 0
    && Array.isArray(receipt.superseded) && receipt.superseded.every((id) => typeof id === "string")
    && (receipt.replacement_outcomes === undefined || (Array.isArray(receipt.replacement_outcomes) &&
      receipt.replacement_outcomes.every(item=>item && typeof item.id === "string" &&
        ["superseded","historical_link","not_found"].includes(item.status))))
    && (receipt.source === "USER_STATED" || receipt.source === "AI_INFERRED")
    && !!receipt.commit && Number.isSafeInteger(receipt.commit.id) && receipt.commit.id > 0
    && typeof receipt.commit.hash === "string" && receipt.commit.hash.length > 0;
}

/** Compare decoded JSON values, ignoring object member order but not
 * differing receipt fields. The text side has already passed the bounded
 * strict parser, so recursion cannot follow a cyclic custom transport value. */
function equalJsonMirror(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (!a || !b || typeof a !== "object" || typeof b !== "object") return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    return Array.isArray(a) && Array.isArray(b) && a.length === b.length &&
      a.every((value, index) => equalJsonMirror(value, b[index]));
  }
  const left = a as Record<string, unknown>;
  const right = b as Record<string, unknown>;
  const keys = Object.keys(left);
  return keys.length === Object.keys(right).length &&
    keys.every(key => Object.hasOwn(right, key) && equalJsonMirror(left[key], right[key]));
}

function consistentWriteMirror(text: string, expected: unknown): boolean {
  // Native parse is used only to recognize receipt-shaped JSON text. It is
  // never trusted as the receipt: parseUniqueJson must still reject decoded
  // duplicate fields, overflow and excessive nesting. Non-JSON prose and
  // unrelated explanatory JSON are not representations of the write receipt.
  let candidate: unknown;
  try { candidate = JSON.parse(text); } catch { return true; }
  if (!candidate || typeof candidate !== "object" || Array.isArray(candidate) ||
      !["id", "content", "valid_from", "memory_type", "superseded", "replacement_outcomes", "source", "commit", "error"]
        .some(key => Object.hasOwn(candidate, key))) return true;
  try { return equalJsonMirror(parseUniqueJson(text), expected); } catch { return false; }
}

/** JSON.stringify silently substitutes null for non-finite numbers. A
 * malformed mutation must fail before fetch, not become a different request. */
function encodeRequest(packet: object): string {
  try {
    return JSON.stringify(packet, (_key, value: unknown) => {
      if (typeof value === "number" && !Number.isFinite(value)) throw new TypeError("non-finite number");
      return value;
    });
  } catch {
    throw new ProtocolError("request payload is not valid finite JSON; no request sent");
  }
}

function safeParse(text: string): unknown {
  try {
    return parseUniqueJson(text);
  } catch {
    // A tool may return plain text. Returning the string is correct; throwing here would turn a
    // valid response into a protocol error.
    return text;
  }
}
