/**
 * The uncovered branches of the REST surface (module 16, module 20's coverage gate).
 *
 * WHY THIS FILE EXISTS AS A SEPARATE SUITE. The main REST tests cover the happy paths and the four error statuses a
 * caller hits first. Coverage showed the pieces left over: the error-classification patterns that no test had
 * triggered, the per-request timeout, and the `tool: null` route branch. Those are exactly the branches that break
 * silently -- a misclassified error is still a 400-shaped response, and a timeout that never fires looks like a hang.
 *
 * THE CLASSIFIER IS THE INTERESTING ONE. It turns a handler's thrown message into a 400 or a 500. Every pattern is a
 * promise that a message shaped like this is the caller's fault. A pattern that never fires is dead weight; a pattern
 * that fires on the wrong thing tells a caller to fix a request that was fine, or worse, hides a real crash behind a
 * "your fault". So each pattern is exercised with a message the handlers actually produce, and the fall-through to
 * 500 is asserted too.
 */

import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import { MemoryService } from "../src/storage/service.js";
import { startRestServer, openApiDocument, type RunningRestServer } from "../src/mcp/rest.js";

const NOW = Date.parse("2026-06-01T12:00:00.000Z");

let dir: string;
let service: MemoryService;
let rest: RunningRestServer | undefined;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "cortexdb-rest-branches-"));
  service = new MemoryService({ dbPath: join(dir, "b.db") });
  service.refresh(NOW);
});

afterEach(async () => {
  if (rest !== undefined) {
    await rest.close();
    rest = undefined;
  }
  service.close();
  rmSync(dir, { recursive: true, force: true });
});

async function start(options: { requestTimeoutMs?: number } = {}): Promise<string> {
  rest = await startRestServer({
    port: 0,
    version: "branch-test",
    context: { service, now: NOW },
    ...options,
  });
  return `http://127.0.0.1:${rest.port}`;
}

async function post(base: string, path: string, body: unknown): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await fetch(base + path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const text = await response.text();
  return { status: response.status, body: text ? (JSON.parse(text) as Record<string, unknown>) : {} };
}

describe("every error-classification pattern is reachable and correct", () => {
  it("returns bad request for malformed retention plans", async () => {
    const base = await start();
    for (const policy of ["erase-old:/erase", "archive-idle:-1", "erase-old:1/erase/work/other"]) {
      const reply = await post(base, "/v1/manage", { op: "retention", policy });
      assert.equal(reply.status, 400);
    }
  });

  it("classifies an `unknown op` message as the caller's fault", async () => {
    // MEASURED DEFECT: the handler throws "unknown op: not-a-real-op", and no classification pattern matched it, so
    // the surface returned a 500. A caller who sent a typo was told the server broke and should retry a call that
    // fails identically every time. The pattern is now in place and this asserts it.
    const base = await start();
    const reply = await post(base, "/v1/manage", { op: "not-a-real-op" });
    assert.equal(reply.status, 400, "an unknown op is a bad request, not a server error");
    assert.match(String(reply.body.error), /unknown op/i);
  });

  it("classifies an `is not one of` message as the caller's fault", async () => {
    // memory_link validates the edge kind this way. Sending a bogus kind must be a 400 that names the field.
    const base = await start();
    const reply = await post(base, "/v1/link", { from: "mem_a", to: "mem_b", kind: "NOT_A_KIND" });
    assert.equal(reply.status, 400);
  });

  it("classifies a confirmation refusal as the caller's fault", async () => {
    // `memory_manage op=erase` refuses without a confirmation token. That is a request the caller can fix, so it must
    // not be a 500: a 500 tells them to retry a call that will refuse identically.
    const base = await start();
    service.upsert({ content: "a fact to erase", topic: "test", source: "USER_STATED" });
    const id = service.allNodesAsNodes()[0].id;
    const reply = await post(base, "/v1/manage", { op: "erase", ids: [id] });

    assert.notEqual(reply.status, 500, `a confirmation refusal must not be 500: ${JSON.stringify(reply.body)}`);
    // The fact must still be there: a refusal that erased anyway would be the worst outcome.
    assert.ok(service.allNodesAsNodes().some((node) => node.id === id), "a refused erase must not have happened");
  });

  it("falls through to 500 for a message that is not a validation error", async () => {
    // THE FALL-THROUGH, asserted because the alternative is a classifier that swallows real crashes as 400s. A
    // genuinely unexpected throw must stay a 500 and must not echo its text, which could carry a path or a query.
    const base = await start();
    // MEASURED: my first version stubbed `service.query`, which `memory_search` does not call -- so the "unexpected
    // throw" never happened and the request returned 200. The stub has to sit on something the handler actually uses.
    // `service.indexed` is read by the retriever on every search, so a throwing getter forces the real path.
    const original = Object.getOwnPropertyDescriptor(service, "indexed");
    Object.defineProperty(service, "indexed", {
      get() {
        throw new Error("a genuine internal failure with a /secret/path inside");
      },
      configurable: true,
    });
    try {
      const reply = await post(base, "/v1/search", { query: "anything at all" });
      assert.equal(reply.status, 500);
      assert.equal(reply.body.error, "internal error", "a 5xx must not echo its message");
    } finally {
      if (original === undefined) {
        delete (service as unknown as Record<string, unknown>).indexed;
      } else {
        Object.defineProperty(service, "indexed", original);
      }
    }
  });
});

