/**
 * Streamable HTTP transport for the MCP server (module 16).
 *
 * WHY THIS EXISTS AT ALL. stdio works when the agent launches the server as a child process, which is what a
 * desktop client does. It does not work when several agents on one machine should share one store, or when the
 * server runs somewhere other than the agent's machine -- and "cross-agent shared memory" is one of the six
 * things this project claims, so a transport that only supports one process per store is a real limitation.
 *
 * THE SECURITY DECISION THAT MATTERS. Streamable HTTP exposes a write API over a network socket. `memory_write`,
 * `memory_manage` with `op=erase` and `op=rollback` are all reachable through it. So this transport:
 *
 *   1. Binds to loopback by default. A server that writes to a shared store must not appear on a LAN because
 *      someone started it -- that is how a memory database becomes a public write target.
 *   2. Requires a bearer token for any non-loopback bind. There is no "trusted network" mode, because a
 *      network that is trusted today is the one that gets a VPN route tomorrow.
 *   3. Refuses to start rather than starting insecurely. A warning in a log is not a control: the operator who
 *      needed to see it has already scrolled past.
 *
 * With tenancy enabled, a project credential selects the isolated store and owns the session.
 */

import { listenHttp } from "./listen.js";
import { isLoopbackHost, requestOriginAllowed } from "./request-origin.js";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createHash, timingSafeEqual, randomBytes } from "node:crypto";

import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { Server } from "@modelcontextprotocol/sdk/server/index.js";
import type { ProjectGrant, TenantAccess } from "./tenancy.js";
import { RateLimiter, rateLimitFromEnv, type RateLimitOptions } from "./rate-limit.js";
import { modernHttp, type ModernServerFactory } from "./modern-http.js";
import { parseUniqueJson } from "../sdk/unique-json.js";

export interface HttpTransportOptions {
  /** Port to listen on. 0 asks the OS for a free one, which is what the tests use. */
  port: number;
  /** Interface to bind. Defaults to loopback; a non-loopback host requires authentication. */
  host?: string;
  /** Bearer token required for every request when set. */
  token?: string;
  tenancy?: TenantAccess;
  /**
   * Path the endpoint answers on.
   *
   * A fixed, unremarkable path rather than something like `/mcp/v1/inspect`: the token is the control, and a
   * secret path is not a secret once it is in a client's config file.
   */
  path?: string;
  /** Body size cap in bytes. A memory write is text; 1 MiB is generous and bounds a hostile request. */
  maxBodyBytes?: number;
  rateLimit?: RateLimitOptions;
  modernServer?: ModernServerFactory;
  /** Bound legacy stateful sessions, including unacknowledged initializations. */
  maxSessions?: number;
  /** Inactive stateful sessions may be reclaimed on subsequent requests. */
  idleSessionMs?: number;
}

export interface RunningHttpTransport {
  /** Live stateful MCP sessions held by this listener. */
  readonly sessionCount: number;
  port: number;
  host: string;
  path: string;
  /** Shared token in legacy mode, if configured. */
  token: string | undefined;
  close(): Promise<void>;
}



/**
 * Start the HTTP transport.
 *
 * Throws rather than degrading: a caller who asked for a network-exposed server and got a loopback one would
 * believe their other agents could reach it, and a caller who asked for authentication and got none would
 * believe the opposite of the truth.
 */
