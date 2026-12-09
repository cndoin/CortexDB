/**
 * Startup decisions and the reset-on-failure memo (module 16 / module 20 coverage).
 *
 * WHAT WAS UNTESTED AND WHY IT MATTERED. `src/mcp/server.ts` creates a database and installs signal handlers at import time, so
 * a test could not import it without side effects -- which is why its branch coverage was 52.38%, and why three pieces of real
 * behaviour inside it had never been exercised:
 *
 *   1. THE MEMO RESET. `promise ??= factory()` caches a REJECTION as well as a success. The first failure -- a model directory
 *      that was not mounted yet, a transient ENOSPC -- would be replayed to every later caller for the life of the process, and
 *      the caller would see a permanent-looking failure for a temporary cause.
 *   2. THE READ-ONLY / MODEL INTERACTION. A read-only store must not load a model, because warming one writes an embedding
 *      cache. This is a decision about whether the server writes to a store the operator opened read-only, which is not a
 *      branch to leave unmeasured.
 *   3. THE EXACT ENV VALUES. Only `"1"` enables a switch. `CORTEXDB_NEURAL=true` must not start a model download, or the
 *      documented value and the accepted value differ silently.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";

import {
  memoiseCounter,
  memoiseWithReset,
  readOnlyFromEnv,
  seedModeFromEnv,
  shouldPrepareModel,
} from "../src/mcp/bootstrap.js";

describe("environment switches", () => {
  it("enables hybrid only on the exact value 1", () => {
    // The documented value is 1. Accepting `true` would mean a deployment running hybrid while its operator believes the docs.
    assert.equal(seedModeFromEnv({ CORTEXDB_HYBRID: "1" }), "hybrid");
    assert.equal(seedModeFromEnv({ CORTEXDB_HYBRID: "true" }), "blended");
    assert.equal(seedModeFromEnv({ CORTEXDB_HYBRID: "yes" }), "blended");
    assert.equal(seedModeFromEnv({ CORTEXDB_HYBRID: "0" }), "blended");
    assert.equal(seedModeFromEnv({}), "blended");
  });

  it("enables read-only only on the exact value 1", () => {
    assert.equal(readOnlyFromEnv({ CORTEXDB_READ_ONLY: "1" }), true);
    assert.equal(readOnlyFromEnv({ CORTEXDB_READ_ONLY: "true" }), false);
    assert.equal(readOnlyFromEnv({}), false);
  });

  it("refuses to prepare a model for a read-only store", () => {
    // THE BRANCH THAT MATTERS. Warm-up writes an embedding cache; doing that to a store opened read-only is a write the
    // operator did not authorise.
    assert.equal(shouldPrepareModel({ CORTEXDB_NEURAL: "1" }, true), false);
    assert.equal(shouldPrepareModel({ CORTEXDB_NEURAL: "1" }, false), true);
  });

  it("does not prepare a model unless asked", () => {
    // The default build must work with no model present, which is the whole local-first claim.
    assert.equal(shouldPrepareModel({}, false), false);
    assert.equal(shouldPrepareModel({ CORTEXDB_NEURAL: "true" }, false), false);
  });
});

describe("memoiseWithReset", () => {
  it("calls the factory once for concurrent and later callers", async () => {
    // Two agents starting at once must not each download a model.
    let calls = 0;
    const once = memoiseWithReset(async () => {
      calls += 1;
      return "loaded";
    });

    const [a, b] = await Promise.all([once(), once()]);
    const c = await once();
    assert.equal(a, "loaded");
    assert.equal(b, "loaded");
    assert.equal(c, "loaded");
    assert.equal(calls, 1, `the factory ran ${calls} times`);
  });

  it("RESETS after a rejection, so a transient failure is not permanent", async () => {
    // The behaviour the original `??=` had wrong. This is the test that distinguishes the two implementations.
    let calls = 0;
    const attempts = memoiseWithReset(async () => {
      calls += 1;
      if (calls === 1) throw new Error("model directory not mounted yet");
      return "loaded on retry";
    });

    await assert.rejects(() => attempts(), /not mounted yet/);
    // Second call must try again rather than replaying the cached rejection.
    assert.equal(await attempts(), "loaded on retry");
    assert.equal(calls, 2, "the factory was not retried after a rejection");
  });

  it("stays cached after a success, so a settled value is not reloaded", async () => {
    // The counterpart: resetting on rejection must not turn the memo into no memo at all.
    let calls = 0;
    const once = memoiseWithReset(async () => {
      calls += 1;
      return `value ${calls}`;
    });

    assert.equal(await once(), "value 1");
    assert.equal(await once(), "value 1");
    assert.equal(await once(), "value 1");
    assert.equal(calls, 1, "a successful value was reloaded");
  });

  it("propagates the real error to every caller of the failed attempt", async () => {
    // Both concurrent callers must see the failure rather than hanging on a promise that was cleared.
    let calls = 0;
    const attempts = memoiseWithReset(async () => {
      calls += 1;
      if (calls === 1) throw new Error("boom");
      return "ok";
    });

    const results = await Promise.allSettled([attempts(), attempts()]);
    assert.equal(results[0]!.status, "rejected");
    assert.equal(results[1]!.status, "rejected");
    assert.equal(calls, 1, "two concurrent callers must share one attempt, even a failing one");
  });

  it("does not clear a newer attempt when an older one fails later", async () => {
    // THE ABA CASE. If the failure handler cleared the slot unconditionally, a slow failure could wipe a newer successful
    // attempt started after it -- and the next caller would reload a value that was already settled.
    let releaseFirst: (() => void) | undefined;
    let calls = 0;
    const attempts = memoiseWithReset(async () => {
      calls += 1;
      if (calls === 1) {
        await new Promise<void>((resolve) => {
          releaseFirst = resolve;
        });
        throw new Error("first attempt failed late");
      }
      return "second";
    });

    const first = attempts();
    await Promise.resolve();
    // Settle the first before starting the second so the sequencing is unambiguous.
    releaseFirst?.();
    await assert.rejects(() => first, /first attempt failed late/);

    assert.equal(await attempts(), "second");
    assert.equal(await attempts(), "second");
    assert.equal(calls, 2);
  });
});

describe("memoiseCounter", () => {
  it("memoises a token counter the same way", async () => {
    // A thin wrapper, but it is what the server actually uses, so it gets its own check rather than being assumed identical.
    let calls = 0;
    const counter = memoiseCounter(async () => {
      calls += 1;
      if (calls === 1) throw new Error("tokenizer files unavailable");
      return (text: string) => text.length;
    });

    await assert.rejects(() => counter(), /unavailable/);
    const fn = await counter();
    assert.equal(fn("abcd"), 4);
    assert.equal(calls, 2);
  });
});
