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

export type EdgeKind = "CAUSED_BY" | "SUPPORTS" | "CONSTRAINED_BY" | "REPLACED_BY";
export type SourceAuthority = "USER_STATED" | "AI_INFERRED";
export type Verdict = "PASS" | "WARN" | "BLOCKED";
export type RetrievalMode = "auto" | "blended" | "routed" | "lexical" | "graph" | "semantic" | "hybrid";

export interface MemoryHit {
  id: string;
  content: string;
  score: number;
  topic: string;
  /** When the fact became true, ISO-8601. */
  valid_from: string;
  /** Whether it is a constraint rather than a fact. */
  guardrail: boolean;
  /** How retrieval reached it: the seed, a redirect, or a graph hop. */
  via: string;
  edge_kind: EdgeKind | null;
  from: string | null;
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
  /** Which paths ran, in order, and why. Present so a surprising ranking can be explained. */
  trace: {
    intent: string;
    paths: string[];
    reasons: string[];
    iterations: number;
    converged: boolean;
    /** The residual actually reached, so `converged: false` carries the real number. */
    residual: number;
  };
  /** True when the engine decided it had no basis to answer rather than returning a weak hit. */
  abstained: boolean;
}

export interface WriteResult {
  id: string;
  content: string;
  /** The validity clock the server assigned (or the caller supplied). */
  valid_from: string;
  memory_type: string;
  /** Facts this write superseded, if `replaces` was used. */
  superseded: string[];
  source: SourceAuthority;
  commit: { id: number; hash: string };
}

export interface ContextResult {
  /** The compiled context, already inside the token budget. */
  context: string;
  blocks: { kind: string; items: { id: string; content: string }[]; tokens: number }[];
  /** Tokens the whole RESPONSE costs, including the envelope -- not just the memory block. */
  response_tokens: number;
  max_tokens: number;
  /** `FITS`, `COMPRESSED`, or `INFEASIBLE` -- the last meaning a guardrail did not fit. */
  verdict: string;
  /** What the compiler had to sacrifice, in order, so an excerpt can be traced to a decision. */
  adjustments: string[];
  omitted_count: number;
  deduplicated_count: number;
  /** Present only when the verdict is INFEASIBLE: how many more tokens the constraints need. */
  deficit?: number;
}

export interface HistoryResult {
  id: string;
  versions: {
    id: string;
    content: string;
    valid_from: string;
    valid_to: string | null;
    current: boolean;
  }[];
  replacements: { from: string; to: string; at: string }[];
  conflicts: { left: string; right: string; overlap_start: string }[];
}

export interface VerifyResult {
  /**
   * `ALLOW`, `WARN`, `DENY`, `REQUIRE_CONFIRMATION` or `UNDECIDED`.
   *
   * `UNDECIDED` is not a soft allow: it means a stored rule is prose that could not be checked, so the
   * action was neither permitted nor blocked by it.
   */
  verdict: "ALLOW" | "WARN" | "DENY" | "REQUIRE_CONFIRMATION" | "UNDECIDED";
  confirmation?: { token: string; actionDigest: string; expiresAt: string };
  interpretation: string;
  summary: string;
  action: string;
  /** Rules that fired, with the text that matched. */
  fired: { ruleId: string; ruleText: string; severity: string; matched: string }[];
  /** Rules that applied but did not fire. */
  applicable: string[];
  /** Rules that could not be evaluated, and why. */
  skipped: string[];
  /** True when the verifier actually ran, false when it had nothing applicable. */
  evaluated: boolean;
  principal: string;
  project: string;
  environment: string;
}

// ---------------------------------------------------------------------------- errors

/**
 * The base class, so a caller can catch everything this client throws with one clause.
 *
 * `kind` exists because the three subclasses have genuinely different recoveries and a caller
 * that has to inspect a message string to tell them apart will get it wrong.
 */
export class CortexError extends Error {
  constructor(
    message: string,
    readonly kind: "transport" | "protocol" | "tool",
    readonly detail?: unknown,
  ) {
    super(message);
    this.name = "CortexError";
  }
}

/** The server could not be reached, or the socket died. Retrying may help. */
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
 * The tool ran and refused.
 *
 * RETRYING WILL NOT HELP: a validation error, an unknown id or a refused write is the same on the
 * second attempt. This is the distinction that matters, and the reason the class exists.
 */