export async function startHttpTransport(
  /**
   * A FACTORY, not a server instance.
   *
   * This is the correction to a real defect: the MCP `Server` class binds to exactly one transport
   * (`Protocol.connect` throws "Already connected to a transport" on the second call), so a shared server
   * cannot serve two sessions. My first version passed one instance and created a transport per session,
   * which threw on the SECOND client -- and the tests did not catch it because they used a single client.
   *
   * A factory is the only shape that works: one `Server` per session, each with its own transport, all
   * writing to the same store.
   */
  serverFactory: (grant?: ProjectGrant) => Server,
  options: HttpTransportOptions,
): Promise<RunningHttpTransport> {
  const host = options.host ?? "127.0.0.1";
  const path = options.path ?? "/mcp";
  const maxBody = options.maxBodyBytes ?? 1024 * 1024;
  const maxSessions = options.maxSessions ?? 256;
  const idleSessionMs = options.idleSessionMs ?? 30 * 60 * 1000;
  if (!Number.isSafeInteger(maxSessions) || maxSessions < 1 ||
      !Number.isSafeInteger(idleSessionMs) || idleSessionMs < 1) {
    throw new Error("maxSessions and idleSessionMs must be positive integers");
  }

  const token = options.token;
  if (options.tenancy && token !== undefined) throw new Error("Scoped MCP cannot use a shared bearer token");
  if (!isLoopbackHost(host) && !token && !options.tenancy) {
    throw new Error(
      `refusing to bind ${host} without a token: this transport can write to the store, and a shared memory ` +
        `database reachable from the network without authentication is a write target. Set CORTEXDB_HTTP_TOKEN, ` +
        `or bind 127.0.0.1 and let each client spawn its own server.`,
    );
  }

  // A loopback bind with a token still enforces it; a loopback bind without one is the local-development case
  // and is left open on purpose, because requiring a token there would push people to hardcode one.
  const expected = token === undefined ? undefined : Buffer.from(token);
  const limiter = new RateLimiter(options.rateLimit);
  const legacyLimitKey = token === undefined ? "anonymous" : createHash("sha256").update(token).digest("hex");

  type Session = {
    transport: StreamableHTTPServerTransport; grant?: ProjectGrant;
    active: number; lastActivity: number;
  };
  // Bound state even if a client loses its initialize acknowledgement and
  // never sends DELETE. Active streams are never expired as idle.
  const sessions = new Map<string, Session>();
  let pendingInitializations = 0;
  function trackSession(entry: Session, res: ServerResponse): void {
    entry.active++;
    const settled = () => {
      res.off("finish", settled);
      res.off("close", settled);
      entry.active--;
      entry.lastActivity = Date.now();
    };
    // An SSE transport may return after creating its stream while the
    // response continues. Track socket lifetime, not the handler promise.
    res.once("finish", settled);
    res.once("close", settled);
  }
  const modern = options.modernServer && modernHttp(options.modernServer, host, maxBody);

  const httpServer = createServer((req, res) => {
    void handle(req, res).catch(() => {
      if (!res.headersSent) res.writeHead(500).end();
      else if (!res.writableEnded) res.destroy();
    });
  });

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    // MCP results and even error responses can reveal the state of a local
    // agent's memory; intermediaries must not reuse them.
    res.setHeader("cache-control", "no-store");
    if (!requestOriginAllowed(req, host)) {
      res.writeHead(403, { "cache-control": "no-store" }).end();
      return;
    }
    // The endpoint path is checked before anything else so a scanner finds a 404 rather than a protocol error
    // that confirms what is running here.
    const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
    if (url.pathname !== path) {
      res.writeHead(404).end();
      return;
    }

    const grant = options.tenancy?.authenticate(req.headers);
    if (options.tenancy) {
      res.setHeader("cache-control", "no-store");
      if (!grant) {
        res.writeHead(401, { "WWW-Authenticate": 'Bearer realm="cortexdb"' }).end();
        return;
      }
      if (!options.tenancy.matchesScope(grant, req.headers)) {
        res.writeHead(403).end();
        return;
      }
    } else if (req.headers["x-cortexdb-require-scope"] !== undefined) {
      res.writeHead(403).end();
      return;
    } else if (expected !== undefined) {
      const header = req.headers.authorization ?? "";
      const presented = header.startsWith("Bearer ") ? Buffer.from(header.slice(7)) : Buffer.alloc(0);
      // Constant-time comparison: a length check first because `timingSafeEqual` throws on mismatched lengths,
      // and that throw would itself leak the length.
      const ok =
        presented.length === expected.length &&
        presented.length > 0 &&
        timingSafeEqual(presented, expected);
      if (!ok) {
        res.writeHead(401, { "WWW-Authenticate": 'Bearer realm="cortexdb"' }).end();
        return;
      }
    }

    // Session termination must remain possible even if the client's request allowance is spent.
    if (limiter.enabled && req.method !== "DELETE") {
      const now = Date.now();
      limiter.prune(now);
      const decision = limiter.take(grant?.credential ?? legacyLimitKey, now);
      res.setHeader("x-ratelimit-limit", decision.limit);
      res.setHeader("x-ratelimit-remaining", decision.remaining);
      if (!decision.allowed) {
        res.writeHead(429, {
          "content-type": "application/json",
          "retry-after": String(Math.ceil(decision.retryAfterMs / 1000)),
        }).end(JSON.stringify({
          jsonrpc: "2.0", error: { code: -32000, message: "Rate limited" }, id: null,
        }));
        return;
      }
    }

    try {
      const body = await readBody(req, maxBody);
      if (await modern?.tryHandle(req, res, url, body, grant)) return;
      await serveLegacy(req, res, body, grant);
    } catch (error) {
      if (res.headersSent) {
        if (!res.writableEnded) res.destroy();
        return;
      }
      const message = error instanceof Error ? error.message : String(error);
      const overflow = /exceeded \d+ bytes/.test(message);
      const isClientFault = overflow || /not valid JSON/.test(message);
      res.writeHead(overflow ? 413 : isClientFault ? 400 : 500, {
        "content-type": "application/json",
        ...(overflow ? { connection: "close" } : {}),
      }).end(JSON.stringify({
        jsonrpc: "2.0",
        error: { code: isClientFault ? -32700 : -32603, message: isClientFault ? message : "Internal error" },
        id: null,
      }));
    }
  }

  async function serveLegacy(req: IncomingMessage, res: ServerResponse, body: unknown, grant?: ProjectGrant) {
    // ONE TRANSPORT PER SESSION, REUSED ACROSS REQUESTS.
    //
    // The first version of this created a transport per REQUEST, which looked stateless and was wrong: MCP is
    // stateful. `initialize` negotiates a protocol version and capabilities and the SDK's transport keeps that
    // state; a fresh transport per request answered every subsequent `tools/list` with "Server not initialized",
    // because the new instance had never been initialized. Measured: 400 on every call after the handshake.
    //
    // A request without a session ID can initialize a session. An existing session has one owning transport.
    // A GET WITH NO SESSION CANNOT BE SERVED. Checked BEFORE any transport is created, because creating one
    // first and then rejecting left the socket held: measured at 307 SECONDS in the test suite, which in
    // production is a client hanging with no diagnostic rather than an error it can act on.
    //
    // A GET opens a server-to-client SSE stream, and a stream needs a session. There is nothing to stream to
    // a caller that has not handshaken, so the honest answer is a refusal.
    if (req.method === "GET" && req.headers["mcp-session-id"] === undefined) {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          error: { code: -32000, message: "Bad Request: no session for this stream" },
          id: null,
        }),
      );
      return;
    }
    const now = Date.now();
    for (const [id, entry] of sessions) {
      if (entry.active === 0 && now - entry.lastActivity >= idleSessionMs) {
        sessions.delete(id);
        void entry.transport.close().catch(() => undefined);
      }
    }
    const sessionId = req.headers["mcp-session-id"];
    const key = typeof sessionId === "string" ? sessionId : undefined;
    const session = key === undefined ? undefined : sessions.get(key);
    if (sessionId !== undefined && (!session || session.grant !== grant)) {
      res.writeHead(404).end();
      return;
    }
    if (session) {
      trackSession(session, res);
      await session.transport.handleRequest(req, res, body);
      return;
    }

    // Reserve capacity before factory.connect can await. An uninitialized
    // transport is never retained, even for malformed or unsupported requests.
    if (sessions.size + pendingInitializations >= maxSessions) {
      res.writeHead(503, { "retry-after": "5", "content-type": "application/json" });
      res.end(JSON.stringify({
        jsonrpc: "2.0", error: { code: -32000, message: "MCP session capacity exhausted; close an old session or retry later" }, id: null,
      }));
      return;
    }
    pendingInitializations++;
    let registered = false;
    let entry: Session;
    const created = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => randomBytes(16).toString("hex"),
      enableJsonResponse: true,
      onsessioninitialized: (id) => {
        registered = true;
        pendingInitializations--;
        sessions.set(id, entry);
      },
      onsessionclosed: (id) => { sessions.delete(id); },
    });
    entry = { transport: created, grant, active: 0, lastActivity: now };
    trackSession(entry, res);
    created.onclose = () => {
      const id = created.sessionId;
      if (id !== undefined) sessions.delete(id);
    };
    try {
      await serverFactory(grant).connect(created);
      await created.handleRequest(req, res, body);
    } finally {
      if (!registered) {
        pendingInitializations--;
        await created.close().catch(() => undefined);
      }
    }
  }

  const actualPort = await listenHttp(httpServer, host, options.port ?? 0);
  const unsubscribe = options.tenancy?.onGrantChange(active => {
    for (const [id, { grant, transport }] of sessions) {
      if (grant && active.get(grant.credential) !== grant) {
        sessions.delete(id);
        void transport.close().catch(() => undefined);
      }
    }
  });

  return {
    get sessionCount() { return sessions.size; },
    port: actualPort,
    host,
    path,
    token,
    close: async () => {
      unsubscribe?.();
      await modern?.close();
      // Sessions first, then the listener: a transport still handling a request when the socket closes
      // would surface as a client-side reset rather than a clean shutdown.
      await Promise.all([...sessions.values()].map(({ transport }) => transport.close().catch(() => undefined)));
      sessions.clear();
      await new Promise<void>((resolve, reject) => {
        httpServer.close((error) => (error ? reject(error) : resolve()));
      });
    },
  };
}

