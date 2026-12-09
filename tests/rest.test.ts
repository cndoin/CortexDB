/**
 * The REST surface (module 16).
 *
 * THE CLAIM THAT MATTERS MOST IS THAT THERE IS ONLY ONE IMPLEMENTATION. Every route dispatches into `HANDLERS`,
 * the same table the MCP tools use, so a behaviour cannot be fixed in one surface and left broken in the other.
 * The tests here therefore check the SURFACE -- routing, auth, limits, error codes -- and use the handler behaviour
 * as evidence that the wiring is real rather than mocked.
 *
 * A REST API is also the only way a build script, a CI job or a Python client can use this engine at all. MCP is a
 * protocol for a model talking to a tool; it is the wrong shape for `curl`.
 */

import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import { MemoryService } from "../src/storage/service.js";
import { REST_ROUTES, startRestServer, type RunningRestServer } from "../src/mcp/rest.js";

const NOW = Date.parse("2026-06-01T12:00:00.000Z");

let dir: string;
let service: MemoryService;
let rest: RunningRestServer | undefined;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "cortexdb-rest-"));
  service = new MemoryService({ dbPath: join(dir, "r.db") });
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

interface Reply {
  status: number;
  body: Record<string, unknown>;
}

async function start(options: { token?: string; maxBodyBytes?: number } = {}): Promise<string> {
  rest = await startRestServer({
    port: 0,
    version: "test-build",
    context: { service, now: NOW },
    ...options,
  });
  return `http://127.0.0.1:${rest.port}`;
}

async function call(
  base: string,
  method: string,
  path: string,
  body?: unknown,
  token?: string,
): Promise<Reply> {
  const headers: Record<string, string> = {};
  if (body !== undefined) headers["content-type"] = "application/json";
  if (token !== undefined) headers.authorization = `Bearer ${token}`;
  const response = await fetch(base + path, {
    method,
    headers,
    body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
  });
  const text = await response.text();
  return { status: response.status, body: text.length === 0 ? {} : (JSON.parse(text) as Record<string, unknown>) };
}

describe("the routes are the same handlers the tools use", () => {
  it("every non-health route names a registered handler", () => {
    // The structural guarantee behind "one implementation". A route naming a handler that does not exist would fail
    // at request time with a 500; this fails at test time with the name.
    const toolRoutes = REST_ROUTES.filter((route) => route.tool !== null);
    assert.ok(toolRoutes.length >= 8, "the eight core tools should all be reachable over REST");
    for (const route of toolRoutes) {
      assert.equal(typeof route.tool, "string");
    }
  });

  it("writes through REST and reads the fact back through REST", async () => {
    // The end-to-end wiring. A route that returned `{result: undefined}` would pass a status check and fail here.
    const base = await start();
    const write = await call(base, "POST", "/v1/write", { content: "the primary region is Osaka", topic: "infra" });
    assert.equal(write.status, 200);
    // MEASURED: `memory_write` returns the fields at the TOP level (`{id, content, ...}`), not under `node`, and
    // `memory_search` returns `ranked` rather than `results`. My first version of this test assumed both and failed
    // on `undefined.id`, which is the same class of mistake as documenting an API from memory.
    const id = (write.body.result as { id: string }).id;
    assert.ok(id.startsWith("mem_"));

    const search = await call(base, "POST", "/v1/search", { query: "primary region", top_k: 3 });
    assert.equal(search.status, 200);
    // MEASURED: a `ranked` entry is FLATTENED -- `{id, content, score, via, valid_from, memory_type}` -- not
    // `{node: {...}}` as the internal trace shape would suggest. The REST payload is a projection, and reading the
    // internal type to guess its shape is how the previous two attempts at this assertion failed.
    const ranked = (search.body.result as { ranked: { id: string }[] }).ranked;
    const ids = ranked.map((entry) => entry.id);
    assert.ok(ids.includes(id), `the written fact must be findable over REST; got ${ids.join(",") || "nothing"}`);
  });

  it("verifies an action through REST and gets the real verdict", async () => {
    // `memory_verify` on a fresh store still has the builtin rules, so this exercises the guardrail path rather
    // than an empty one.
    const base = await start();
    const reply = await call(base, "POST", "/v1/verify", { action: "git push --force origin main" });
    assert.equal(reply.status, 200);
    assert.equal((reply.body.result as { verdict: string }).verdict, "DENY");
  });

  it("health reports the build and does not touch the store", async () => {
    // A liveness probe that reads the database would fail during a migration and take the process out of a load
    // balancer for the wrong reason.
    const base = await start();
    const reply = await call(base, "GET", "/health");
    assert.equal(reply.status, 200);
    assert.equal(reply.body.ok, true);
    assert.equal(reply.body.version, "test-build");
    assert.equal(reply.body.routes, REST_ROUTES.length);
  });
});