export class ToolError extends CortexError {
  constructor(message: string, detail?: unknown) {
    super(message, "tool", detail);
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
 * Sends one POST per request and does not hold a session. That is the simplest correct thing
 * against a server that generates a session per POST, and it means a dropped connection cannot
 * leave the client believing it holds a session it does not.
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
  ) {}

  async request(method: string, params: unknown): Promise<unknown> {
    const id = this.nextId++;
    const controller = new AbortController();
    // A timeout is not a nicety: without one, a server that accepts a connection and never answers
    // leaves the caller waiting forever with no diagnostic, which is indistinguishable from a hang
    // in the caller's own code.
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);

    try {
      const response = await fetch(this.endpoint, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          ...(this.token === undefined ? {} : { authorization: `Bearer ${this.token}` }),
          ...(this.sessionId === undefined ? {} : { "mcp-session-id": this.sessionId }),
        },
        body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
        signal: controller.signal,
      });

      const assigned = response.headers.get("mcp-session-id");
      if (assigned !== null) this.sessionId = assigned;

      if (response.status === 401) {
        throw new TransportError(
          "the server refused the bearer token. Set CORTEXDB_HTTP_TOKEN on both sides, or omit it on a loopback bind.",
        );
      }
      if (!response.ok) {
        throw new TransportError(`HTTP ${response.status} ${response.statusText}`);
      }

      return this.unwrap((await response.json()) as JsonRpcResponse, id);
    } catch (error) {
      if (error instanceof CortexError) throw error;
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
  private unwrap(body: JsonRpcResponse, expectedId: number): unknown {
    if (body.error) {
      const message = body.error.message ?? "unknown error";
      // Method-not-found and invalid-request are protocol problems: retrying the same call on the
      // same server will fail identically, and the fix is a version or a client bug.
      if (body.error.code === -32601 || body.error.code === -32600) {
        throw new ProtocolError(message, body.error);
      }
      throw new ToolError(message, body.error);
    }
    if (body.id !== undefined && body.id !== expectedId) {
      throw new ProtocolError(`response id ${String(body.id)} does not match request ${expectedId}`);
    }
    return body.result;
  }

  /**
   * Send a notification and do not wait for a reply.
   *
   * The server answers 202 with no body for a notification. Reading the body would be harmless; waiting for a
   * JSON-RPC result would not, because there is not one.
   */
  async notify(method: string, params: unknown): Promise<void> {
    const response = await fetch(this.endpoint, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        ...(this.token === undefined ? {} : { authorization: `Bearer ${this.token}` }),
        ...(this.sessionId === undefined ? {} : { "mcp-session-id": this.sessionId }),
      },
      body: JSON.stringify({ jsonrpc: "2.0", method, params }),
    }).catch(() => null);

    // A rejected notification is not fatal: the session is already established, and the spec makes this
    // notification optional in practice. Swallowing it here is honest -- the alternative is failing a
    // successful handshake over an acknowledgement.
    if (response !== null && !response.ok && response.status !== 202) {
      // Read and discard the body so the socket is released.
      await response.text().catch(() => undefined);
    }
  }

  async close(): Promise<void> {
    // No persistent connection to release. Present so the transport interface is uniform.
  }
}

// ---------------------------------------------------------------------------- the client

export interface ClientOptions {
  /** HTTP endpoint, e.g. `http://127.0.0.1:7777/mcp`. Mutually exclusive with `transport`. */
  url?: string;
  /** Bearer token for `url`. */
  token?: string;
  /** A custom transport. Takes precedence over `url`. */
  transport?: Transport;
  timeoutMs?: number;
}

/** The eight capabilities, as methods. */
export class CortexClient {
  private readonly transport: Transport;
  private initialized = false;
  private serverInfo: { name: string; version: string } | null = null;

  constructor(options: ClientOptions) {
    if (options.transport) {
      this.transport = options.transport;
    } else if (options.url) {
      this.transport = new HttpTransport(options.url, options.token, options.timeoutMs);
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
    if (this.initialized && this.serverInfo) return this.serverInfo;

    const result = (await this.transport.request("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "cortexdb-sdk", version: "0.1.0" },
    })) as { serverInfo?: { name?: string; version?: string } };

    this.serverInfo = {
      name: result?.serverInfo?.name ?? "cortexdb",
      version: result?.serverInfo?.version ?? "unknown",
    };
    this.initialized = true;

    // Through `notify`, not `request`: a notification has no response, and awaiting one stalls for the full
    // timeout before the first real call.
    await this.transport.notify("notifications/initialized", {});
    return this.serverInfo;
  }