/**
 * Read a request body with a hard cap.
 *
 * A cap rather than a timeout: a slow-loris body and a large body are different problems, and only one of them
 * is solved by waiting. Once the cap is reached, stop collecting bytes and return a response that closes the connection.
 */
function readBody(req: IncomingMessage, maxBytes: number): Promise<unknown> {
  return new Promise((resolve, reject) => {
    if (req.method === "GET" || req.method === "DELETE") {
      resolve(undefined);
      return;
    }

    const chunks: Buffer[] = [];
    let total = 0;

    const receive = (chunk: Buffer) => {
      total += chunk.length;
      if (total > maxBytes) {
        req.off("data", receive);
        req.off("end", completed);
        req.resume();
        reject(new Error(`request body exceeded ${maxBytes} bytes`));
        return;
      }
      chunks.push(chunk);
    };

    const completed = () => {
      try {
        // Both stateful and stateless handlers receive this predecoded
        // object. Do not discard ambiguous members or repair invalid UTF-8.
        const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(Buffer.concat(chunks));
        resolve(text.trim() === "" ? undefined : parseUniqueJson(text));
      } catch {
        reject(new Error("request body was not valid JSON"));
      }
    };

    req.on("data", receive);
    req.once("end", completed);
    req.on("error", reject);
  });
}

