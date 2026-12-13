import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { Server } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { readBoundedFile } from "../ingest/bounded-file.js";
import { memoiseWithReset } from "./bootstrap.js";
import { advertisedTools } from "./tools.js";

const loopback = new Set(["localhost", "127.0.0.1", "[::1]"]);

export function startProjectProxy(upstream: string, tokenFile: string): void {
  const url = new URL(upstream);
  if ((url.protocol !== "https:" && !(url.protocol === "http:" && loopback.has(url.hostname))) ||
      url.username || url.password || url.search || url.hash) {
    throw new Error("Use a loopback HTTP or HTTPS MCP URL without credentials, query parameters or a fragment.");
  }
  const token = readBoundedFile(tokenFile, 2048, "Project token file is too large.").toString("utf8").trim();
  if (!/^[A-Za-z0-9._~+\/=-]{24,512}$/.test(token)) throw new Error("Invalid project bearer token file");

  let shutdown: (() => Promise<void>) | undefined;
  const getClient = memoiseWithReset(async () => {
    const client = new Client({ name: "cortexdb-project-proxy", version: "0.1.0" });
    const transport = new StreamableHTTPClientTransport(url, {
      requestInit: { headers: { Authorization: `Bearer ${token}` } },
      fetch: (resource, init) => fetch(resource, { ...init, redirect: "error" }),
    });
    try {
      await client.connect(transport, { timeout: 10_000 });
      shutdown = async () => {
        try {
          await transport.terminateSession();
        } finally {
          await client.close();
        }
      };
      return client;
    } catch {
      await client.close();
      throw new Error("The configured CortexDB MCP server could not be reached with this project credential.");
    }
  });

  serveStdio(() => {
    const server = new Server({ name: "cortexdb-project-proxy", version: "0.1.0" }, {
      capabilities: { tools: {} },
    });
    server.setRequestHandler("tools/list", async ({ params }, { mcpReq }) => {
      const client = await getClient();
      const result = await client.listTools(params, { timeout: 30_000, signal: mcpReq.signal });
      return { ...result, tools: advertisedTools(result.tools) };
    });
    server.setRequestHandler("tools/call", async ({ params }, { mcpReq }) => {
      const client = await getClient();
      return client.callTool(params, { timeout: 30_000, signal: mcpReq.signal });
    });
    return server;
  });

  let stopping = false;
  const stop = () => {
    if (stopping) return;
    stopping = true;
    const deadline = setTimeout(() => process.exit(0), 1000);
    deadline.unref();
    void Promise.resolve().then(() => shutdown?.()).finally(() => process.exit(0));
  };
  process.stdin.once("end", stop);
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
}
