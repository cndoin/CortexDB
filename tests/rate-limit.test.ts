/**
 * Rate limiting (module 16's request throttling, module 14's resource-exhaustion defence).
 *
 * EVERY TEST HERE DRIVES TIME EXPLICITLY. A limiter tested with `Date.now()` can only be tested by sleeping, and a
 * sleeping test is one that gets deleted the first time it is flaky in CI. The clock is a parameter for exactly that
 * reason.
 *
 * THE THREE BEHAVIOURS THAT DECIDE WHETHER THIS IS A LIMIT OR A LOCKOUT:
 *
 *   A REFUSED REQUEST DOES NOT CONSUME. Charging a client for a rejection means a client that retries at the advertised
 *   interval is starved forever -- the limit becomes a permanent block.
 *
 *   THE KEY IS THE CREDENTIAL, not the address. On loopback every agent shares 127.0.0.1, so a per-IP limit would let
 *   one runaway agent starve all the others. This is the opposite of what a public API does, and it is right here.
 *
 *   IDLE BUCKETS ARE PRUNED. Without that the bucket map is a leak keyed on client identity, and an attacker holding
 *   many tokens could grow it without bound -- making the limiter the exhaustion vector it was added to prevent.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { RateLimiter, rateLimitFromEnv } from "../src/mcp/rate-limit.js";

describe("an unconfigured limiter permits everything", () => {
  it("is disabled when no rate is set", () => {
    // THE DEFAULT. A local single-agent setup should not be throttled, and a limit nobody configured is a surprise that
    // would look like a bug.
    const limiter = new RateLimiter({});
    assert.equal(limiter.enabled, false);
    for (let index = 0; index < 1_000; index++) {
      assert.equal(limiter.take("any-key", index).allowed, true);
    }
  });

  it("is disabled when the rate is zero", () => {
    // Zero is a meaningful value meaning "off", so it must not be distinguished from absent by accident.
    assert.equal(new RateLimiter({ requestsPerWindow: 0 }).enabled, false);
  });

  it("reports an unbounded remaining budget when disabled", () => {
    const decision = new RateLimiter({}).take("k", 0);
    assert.equal(decision.allowed, true);
    assert.equal(decision.remaining, Number.POSITIVE_INFINITY);
    assert.equal(decision.retryAfterMs, 0);
  });
});

describe("the allowance is spent and then refused", () => {
  it("allows exactly the configured number, then refuses", () => {
    // The core contract. N requests through, the N+1th refused -- not N-1, not N+2.
    const limiter = new RateLimiter({ requestsPerWindow: 5, windowMs: 1_000 });
    for (let index = 0; index < 5; index++) {
      assert.equal(limiter.take("client", 0).allowed, true, `request ${index + 1} of 5 must be allowed`);
    }
    const refused = limiter.take("client", 0);
    assert.equal(refused.allowed, false);
    assert.equal(refused.remaining, 0);
    assert.equal(refused.limit, 5);
  });

  it("says how long to wait, in milliseconds", () => {
    // A refusal without a retry hint is a client guessing. 1000 ms / 5 tokens = 200 ms per token.
    const limiter = new RateLimiter({ requestsPerWindow: 5, windowMs: 1_000 });
    for (let index = 0; index < 5; index++) limiter.take("client", 0);
    const refused = limiter.take("client", 0);
    assert.equal(refused.retryAfterMs, 200);
  });

  it("does not consume on a refusal", () => {
    // THE ANTI-LOCKOUT PROPERTY. If a refusal also charged the bucket, a client retrying at the advertised interval
    // would never recover: each attempt would push the debt deeper. Asserted by retrying repeatedly and then checking
    // the bucket recovers on schedule.
    const limiter = new RateLimiter({ requestsPerWindow: 2, windowMs: 1_000 });
    limiter.take("client", 0);
    limiter.take("client", 0);

    // Ten refusals in the same instant.
    for (let index = 0; index < 10; index++) assert.equal(limiter.take("client", 0).allowed, false);

    // After one token's worth of time, exactly one request fits -- the debt did not grow.
    assert.equal(limiter.take("client", 500).allowed, true, "one token must be available after half the window");
  });
});

describe("the bucket refills continuously, not on a boundary", () => {
  it("restores one token per interval", () => {
    // 10 per 1000 ms means one token every 100 ms. This is the property a fixed window lacks: with a window, a client
    // could spend 10 at t=999 and 10 more at t=1000, doubling the configured rate.
    const limiter = new RateLimiter({ requestsPerWindow: 10, windowMs: 1_000 });
    for (let index = 0; index < 10; index++) limiter.take("client", 0);

    assert.equal(limiter.take("client", 50).allowed, false, "50 ms is not yet one token");
    assert.equal(limiter.take("client", 100).allowed, true, "100 ms is exactly one token");
    assert.equal(limiter.take("client", 100).allowed, false, "and only one");
  });

  it("does not bank more than one burst while idle", () => {
    // A bucket that kept accumulating during a long idle period would let a client spend many windows at once, which is
    // the peak the limit is supposed to bound.
    const limiter = new RateLimiter({ requestsPerWindow: 3, windowMs: 1_000 });
    // Idle for an hour.
    for (let index = 0; index < 3; index++) assert.equal(limiter.take("client", 3_600_000).allowed, true);
    assert.equal(limiter.take("client", 3_600_000).allowed, false, "the ceiling is the burst, not the idle time");
  });

  it("allows a configured burst above the per-window rate", () => {
    // A burst ceiling is how an operator says "40 a minute, but allow 20 at once for a batch".
    const limiter = new RateLimiter({ requestsPerWindow: 10, windowMs: 1_000, burst: 20 });
    for (let index = 0; index < 20; index++) {
      assert.equal(limiter.take("client", 0).allowed, true, `burst request ${index + 1} of 20 must be allowed`);
    }
    assert.equal(limiter.take("client", 0).allowed, false);
  });
});

describe("buckets are per key, so one client cannot starve another", () => {
  it("does not share an allowance between two keys", () => {
    // THE REASON THE KEY IS THE CREDENTIAL. On loopback every agent is 127.0.0.1; if the key were the address, one
    // agent's burst would refuse every other agent's first request.
    const limiter = new RateLimiter({ requestsPerWindow: 2, windowMs: 1_000 });
    limiter.take("agent-a", 0);
    limiter.take("agent-a", 0);
    assert.equal(limiter.take("agent-a", 0).allowed, false, "agent A is spent");

    assert.equal(limiter.take("agent-b", 0).allowed, true, "and agent B is unaffected");
  });

  it("keeps a separate remaining count per key", () => {
    const limiter = new RateLimiter({ requestsPerWindow: 5, windowMs: 1_000 });
    limiter.take("a", 0);
    limiter.take("a", 0);
    const b = limiter.take("b", 0);
    assert.equal(b.remaining, 4, "B's budget is its own");
  });
});

describe("idle buckets are pruned so the map cannot grow without bound", () => {
  it("drops a bucket that has refilled completely", () => {
    // WITHOUT THIS THE LIMITER IS A LEAK. One map entry per token ever presented, kept forever -- and an attacker
    // holding many tokens could grow it without bound, which would make the limiter itself the exhaustion vector it
    // exists to prevent.
    const limiter = new RateLimiter({ requestsPerWindow: 2, windowMs: 1_000 });
    limiter.take("client", 0);
    assert.equal(limiter.size, 1);

    // A full window later the bucket would have refilled to capacity, so it carries no information.
    const dropped = limiter.prune(1_000);
    assert.equal(dropped, 1);
    assert.equal(limiter.size, 0);
  });

  it("keeps a bucket that is still partially spent", () => {
    // The control: a prune that dropped everything would pass the test above and disable the limit for every client.
    //
    // MEASURED, and my first version of this test was wrong: I called `take` once at t=0 and then pruned, expecting a
    // partially spent bucket. But the bucket STARTS at capacity, so one request leaves it at 9 of 10 -- and at t=100
    // only one token's worth of time has passed, so it is still short of capacity and must survive. The arithmetic I
    // actually needed to exercise is a bucket several tokens short of capacity. Spending five of ten makes the point
    // unambiguous: it refills in 500 ms, so a prune at 100 ms must keep it and a prune at 600 ms must drop it.
    const limiter = new RateLimiter({ requestsPerWindow: 10, windowMs: 1_000 });
    for (let index = 0; index < 5; index++) limiter.take("client", 0);
    assert.equal(limiter.size, 1);

    assert.equal(limiter.prune(100), 0, "100 ms does not refill five tokens");
    assert.equal(limiter.size, 1, "a partially spent bucket must survive pruning");

    assert.equal(limiter.prune(600), 1, "600 ms does refill five tokens, so the bucket now carries no information");
    assert.equal(limiter.size, 0);
  });

  it("a pruned bucket starts full again, so pruning cannot be used to reset the limit", () => {
    // Pruning is a memory optimisation, not an escape hatch: after a bucket is dropped for being full, the next request
    // finds a full bucket anyway, so the allowance is unchanged. Without this, a client that could trigger a prune
    // would reset its own budget.
    const limiter = new RateLimiter({ requestsPerWindow: 10, windowMs: 1_000 });
    for (let index = 0; index < 10; index++) limiter.take("client", 0);
    assert.equal(limiter.take("client", 0).allowed, false);

    limiter.prune(1_000); // the bucket is full now, so it is dropped
    assert.equal(limiter.size, 0);

    // The next request gets a fresh full bucket -- 10 requests, which is exactly the allowance a full window provides.
    for (let index = 0; index < 10; index++) {
      assert.equal(limiter.take("client", 1_000).allowed, true, `post-prune request ${index + 1} of 10`);
    }
    assert.equal(limiter.take("client", 1_000).allowed, false, "and the limit applies again immediately");
  });

  it("does nothing when disabled", () => {
    assert.equal(new RateLimiter({}).prune(0), 0);
  });
});

describe("the environment configuration refuses a value that would silently disable the limit", () => {
  it("returns empty settings when unset", () => {
    assert.deepEqual(rateLimitFromEnv({}), {});
  });

  it("refuses an empty value rather than reading it as zero", () => {
    // SAME TRAP AS CORTEXDB_HTTP_PORT, and here it is worse: `Number("")` is 0, and 0 here means DISABLED. A typo would
    // therefore remove the protection while looking like a successful configuration.
    assert.throws(() => rateLimitFromEnv({ CORTEXDB_HTTP_RATE_LIMIT: "" }), /must be a non-negative integer/);
  });

  it("refuses a non-numeric value", () => {
    assert.throws(() => rateLimitFromEnv({ CORTEXDB_HTTP_RATE_LIMIT: "fast" }), /CORTEXDB_HTTP_RATE_LIMIT/);
  });

  it("refuses a negative value", () => {
    assert.throws(() => rateLimitFromEnv({ CORTEXDB_HTTP_RATE_LIMIT: "-5" }), /must be a non-negative integer/);
  });

  it("accepts zero as an explicit 'disabled'", () => {
    // Zero has to remain expressible, because an operator may want to turn the limit off in a config file without
    // deleting the line.
    assert.deepEqual(rateLimitFromEnv({ CORTEXDB_HTTP_RATE_LIMIT: "0" }), { requestsPerWindow: 0 });
  });

  it("reads a window override", () => {
    assert.deepEqual(rateLimitFromEnv({ CORTEXDB_HTTP_RATE_LIMIT: "60", CORTEXDB_HTTP_RATE_WINDOW_MS: "30000" }), {
      requestsPerWindow: 60,
      windowMs: 30_000,
    });
  });

  it("refuses a non-positive window", () => {
    // A zero-length window would make one token refill per zero milliseconds -- an infinite allowance, which is the
    // limit silently not existing.
    assert.throws(
      () => rateLimitFromEnv({ CORTEXDB_HTTP_RATE_LIMIT: "60", CORTEXDB_HTTP_RATE_WINDOW_MS: "0" }),
      /CORTEXDB_HTTP_RATE_WINDOW_MS must be a positive integer/,
    );
  });
});