  /**
   * Call a tool.
   *
   * The MCP response wraps tool output in a content array with `isError`. Both layers have to be
   * unwrapped, and a tool that reports `isError: true` must become a `ToolError` rather than a
   * successful result carrying an error string -- otherwise `try/catch` silently stops working.
   */
  private async call(name: string, args: Record<string, unknown>): Promise<unknown> {
    await this.initialize();

    const result = (await this.transport.request("tools/call", { name, arguments: args })) as {
      content?: { type: string; text?: string }[];
      structuredContent?: unknown;
      isError?: boolean;
    };

    const text = result?.content?.find((item) => item.type === "text")?.text;
    const payload = result?.structuredContent ?? (text === undefined ? undefined : safeParse(text));

    if (result?.isError) {
      const message =
        typeof payload === "object" && payload !== null && "error" in payload
          ? String((payload as { error: unknown }).error)
          : (text ?? `tool ${name} failed`);
      throw new ToolError(message, payload);
    }

    return payload;
  }

  // ---------------------------------------------------------------- the eight capabilities

  /** Search without a token budget. Says what the store knows. */
  async search(
    query: string,
    options: {
      topK?: number; topic?: string; sessionId?: string; at?: string; mode?: RetrievalMode;
      vectorIndex?: "exact" | "ivf" | "ivf-pq" | "hnsw"; useFeedback?: boolean;
    } = {},
  ): Promise<SearchResult> {
    return (await this.call("memory_search", {
      query,
      ...(options.topK === undefined ? {} : { top_k: options.topK }),
      ...(options.mode === undefined ? {} : { mode: options.mode }),
      ...(options.topic === undefined ? {} : { topic: options.topic }),
      ...(options.sessionId === undefined ? {} : { session_id: options.sessionId }),
      ...(options.vectorIndex === undefined ? {} : { vector_index: options.vectorIndex }),
      ...(options.useFeedback === undefined ? {} : { use_feedback: options.useFeedback }),
      ...(options.at === undefined ? {} : { at: options.at }),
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
    options: { maxTokens?: number; topic?: string; at?: string } = {},
  ): Promise<ContextResult> {
    return (await this.call("memory_context", {
      query,
      ...(options.maxTokens === undefined ? {} : { max_tokens: options.maxTokens }),
      ...(options.topic === undefined ? {} : { topic: options.topic }),
      ...(options.at === undefined ? {} : { at: options.at }),
    })) as ContextResult;
  }

  /** Write a fact. `replaces` closes the predecessor's validity rather than deleting it. */
  async write(
    input: {
      content: string;
      id?: string;
      topic?: string;
      source?: SourceAuthority;
      guardrail?: boolean;
      valid_from?: string;
      valid_to?: string;
      replaces?: string[];
    },
  ): Promise<WriteResult> {
    const { guardrail, ...args } = input;
    return (await this.call("memory_write", {
      ...args,
      ...(guardrail === undefined ? {} : { is_guardrail: guardrail }),
    })) as WriteResult;
  }

  /** Link two facts. `weight` reaches the transition matrix; it is not decorative. */
  async link(
    from: string,
    to: string,
    kind: EdgeKind,
    options: { weight?: number } = {},
  ): Promise<{ id: number; created: boolean; interpretation: string }> {
    return (await this.call("memory_link", {
      from,
      to,
      kind,
      ...(options.weight === undefined ? {} : { weight: options.weight }),
    })) as { id: number; created: boolean; interpretation: string };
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
  ): Promise<{ reinforced: string[]; outcome: string }> {
    return (await this.call("memory_feedback", {
      ids,
      ...(options.outcome === undefined ? {} : { outcome: options.outcome }),
      ...(options.note === undefined ? {} : { note: options.note }),
    })) as { reinforced: string[]; outcome: string };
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

  /** Maintenance: stats, conflicts, related, rollback, and erasure. */
  async manage(
    op: "stats" | "conflicts" | "related" | "rollback" | "rollback_preview" | "route_feedback",
    args: Record<string, unknown> = {},
  ): Promise<unknown> {
    return this.call("memory_manage", { op, ...args });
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
      outside_database: string[];
      summary: string;
    };
  }

  async close(): Promise<void> {
    await this.transport.close();
  }
}

function safeParse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    // A tool may return plain text. Returning the string is correct; throwing here would turn a
    // valid response into a protocol error.
    return text;
  }
}
