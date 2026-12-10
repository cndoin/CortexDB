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

import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createHash, timingSafeEqual, randomBytes } from "node:crypto";

import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { Server } from "@modelcontextprotocol/sdk/server/index.js";
import type { ProjectGrant, TenantAccess } from "./tenancy.js";
import { RateLimiter, rateLimitFromEnv, type RateLimitOptions } from "./rate-limit.js";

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
}

export interface RunningHttpTransport {
  port: number;
  host: string;
  path: string;
  /** Shared token in legacy mode, if configured. */
  token: string | undefined;
  close(): Promise<void>;
}

const LOOPBACK = new Set(["127.0.0.1", "::1", "localhost"]);

function isLoopback(host: string): boolean {
  return LOOPBACK.has(host);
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

  const token = options.token;
  if (options.tenancy && token !== undefined) throw new Error("Scoped MCP cannot use a shared bearer token");
  if (!isLoopback(host) && !token && !options.tenancy) {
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

  // Session id -> transport. Bounded by the number of live clients, and cleaned up on close.
  const sessions = new Map<string, { transport: StreamableHTTPServerTransport; credential?: string }>();

  const httpServer = createServer((req, res) => {
    void handle(req, res).catch(() => {
      if (!res.headersSent) res.writeHead(500).end();
      else if (!res.writableEnded) res.destroy();
    });
  });

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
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
    const sessionId = req.headers["mcp-session-id"];
    const key = typeof sessionId === "string" ? sessionId : undefined;
    const session = key === undefined ? undefined : sessions.get(key);
    if (sessionId !== undefined && (!session || session.credential !== grant?.credential)) {
      res.writeHead(404).end();
      return;
    }
    let transport = session?.transport;
    if (!transport) {
      const created = new StreamableHTTPServerTransport({
        sessionIdGenerator: () => randomBytes(16).toString("hex"),
        enableJsonResponse: true,
        onsessioninitialized: (id) => {
          sessions.set(id, { transport: created, credential: grant?.credential });
        },
        onsessionclosed: (id) => { sessions.delete(id); },
      });
      created.onclose = () => {
        // Cleanup on the transport's own close, so a dropped session cannot leak an entry.
        const id = created.sessionId;
        if (id !== undefined) sessions.delete(id);
      };
      // One Server per session, because a Server can only ever be connected to one transport.
      await serverFactory(grant).connect(created);
      transport = created;
    }

    try {
      await transport.handleRequest(req, res, await readBody(req, maxBody));
    } catch (error) {
      if (!res.headersSent) {
        // ------------------------------------------------------------------ client faults are not server faults
        //
        // MEASURED DEFECT this corrects. `readBody` rejects with two different errors that mean two different things:
        // "request body was not valid JSON" (the CLIENT sent something unparseable) and "request body exceeded N bytes"
        // (the CLIENT sent too much). Both were answered 500. A 500 tells a caller the SERVER is broken and invites a retry
        // of a request that will always fail the same way -- and it hides a real client bug behind a server-fault signal,
        // which is exactly what a monitoring dashboard should not report as our outage.
        //
        // The distinction is made by the same narrow reasoning as `clientErrorStatus` in rest.ts: only messages this
        // transport itself produces for a bad body become 400. Anything else -- a protocol implementation error, a thrown
        // TypeError, a store failure -- stays 500, because guessing "client error" for a crash would hide a bug from the
        // caller AND from the logs.
        const message = error instanceof Error ? error.message : String(error);
        const isClientFault =
          /not valid JSON/.test(message) || /exceeded \d+ bytes/.test(message);
        const status = isClientFault ? 400 : 500;
        res.writeHead(status, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            error: {
              // -32700 is JSON-RPC's "parse error", which is what a malformed body is. Using -32603 (internal error) for a
              // client's syntax mistake tells a JSON-RPC client to treat its own bad request as our fault.
              code: isClientFault ? -32700 : -32603,
              message,
            },
            id: null,
          }),
        );
      }
    }

    // NO `finally { transport.close() }` HERE, and its absence is deliberate.
    //
    // The first version had one, and it broke every request after the handshake: closing the transport
    // discards the negotiated protocol version and capability set, so the next request found an
    // uninitialized session and answered "Server not initialized" with a 400. A per-request close is only
    // correct for a stateless protocol, and MCP is not one.
    //
    // The transport lives as long as its session. It is closed by the client sending DELETE, or by
    // `close()` below when the server shuts down -- never per request.
  }

  await new Promise<void>((resolve, reject) => {
    httpServer.once("error", reject);
    httpServer.listen(options.port, host, () => {
      httpServer.removeListener("error", reject);
      resolve();
    });
  });

  const address = httpServer.address();
  const actualPort = typeof address === "object" && address !== null ? address.port : options.port;

  return {
    port: actualPort,
    host,
    path,
    token,
    close: async () => {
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
 * is solved by waiting. Exceeding the cap destroys the socket rather than buffering, because a caller who sends
 * more than a megabyte of JSON to a memory server is not going to be served correctly by a bigger buffer.
 */
function readBody(req: IncomingMessage, maxBytes: number): Promise<unknown> {
  return new Promise((resolve, reject) => {
    if (req.method === "GET" || req.method === "DELETE") {
      resolve(undefined);
      return;
    }

    const chunks: Buffer[] = [];
    let total = 0;

    req.on("data", (chunk: Buffer) => {
      total += chunk.length;
      if (total > maxBytes) {
        req.destroy();
        reject(new Error(`request body exceeded ${maxBytes} bytes`));
        return;
      }
      chunks.push(chunk);
    });

    req.on("end", () => {
      const text = Buffer.concat(chunks).toString("utf8");
      if (text.trim() === "") {
        resolve(undefined);
        return;
      }
      try {
        resolve(JSON.parse(text));
      } catch {
        reject(new Error("request body was not valid JSON"));
      }
    });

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
  return {
    port,
    host: env.CORTEXDB_HTTP_HOST ?? "127.0.0.1",
    rateLimit: rateLimitFromEnv(env),
    ...(env.CORTEXDB_HTTP_TOKEN === undefined ? {} : { token: env.CORTEXDB_HTTP_TOKEN }),
    ...(env.CORTEXDB_HTTP_PATH === undefined ? {} : { path: env.CORTEXDB_HTTP_PATH }),
  };
}