/**
 * Resolve transport settings from the environment, so a deployment can configure this without a wrapper script.
 *
 * The token is read from `CORTEXDB_HTTP_TOKEN` and never from an argument: an argument is visible in the process
 * list to every user on the machine.
 */
export function httpOptionsFromEnv(
  env: Record<string, string | undefined> = process.env,
): HttpTransportOptions | null {
  if (env.CORTEXDB_HTTP_PORT === undefined) return null;
  // MEASURED DEFECT this guards against: `Number("")` is 0, and 0 is a legitimate port meaning "choose an ephemeral
  // one". So an EMPTY value passed the integer check and silently became "pick a port for me" instead of the
  // configuration error it is. Trimming first is what distinguishes "the operator left this blank" from "the operator
  // asked for an ephemeral port".
  const raw = env.CORTEXDB_HTTP_PORT.trim();
  const port = raw === "" ? Number.NaN : Number(raw);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`CORTEXDB_HTTP_PORT must be a port number, got ${JSON.stringify(env.CORTEXDB_HTTP_PORT)}`);
  }
  function optionalPositive(name: string): number | undefined {
    if (env[name] === undefined) return undefined;
    const raw = env[name]!.trim();
    const value = /^\d+$/.test(raw) ? Number(raw) : Number.NaN;
    if (!Number.isSafeInteger(value) || value < 1) throw new Error(`${name} must be a positive integer`);
    return value;
  }
  const maxSessions = optionalPositive("CORTEXDB_HTTP_MAX_SESSIONS");
  const idleSessionMs = optionalPositive("CORTEXDB_HTTP_IDLE_SESSION_MS");
  return {
    port,
    host: env.CORTEXDB_HTTP_HOST ?? "127.0.0.1",
    ...(maxSessions === undefined ? {} : { maxSessions }),
    ...(idleSessionMs === undefined ? {} : { idleSessionMs }),
    rateLimit: rateLimitFromEnv(env),
    ...(env.CORTEXDB_HTTP_TOKEN === undefined ? {} : { token: env.CORTEXDB_HTTP_TOKEN }),
    ...(env.CORTEXDB_HTTP_PATH === undefined ? {} : { path: env.CORTEXDB_HTTP_PATH }),
  };
}
