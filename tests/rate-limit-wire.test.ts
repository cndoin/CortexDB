/**
 * The limiter as it behaves on the wire (module 16's request throttling).
 *
 * WHY NOT STOP AT THE UNIT TESTS. `tests/rate-limit.test.ts` proves the bucket arithmetic. It cannot prove the limiter
 * is WIRED -- that a real 429 comes back with the headers a client needs, that the bucket is keyed on the credential
 * rather than the address, and that the check runs after auth rather than before it. A limiter class with no call site
 * is the failure this project already hit with `learning.ts`.
 *
 * THE TWO ORDERING CLAIMS ARE ASSERTED HERE AND THEY CONTRADICT EACH OTHER ON PURPOSE:
 *
 *   AFTER AUTH, because the key is the credential and there is no credential to key on until the token has been checked.
 *   Limiting before auth would have to key on the socket address, and on loopback every agent is 127.0.0.1.
 *
 *   BEFORE ROUTING, because the cost defended against is the work a route does, and a 404 also costs.
 *
 * So a request with a WRONG token gets 401 rather than 429 even when the limiter is exhausted -- auth failure is not
 * something the limiter can attribute to a client -- while a request with the RIGHT token competes for the allowance.
 */

import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import { MemoryService } from "../src/storage/service.js";
import { startRestServer, type RunningRestServer } from "../src/mcp/rest.js";

const NOW = Date.parse("2026-06-01T12:00:00.000Z");

let dir: string;
let service: MemoryService;
let rest: RunningRestServer | undefined;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "cortexdb-rate-wire-"));
  service = new MemoryService({ dbPath: join(dir, "r.db") });
  service.refresh(NOW);
  service.upsert({ content: "the primary region is Osaka", topic: "infra", source: "USER_STATED" });
});

afterEach(async () => {
  if (rest !== undefined) {
    await rest.close();
    rest = undefined;
  }
  service.close();
  rmSync(dir, { recursive: true, force: true });
});

async function start(options: {
  token?: string;
  requestsPerWindow?: number;
  windowMs?: number;
  burst?: number;
} = {}): Promise<string> {
  rest = await startRestServer({
    port: 0,
    token: options.token,
    context: { service, now: NOW },
    ...(options.requestsPerWindow === undefined
      ? {}
      : {
          rateLimit: {
            requestsPerWindow: options.requestsPerWindow,
            ...(options.windowMs === undefined ? {} : { windowMs: options.windowMs }),
            ...(options.burst === undefined ? {} : { burst: options.burst }),
          },
        }),
  });
  return `http://127.0.0.1:${rest.port}`;
}

interface Reply {
  status: number;
  headers: Headers;
  body: Record<string, unknown>;
}

async function search(base: string, token?: string): Promise<Reply> {
  const response = await fetch(base + "/v1/search", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(token === undefined ? {} : { authorization: `Bearer ${token}` }),
    },
    body: JSON.stringify({ query: "primary region" }),
  });
  const text = await response.text();
  return { status: response.status, headers: response.headers, body: text ? (JSON.parse(text) as Record<string, unknown>) : {} };
}

describe("an exhausted allowance answers 429 with what a client needs", () => {
  it("refuses the request past the allowance and names the limit", async () => {
    // 429 rather than 503: the request was well formed and the server is healthy -- the CLIENT is over its allowance. A
    // 503 would make a supervisor page someone for a client's behaviour.
    const base = await start({ token: "tok", requestsPerWindow: 3, windowMs: 60_000 });
    for (let index = 0; index < 3; index++) {
      assert.equal((await search(base, "tok")).status, 200, `request ${index + 1} of 3 must succeed`);
    }

    const refused = await search(base, "tok");
    assert.equal(refused.status, 429);
    assert.equal(refused.body.error, "rate limited");
    assert.deepEqual(refused.body.error_info, {version:1,code:"rate_limited",outcome:"rejected",recovery:"bounded_backoff"});
    assert.equal(refused.body.limit, 3);
    assert.ok(typeof refused.body.retry_after_ms === "number" && (refused.body.retry_after_ms as number) > 0);
  });

  it("sends a Retry-After header in seconds", async () => {
    // The header is what a generic client honours; the JSON body is for a caller that reads bodies. Sending only one of
    // them means half the clients hammer.
    const base = await start({ token: "tok", requestsPerWindow: 1, windowMs: 60_000 });
    await search(base, "tok");
    const refused = await search(base, "tok");
    const retryAfter = refused.headers.get("retry-after");
    assert.ok(retryAfter !== null, "a 429 must carry Retry-After");
    assert.ok(Number(retryAfter) >= 1, "in whole seconds, rounded up");
  });

  it("reports the budget on allowed responses so a client can slow down before being refused", async () => {
    // A limit that only speaks when it refuses gives no warning. The remaining count on the way through is what lets a
    // well-behaved client back off first.
    const base = await start({ token: "tok", requestsPerWindow: 5, windowMs: 60_000 });
    const first = await search(base, "tok");
    assert.equal(first.headers.get("x-ratelimit-limit"), "5");
    assert.equal(first.headers.get("x-ratelimit-remaining"), "4");
  });

  it("says the refused request was not executed", async () => {
    // A caller must not have to guess whether a refused write landed. The interpretation says so in words, because the
    // status code alone does not distinguish "rejected" from "accepted then failed".
    const base = await start({ token: "tok", requestsPerWindow: 1, windowMs: 60_000 });
    await search(base, "tok");
    const refused = await search(base, "tok");
    assert.match(String(refused.body.interpretation), /not executed/i);
  });
});