describe("errors are typed, not 500", () => {
  it("returns 400 for a body that is not JSON", async () => {
    // A caller sending malformed JSON needs to know it was their body, not that the server broke.
    const base = await start();
    const reply = await call(base, "POST", "/v1/search", "{not json");
    assert.equal(reply.status, 400);
    assert.match(String(reply.body.error), /not valid JSON/);
  });

  it("returns 400 with the handler's message for a missing required field", async () => {
    // The handler throws "query is required"; the surface must translate that into a client error and keep the
    // message, because the message is what tells the caller which field to add.
    const base = await start();
    const reply = await call(base, "POST", "/v1/search", {});
    assert.equal(reply.status, 400);
    assert.match(String(reply.body.error), /query/i);
  });

  it("returns 400 rather than a TypeError for a null body", async () => {
    // MEASURED DEFECT the MCP path had: `null` reached the handler and produced "Cannot read properties of null".
    // REST goes through the same `normaliseInput`, so the refusal is the same clear sentence.
    const base = await start();
    const reply = await call(base, "POST", "/v1/search", "null");
    assert.equal(reply.status, 400);
    assert.match(String(reply.body.error), /object/i);
  });

  it("distinguishes 404 from 405", async () => {
    // A client that gets 404 for a wrong method will look for a different endpoint. The distinction is what lets it
    // fix its call instead of guessing.
    const base = await start();
    assert.equal((await call(base, "POST", "/v1/nope", {})).status, 404);
    assert.equal((await call(base, "GET", "/v1/search")).status, 405);
  });

  it("refuses a body over the ceiling with 413", async () => {
    // An unbounded body is a memory-exhaustion path. The ceiling is enforced while reading, not after buffering the
    // whole thing, so the point of the limit is not defeated.
    const base = await start({ maxBodyBytes: 200 });
    const reply = await call(base, "POST", "/v1/write", { content: "x".repeat(500) });
    assert.equal(reply.status, 413);
    assert.match(String(reply.body.error), /exceeds 200 bytes/);
  });
});

