import { statSync } from "node:fs";
import { isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { McpError } from "@modelcontextprotocol/sdk/types.js";
import {
  CortexClient,
  ProtocolError,
  ToolError,
  TransportError,
  type Transport,
} from "./client.js";

export interface LocalClientOptions {
  /** Absolute path to the SQLite file. */
  database: string;
  /** Defaults to true. Set false only for an explicitly writable integration. */
  readOnly?: boolean;
  keyFile?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
}

/** The official client owns framing, negotiation, cancellation and subprocess shutdown. */
class LocalTransport implements Transport {
  private client?: Client;
  constructor(private readonly options: LocalClientOptions) {}

  async request(method: string, params: unknown): Promise<unknown> {
    const {
      database,
      keyFile,
      readOnly,
      signal,
      timeoutMs: timeout,
    } = this.options;
    if (signal?.aborted) throw new TransportError("request cancelled");
    try {
      if (method === "initialize") {
        const wire = new StdioClientTransport({
          command: process.execPath,
          args: [fileURLToPath(new URL("../mcp/server.js", import.meta.url))],
          env: {
            CORTEXDB_PATH: database,
            CORTEXDB_READ_ONLY: readOnly === false ? "0" : "1",
            ...(keyFile ? { CORTEXDB_KEY_FILE: keyFile } : {}),
          },
          stderr: "ignore",
        });
        const client = new Client({
          name: "cortexdb-local-sdk",
          version: "0.1.0",
        });
        try {
          await client.connect(wire, { signal, timeout });
          this.client = client;
          return { serverInfo: client.getServerVersion() };
        } catch (error) {
          await wire.close();
          throw error;
        }
      }
      if (!this.client || method !== "tools/call")
        throw new ProtocolError("Expected initialized tools/call");
      return await this.client.callTool(
        params as { name: string; arguments: Record<string, unknown> },
        undefined,
        { signal, timeout },
      );
    } catch (error) {
      if (signal?.aborted) throw new TransportError("request cancelled", error);
      if (error instanceof ProtocolError) throw error;
      if (error instanceof McpError) {
        if (error.code === -32601 || error.code === -32600)
          throw new ProtocolError(error.message, error);
        if (error.code === -32602) throw new ToolError(error.message, error);
      }
      throw new TransportError("Local MCP request failed", error);
    }
  }

  async notify(method: string): Promise<void> {
    // Client.connect() already sent this notification during negotiation.
    if (method !== "notifications/initialized")
      throw new ProtocolError("Unsupported notification");
  }

  async close(): Promise<void> {
    const client = this.client;
    this.client = undefined;
    await client?.close();
  }
}

export function createLocalClient(options: LocalClientOptions): CortexClient {
  if (
    !isAbsolute(options.database) ||
    (options.keyFile !== undefined && !isAbsolute(options.keyFile))
  ) {
    throw new TypeError("Use absolute paths for the database and key file");
  }
  if (
    options.timeoutMs !== undefined &&
    (!Number.isSafeInteger(options.timeoutMs) || options.timeoutMs < 1)
  ) {
    throw new TypeError("timeoutMs must be a positive integer");
  }
  if (options.keyFile && !statSync(options.keyFile).isFile())
    throw new TypeError("Expected a key file");
  if (process.env.CORTEXDB_READ_ONLY === "1" && options.readOnly === false) {
    throw new TypeError("CORTEXDB_READ_ONLY prevents writable clients");
  }
  if (
    !options.keyFile &&
    (process.env.CORTEXDB_KEY_FILE ||
      process.env.CORTEXDB_ENCRYPTION_KEY ||
      process.env.CORTEXDB_ENCRYPT === "1")
  ) {
    throw new TypeError(
      "Pass keyFile explicitly when encryption is configured",
    );
  }
  return new CortexClient({
    transport: new LocalTransport({
      ...options,
      timeoutMs: options.timeoutMs ?? 30_000,
    }),
  });
}
