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
 * WHAT IT DOES NOT DO. It does not implement authentication beyond a shared bearer token, so it is not a
 * multi-tenant service and the docs say so. Per-user identity, rate limiting per caller and audit attribution
 * belong to a deployment, not to this process.
 */

import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { timingSafeEqual, randomBytes } from "node:crypto";

import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { Server } from "@modelcontextprotocol/sdk/server/index.js";

export interface HttpTransportOptions {
  /** Port to listen on. 0 asks the OS for a free one, which is what the tests use. */
  port: number;
  /** Interface to bind. Defaults to loopback; a non-loopback host requires `token`. */
  host?: string;
  /** Bearer token required for every request when set. */
  token?: string;
  /**
   * Path the endpoint answers on.
   *
   * A fixed, unremarkable path rather than something like `/mcp/v1/inspect`: the token is the control, and a
   * secret path is not a secret once it is in a client's config file.
   */
  path?: string;
  /** Body size cap in bytes. A memory write is text; 1 MiB is generous and bounds a hostile request. */
  maxBodyBytes?: number;
}

export interface RunningHttpTransport {
  port: number;
  host: string;
  path: string;
  /** The token actually in use. Generated when a non-loopback bind was requested without one. */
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
  server: Server,
  options: HttpTransportOptions,
): Promise<RunningHttpTransport> {
  const host = options.host ?? "127.0.0.1";
  const path = options.path ?? "/mcp";
  const maxBody = options.maxBodyBytes ?? 1024 * 1024;

  let token = options.token;
  if (!isLoopback(host) && !token) {
    throw new Error(
      `refusing to bind ${host} without a token: this transport can write to the store, and a shared memory ` +
        `database reachable from the network without authentication is a write target. Set CORTEXDB_HTTP_TOKEN, ` +
        `or bind 127.0.0.1 and let each client spawn its own server.`,
    );
  }

  // A loopback bind with a token still enforces it; a loopback bind without one is the local-development case
  // and is left open on purpose, because requiring a token there would push people to hardcode one.
  const expected = token === undefined ? undefined : Buffer.from(token);

  const httpServer = createServer((req, res) => {
    void handle(req, res);
  });

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    // The endpoint path is checked before anything else so a scanner finds a 404 rather than a protocol error
    // that confirms what is running here.
    const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
    if (url.pathname !== path) {
      res.writeHead(404).end();
      return;
    }

    if (expected !== undefined) {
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

    // Each request gets its own transport and server connection. Sharing one would mean sharing session state
    // across callers, and MCP sessions carry negotiated capabilities -- two clients negotiating different
    // versions would corrupt each other.
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => randomBytes(16).toString("hex"),
      enableJsonResponse: true,
    });

    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, await readBody(req, maxBody));
    } catch (error) {
      if (!res.headersSent) {
        res.writeHead(500, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            error: { code: -32603, message: error instanceof Error ? error.message : String(error) },
            id: null,
          }),
        );
      }
    } finally {
      // The transport owns the response; closing here releases its streams without ending the shared McpServer.
      await transport.close().catch(() => undefined);
    }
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
  const port = Number(env.CORTEXDB_HTTP_PORT);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`CORTEXDB_HTTP_PORT must be a port number, got ${env.CORTEXDB_HTTP_PORT}`);
  }
  return {
    port,
    host: env.CORTEXDB_HTTP_HOST ?? "127.0.0.1",
    ...(env.CORTEXDB_HTTP_TOKEN === undefined ? {} : { token: env.CORTEXDB_HTTP_TOKEN }),
    ...(env.CORTEXDB_HTTP_PATH === undefined ? {} : { path: env.CORTEXDB_HTTP_PATH }),
  };
}