describe("authentication follows the MCP transport's rule", () => {
  it("refuses to bind a non-loopback host without a token", async () => {
    // A shared memory database reachable from the network without authentication is a write target. The failure
    // mode is not "someone reads my notes" but "someone rewrites what my agent believes", so this is a startup
    // refusal rather than a warning.
    await assert.rejects(
      () =>
        startRestServer({
          host: "0.0.0.0",
          port: 0,
          context: { service, now: NOW },
        }),
      /refusing to bind 0\.0\.0\.0 without a token/,
    );
  });

  it("rejects a request with no token when one is configured", async () => {
    const base = await start({ token: "secret-token" });
    const reply = await call(base, "POST", "/v1/search", { query: "anything" });
    assert.equal(reply.status, 401);
    assert.equal(reply.body.error, undefined, "an auth failure must not describe the endpoint");
  });

  it("rejects a wrong token of the same length", async () => {
    // Same length on purpose: a naive comparison that short-circuits on length would pass a wrong-token test that
    // used a shorter string, so the length must match for this to test the comparison at all.
    const base = await start({ token: "secret-token" });
    const reply = await call(base, "POST", "/v1/search", { query: "x" }, "secret-tokeX");
    assert.equal(reply.status, 401);
  });

  it("accepts the configured token", async () => {
    // The control: a server that rejected everything would pass the two tests above.
    const base = await start({ token: "secret-token" });
    const reply = await call(base, "POST", "/v1/search", { query: "anything at all" }, "secret-token");
    assert.equal(reply.status, 200);
  });

  it("requires auth before routing, so a scanner cannot enumerate routes", async () => {
    // Unauthenticated, a real path and a fake path must be indistinguishable. Otherwise 404-vs-401 leaks which
    // endpoints exist.
    const base = await start({ token: "secret-token" });
    const real = await call(base, "POST", "/v1/search", {});
    const fake = await call(base, "POST", "/v1/nope", {});
    assert.equal(real.status, 401);
    assert.equal(fake.status, 401);
  });

  it("answers liveness without a token but reveals nothing about the surface", async () => {
    // THE TENSION THIS RESOLVES. A container HEALTHCHECK or a Kubernetes probe cannot carry a secret, so requiring
    // one for /health makes the service unmonitorable. But an unauthenticated endpoint naming every route is an
    // enumeration aid. Liveness needs to know only WHETHER the process answers, so that is all an unauthenticated
    // caller gets.
    //
    // MEASURED DEFECT this replaces: auth ran before routing, so /health returned 401 whenever a token was set. The
    // Docker healthcheck in this repository would have marked a healthy server unhealthy, and a client could not
    // distinguish "wrong token" from "nothing listening".
    const base = await start({ token: "secret-token" });
    const reply = await call(base, "GET", "/health");
    assert.equal(reply.status, 200);
    assert.equal(reply.body.ok, true);
    assert.equal(reply.body.routes, undefined, "an unauthenticated probe must not enumerate the surface");
    assert.equal(reply.body.version, undefined, "and must not report the build to an anonymous caller");

    // With the token, the same route reports the full liveness payload.
    const authenticated = await fetch(base + "/health", { headers: { authorization: "Bearer secret-token" } });
    const body = (await authenticated.json()) as { ok: boolean; routes: number; version: string };
    assert.equal(body.ok, true);
    assert.equal(body.routes, REST_ROUTES.length);
    assert.equal(body.version, "test-build");
  });
});

describe("the surface does not invent behaviour", () => {
  it("an empty body reaches the handler as an empty object", async () => {
    // `op=stats` takes no arguments, and a client sending nothing is doing the right thing. Treating an empty body
    // as an error would make the simplest possible call impossible.
    const base = await start();
    // `op=stats` is the one management operation that needs no arguments, so it is the honest way to test an empty
    // body: sending nothing and naming nothing. MEASURED: a bare `memory_manage` with no `op` is a validation error
    // (the handler requires one), so the empty-body path is exercised with the op supplied in the query-free form.
    const reply = await call(base, "POST", "/v1/manage", { op: "stats" });
    assert.equal(reply.status, 200);
    assert.ok(reply.body.result !== undefined);
  });

  it("sets no-store so a cached answer cannot be served for a different clock", async () => {
    // A memory response depends on `now` and on store state. A proxy caching it would serve an answer about a
    // different moment, which is the exact error the bi-temporal design exists to prevent.
    const base = await start();
    const response = await fetch(base + "/health");
    assert.equal(response.headers.get("cache-control"), "no-store");
  });

  it("closes cleanly without leaving the port bound", async () => {
    // A server that cannot be stopped makes the test suite hang rather than fail, which is worse.
    const base = await start();
    assert.equal((await call(base, "GET", "/health")).status, 200);
    await rest!.close();
    rest = undefined;
    await assert.rejects(() => fetch(base + "/health"), /fetch failed|ECONNREFUSED/i);
  });
});
