import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream } from "node:stream/web";
import {
  createMcpHandler, isLegacyRequest, localhostAllowedOrigins, originValidationResponse,
  type Server,
} from "@modelcontextprotocol/server";
import type { ProjectGrant } from "./tenancy.js";

export type ModernServerFactory = (grant?: ProjectGrant) => Server;

export function modernHttp(factory: ModernServerFactory, host: string, maxBody: number) {
  const allowedOrigins = ["127.0.0.1", "::1", "localhost"].includes(host) ? localhostAllowedOrigins() : [host];
  const handler = createMcpHandler(
    ({ authInfo }) => factory(authInfo?.extra?.projectGrant as ProjectGrant | undefined),
    { legacy: "reject", responseMode: "json", maxRequestBodySize: maxBody },
  );
  return {
    close: handler.close,
    async tryHandle(req: IncomingMessage, res: ServerResponse, url: URL, body: unknown, grant?: ProjectGrant) {
      if (req.method !== "POST") return false;
      const headers = new Headers();
      for (const [name, values] of Object.entries(req.headers)) {
        for (const value of Array.isArray(values) ? values : values === undefined ? [] : [values]) {
          headers.append(name, value);
        }
      }
      const abort = new AbortController();
      const cancelled = () => abort.abort();
      res.once("close", cancelled);
      try {
        const request = new Request(url, { method: req.method, headers, signal: abort.signal });
        if (await isLegacyRequest(request, body, { maxRequestBodySize: maxBody })) return false;
        // Authorization was checked against CortexDB's project config on the Node request.
        const authInfo = grant ? { token: "", clientId: grant.credential, scopes: [], extra: { projectGrant: grant } } : undefined;
        const response = originValidationResponse(request, allowedOrigins) ??
          await handler.fetch(request, { parsedBody: body, authInfo });
        res.writeHead(response.status, { ...Object.fromEntries(response.headers), "cache-control": "no-store" });
        if (response.body) await pipeline(Readable.fromWeb(response.body as ReadableStream<Uint8Array>), res);
        else res.end();
        return true;
      } finally {
        res.off("close", cancelled);
      }
    },
  };
}
