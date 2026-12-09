/**
 * The clock is part of the query (module 02, and a measurement trap).
 *
 * WHY THIS FILE EXISTS. While measuring scale I took the clock BEFORE writing the facts, and every query came back
 * with zero results in a few milliseconds. That looked like a fast engine and was actually an engine answering a
 * question about a moment when nothing existed yet. The mistake is easy to make and the wrong number is FLATTERING,
 * which is the worst combination -- so the behaviour is pinned here.
 *
 * TWO SEPARATE PROPERTIES:
 *
 *   1. A fact is not answerable before its `valid_from`. That is correct bi-temporal semantics, not a bug, and the
 *      same rule that makes "what did we believe last week" meaningful.
 *   2. A query at a clock before the data was written returns NOTHING and does so QUICKLY. A benchmark that does not
 *      check for results can therefore report an impressive latency for having done no work.
 */

import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import { MemoryService } from "../src/storage/service.js";
import { activityWeight } from "../src/engine/tc-synppr.js";
import { DEFAULT_CONFIG } from "../src/engine/types.js";

let dir: string;
let service: MemoryService;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "cortexdb-clock-"));
  service = new MemoryService({ dbPath: join(dir, "c.db") });
});

afterEach(() => {
  service.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("a fact is not answerable before it is true", () => {
  it("gives zero activity one millisecond before valid_from, and full activity at it", () => {
    // The exact boundary. Half-open intervals mean `valid_from` is INSIDE the interval, so "exactly at" must be
    // answerable and "one millisecond before" must not. An off-by-one here would make a future-dated fact visible.
    service.bulkLoad([
      { id: "mem_fact", content: "the billing timeout is configured in the settings file", topic: "billing" },
    ] as never);
    const node = service.store.getNode("mem_fact") as never;
    const validFrom = Date.parse((node as { valid_from: string }).valid_from);

    const before = activityWeight(node, { ...DEFAULT_CONFIG, now: validFrom - 1 });
    const at = activityWeight(node, { ...DEFAULT_CONFIG, now: validFrom });

    assert.equal(before, 0, "a fact must not be active before its valid_from");
    assert.ok(at > 0, "a fact must be active at its valid_from");
  });

  it("returns nothing, and returns it quickly, for a clock before the writes", () => {
    // THE TRAP, ASSERTED. The result count is the assertion that matters: a benchmark measuring only milliseconds
    // here would report a fast engine that answered nothing.
    service.bulkLoad(
      Array.from({ length: 500 }, (_, index) => ({
        id: `mem_${index}`,
        content: `the billing timeout for service ${index} is configured`,
        topic: "billing",
      })) as never,
    );

    const beforeWrites = Date.now() - 60_000;
    const result = service.query("billing timeout", { topK: 10, now: beforeWrites });

    assert.equal(result.ranked.length, 0, "nothing existed at that clock, so nothing may be returned");
    assert.equal(result.converged, true, "and the solver converges, which is why the number looks fast");
  });

  it("returns results once the clock is after the writes", () => {
    // The control. Without this, the test above would pass on an engine that never returns anything.
    service.bulkLoad([
      { id: "mem_fact", content: "the billing timeout is configured in the settings file", topic: "billing" },
    ] as never);

    const afterWrites = Date.now() + 1_000;
    const result = service.query("billing timeout", { topK: 10, now: afterWrites });
    assert.ok(result.ranked.length > 0, "a fact that exists at the query clock must be findable");
  });

  it("a future-dated fact stays invisible until its time arrives", () => {
    // Module 02 asks for future-effective facts. They must be storable AND not yet answerable, which is a stronger
    // claim than "storable".
    const now = Date.now();
    const future = new Date(now + 30 * 86_400_000).toISOString();
    // `upsert` takes `valid_from` directly, which is the supported way to record a future-effective fact. My first
    // version wrote it with `bulkLoad` and then tried to patch `valid_from` through the store, which set the window
    // in a way the retrieval path did not read -- the test failed and the mistake was mine, not the engine's.
    service.upsert({
      id: "mem_future",
      content: "the billing timeout becomes thirty seconds next month",
      topic: "billing",
      valid_from: future,
    });
    service.refresh(now);

    const today = service.query("billing timeout", { topK: 10, now });
    const inAMonth = service.query("billing timeout", { topK: 10, now: now + 31 * 86_400_000 });

    assert.equal(today.ranked.some((entry) => entry.node.id === "mem_future"), false);
    assert.ok(
      inAMonth.ranked.some((entry) => entry.node.id === "mem_future"),
      "once the future arrives the fact must be answerable",
    );
  });
});

describe("the clock is an argument, not ambient state", () => {
  it("two queries against the same store at different clocks can disagree", () => {
    // What makes the trap possible AND what makes the feature valuable: the store does not have one notion of "now".
    // A caller that passes a stale clock gets a coherent answer about a different moment.
    service.bulkLoad([
      { id: "mem_v1", content: "the primary region is Tokyo", topic: "infra" },
    ] as never);
    const node = service.store.getNode("mem_v1") as { valid_from: string };
    const validFrom = Date.parse(node.valid_from);

    const before = service.query("primary region Tokyo", { topK: 5, now: validFrom - 1000 });
    const after = service.query("primary region Tokyo", { topK: 5, now: validFrom + 1000 });

    assert.equal(before.ranked.length, 0);
    assert.ok(after.ranked.length > 0);
  });
});