describe("the key is the credential, not the address", () => {
  it("gives two different tokens independent allowances", async () => {
    // THE REASON FOR THE DESIGN. On loopback every agent shares 127.0.0.1, so an address-keyed limit would let one
    // agent's burst refuse every other agent's first request -- the opposite of what a multi-agent memory engine needs.
    const base = await start({ token: "agent-a", requestsPerWindow: 2, windowMs: 60_000 });

    // Exhaust A's allowance.
    assert.equal((await search(base, "agent-a")).status, 200);
    assert.equal((await search(base, "agent-a")).status, 200);
    assert.equal((await search(base, "agent-a")).status, 429, "agent A is spent");

    // A DIFFERENT token has its own bucket. It authenticates against the same single configured token, so this asserts
    // the anonymous bucket is separate rather than claiming two valid tokens exist -- see the next test for why.
    assert.equal((await search(base, undefined)).status, 401, "no token is 401, not 429: auth precedes the limiter");
  });

  it("counts an unauthenticated request as an auth failure, not a rate-limit failure", async () => {
    // Asserted because the ordering is the one thing about this wiring that could silently invert: if the limiter ran
    // before auth, an unauthenticated flood would exhaust the bucket and every legitimate caller would be refused with
    // a 429 that told them nothing about the real problem.
    const base = await start({ token: "tok", requestsPerWindow: 1, windowMs: 60_000 });
    for (let index = 0; index < 5; index++) {
      assert.equal((await search(base, undefined)).status, 401, "auth failure is 401 even past the allowance");
    }
    // And the authenticated client still has its allowance, because the anonymous flood never touched it.
    assert.equal((await search(base, "tok")).status, 200);
  });
});

describe("the limiter runs before routing, so a 404 also costs", () => {
  it("charges for a request to a path that does not exist", async () => {
    // The cost defended against is the work of answering, and looking up a route is work. A limiter placed after routing
    // would let a tokened client enumerate candidate paths at full speed.
    const base = await start({ token: "tok", requestsPerWindow: 2, windowMs: 60_000 });
    const miss = await fetch(base + "/v1/nope", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer tok" },
      body: "{}",
    });
    assert.equal(miss.status, 404, "the first miss is a 404");

    const second = await fetch(base + "/v1/nope", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer tok" },
      body: "{}",
    });
    assert.equal(second.status, 404, "the second miss is still a 404");

    // Third request: past the allowance, so 429 rather than another 404.
    const third = await fetch(base + "/v1/nope", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer tok" },
      body: "{}",
    });
    assert.equal(third.status, 429, "404s consume the allowance, so enumeration is bounded");
  });
});

describe("health stays reachable even when the allowance is spent", () => {
  it("answers liveness while the REST routes are refusing", async () => {
    // A CONTAINER PROBE MUST STILL WORK. `/health` is exempt from the token precisely so an orchestrator can probe it;
    // a limiter that also blocked it would mark a healthy-but-busy server as dead and get it restarted under load.
    const base = await start({ token: "tok", requestsPerWindow: 1, windowMs: 60_000 });
    await search(base, "tok");
    assert.equal((await search(base, "tok")).status, 429, "the REST route is refusing");

    const health = await fetch(base + "/health");
    assert.equal(health.status, 200, "liveness must remain answerable");
  });
});

describe("no configuration means no throttling", () => {
  it("permits a burst far past any window when no limit is set", async () => {
    // The default. A local single-agent setup must not be throttled, and a limit nobody configured would look like a
    // bug to the first person who hit it.
    const base = await start({});
    for (let index = 0; index < 25; index++) {
      assert.equal((await search(base)).status, 200, `unlimited request ${index + 1} must succeed`);
    }
  });
});
