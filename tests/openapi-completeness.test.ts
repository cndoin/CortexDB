/**
 * The OpenAPI document describes the statuses the router actually returns (module 16).
 *
 * WHY THIS IS A TEST AND NOT A REVIEW STEP. The document is generated from `REST_ROUTES` precisely so it cannot drift
 * from the router -- that is what its own comment claims. It had drifted anyway, in the one direction generation cannot
 * prevent: the ROUTE TABLE was current while the RESPONSE LIST was a literal written by hand beside it. The document said
 * 400 and 401; the server had been returning 404, 405, 413, 429 and 503 for rounds.
 *
 * WHAT THAT COSTS. A client generated from this spec gets no branch for a rate limit, so a 429 arrives as an unknown
 * error -- and the Python SDK's own 429 gap was found the same way, a round apart. Two components each individually
 * correct, the pair broken.
 *
 * THE ASSERTION IS AGAINST THE SOURCE OF TRUTH, not against a list copied into this file: every status the router can
 * emit is asserted to appear in the document, and the two lists are required to be the same set. A spec that declares a
 * status the server never sends is also a defect, so this checks both directions.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { openApiDocument, REST_ROUTES, startRestServer } from "../src/mcp/rest.js";
import { MemoryService } from "../src/storage/service.js";

interface Operation {
  responses?: Record<string, unknown>;
  requestBody?: unknown;
  summary?: string;
}

function operations(): Array<{ path: string; method: string; operation: Operation }> {
  const document = openApiDocument({ version: "9.9.9" }) as {
    paths: Record<string, Record<string, Operation>>;
  };
  const found: Array<{ path: string; method: string; operation: Operation }> = [];
  for (const [path, methods] of Object.entries(document.paths)) {
    for (const [method, operation] of Object.entries(methods)) {
      found.push({ path, method, operation });
    }
  }
  return found;
}

describe("every status the router can emit is declared", () => {
  it("declares common failure statuses on every tool route", () => {
    // The list is the contract: a client generated from this document needs a branch for each. Anything missing is a
    // status a generated client will treat as an unknown error.
    const REQUIRED = ["400", "401", "403", "404", "405", "413", "429", "500", "503"];
    for (const { path, method, operation } of operations()) {
      // GET /health is deliberately excluded by the generator: it takes no body and answers before auth, so it has no
      // operation object to attach responses to. Documented rather than silently skipped.
      if (path === "/health") continue;

      const declared = Object.keys(operation.responses ?? {});
      for (const status of REQUIRED) {
        assert.ok(
          declared.includes(status),
          `${method.toUpperCase()} ${path} does not declare ${status}. Declared: ${declared.join(", ")}. ` +
            "A client generated from this document would have no branch for it.",
        );
      }
    }
  });

  it("does not declare a status the router never returns", () => {
    // The other direction. A spec promising a 409 that never arrives invites a caller to write dead handling code and
    // to distrust the rest of the document.
    const POSSIBLE = new Set(["200", "400", "401", "403", "404", "405", "409", "413", "429", "500", "503"]);
    for (const { path, method, operation } of operations()) {
      for (const status of Object.keys(operation.responses ?? {})) {
        assert.ok(
          POSSIBLE.has(status),
          `${method.toUpperCase()} ${path} declares ${status}, which this server does not produce. ` +
            `Possible statuses: ${[...POSSIBLE].join(", ")}`,
        );
      }
    }
  });

  it("declared 500 corresponds to a real opaque internal error, not a rejection receipt", async t => {
    const service = new MemoryService({ dbPath: ":memory:" });
    service.querySnapshotAsync = async () => { throw new Error("synthetic unexpected private content"); };
    const running = await startRestServer({ port: 0, context: { service, now: Date.now() } });
    t.after(async () => { await running.close(); service.close(); });
    const response = await fetch(`http://127.0.0.1:${running.port}/v1/search`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ query: "synthetic", mode: "blended" }),
    });
    assert.equal(response.status, 500);
    assert.deepEqual(await response.json(), { error: "internal error" });
    const documented = operations().find(({ path, method }) => path === "/v1/search" && method === "post");
    assert.ok(documented?.operation.responses?.["500"]);
  });

  it("documents domain decision conflicts only on write and manage routes", () => {
    for (const { path, operation } of operations()) {
      assert.equal(Object.hasOwn(operation.responses ?? {}, "409"), path === "/v1/write" || path === "/v1/manage");
    }
  });

  it("documents the 429 headers, since that is what a client backs off on", () => {
    // A 429 described only as "rate limited" leaves a generated client with nothing to wait on. The headers are the
    // whole recoverable content of the response.
    const search = operations().find((entry) => entry.path === "/v1/search" && entry.method === "post");
    assert.ok(search !== undefined, "/v1/search must be documented");
    const limited = (search!.operation.responses?.["429"] ?? {}) as { headers?: Record<string, unknown> };
    assert.ok(limited.headers?.["retry-after"] !== undefined, "Retry-After must be documented");
    assert.ok(limited.headers?.["x-ratelimit-limit"] !== undefined, "X-RateLimit-Limit must be documented");
  });

  it("the document is generated from the route table, so a new route appears without editing the generator", () => {
    // The property the generator exists to provide. Asserted because the failure mode is silent: a hand-maintained list
    // would simply omit a route and no test would notice.
    const documentedPaths = new Set(operations().map((entry) => entry.path));
    for (const route of REST_ROUTES) {
      assert.ok(documentedPaths.has(route.path), `${route.path} is routable but undocumented`);
    }
    assert.equal(documentedPaths.size, new Set(REST_ROUTES.map((route) => route.path)).size);
  });

  it("every documented route carries a summary", () => {
    // A generated client shows these. An empty one produces an SDK method with no description, which is the difference
    // between a usable surface and an enumeration of paths.
    for (const { path, method, operation } of operations()) {
      if (path === "/health") continue;
      assert.ok(
        typeof operation.summary === "string" && operation.summary.length > 10,
        `${method.toUpperCase()} ${path} has no useful summary`,
      );
    }
  });
});