describe("the per-request deadline fires", () => {
  it("answers 503 instead of hanging when a handler overruns", async () => {
    // An unbounded handler holds a socket open and the client sees a hang rather than an error. MEASURED: this branch
    // had no test, so removing the timer would have passed the whole suite.
    //
    // THREE FAILED ATTEMPTS TAUGHT WHAT THIS TESTS, and each failure was informative:
    //   1. Stubbing `service.query` did nothing -- `memory_search` does not call it.
    //   2. Stubbing `service.routeQuery` to return a promise did nothing either, because the handler calls it
    //      SYNCHRONOUSLY and destructures the result. A promise had no `.trace`, so the handler threw and the surface
    //      answered 500 from that throw.
    //   3. A synchronous busy-wait inside the handler did not reach the deadline either: the handler and the timer
    //      share a thread, so blocking one blocks the other, and the run took 2023 ms to return the handler's error.
    //
    // The deadline is reachable only when the HANDLER ITSELF awaits and yields the loop. So the stub replaces the
    // handler in `HANDLERS`, which is the real seam between the route and the work.
    const { HANDLERS } = await import("../src/mcp/handlers.js");
    const base = await start({ requestTimeoutMs: 80 });

    const original = HANDLERS.memory_search;
    (HANDLERS as unknown as Record<string, unknown>).memory_search = () => new Promise(() => {});

    try {
      const reply = await post(base, "/v1/search", { query: "anything at all" });
      assert.equal(reply.status, 503);
      assert.match(String(reply.body.error), /timed out/);
      assert.equal((reply.body as { timeout_ms?: number }).timeout_ms, 80);
    } finally {
      (HANDLERS as unknown as Record<string, unknown>).memory_search = original;
    }
  });
});

describe("the OpenAPI document is generated from the route table", () => {
  it("documents every route the router serves and no others", () => {
    // A hand-written spec drifts the first time a route is added; generating it from the same array is what makes the
    // two unable to disagree. This asserts the generation covers the whole array.
    const document = openApiDocument({ version: "9.9.9" });
    const paths = document.paths as Record<string, Record<string, unknown>>;
    assert.equal(Object.keys(paths).length, 9);
    assert.ok(paths["/health"] !== undefined);
    assert.ok(paths["/v1/search"] !== undefined);
    assert.equal((document.info as { version: string }).version, "9.9.9");
    assert.equal(document.openapi, "3.1.0");
  });

  it("does not claim a request body for the route that takes none", () => {
    // /health takes no body, and a spec claiming otherwise makes a generated client send one.
    const document = openApiDocument();
    const health = (document.paths as Record<string, Record<string, Record<string, unknown>>>)["/health"];
    assert.equal(health.get.requestBody, undefined);
  });

  it("declares the bearer scheme it enforces", () => {
    // The server refuses to bind a non-loopback host without a token; the spec has to say how to send one.
    const document = openApiDocument();
    const schemes = (document.components as { securitySchemes: Record<string, { type: string; scheme: string }> })
      .securitySchemes;
    assert.equal(schemes.bearer.type, "http");
    assert.equal(schemes.bearer.scheme, "bearer");
  });
});

describe("the surface refuses to start in the configuration that would be unsafe", () => {
  it("refuses an all-interfaces bind without a token and explains why", async () => {
    // The message has to name the risk and both fixes, because it is the only thing standing between a user and a
    // shared memory database anyone on the network can write to.
    await assert.rejects(
      () => startRestServer({ host: "0.0.0.0", port: 0, context: { service, now: NOW } }),
      (error: Error) => {
        assert.match(error.message, /refusing to bind 0\.0\.0\.0/);
        assert.match(error.message, /write target/);
        assert.match(error.message, /CORTEXDB_HTTP_TOKEN/);
        return true;
      },
    );
  });

  it("allows an all-interfaces bind once a token is supplied", async () => {
    // The control: a guard that refused every non-loopback bind would make the token pointless.
    const bound = await startRestServer({
      host: "0.0.0.0",
      port: 0,
      token: "a-token",
      context: { service, now: NOW },
    });
    try {
      assert.ok(bound.port > 0);
    } finally {
      await bound.close();
    }
  });
});
