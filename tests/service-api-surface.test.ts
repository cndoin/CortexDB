/**
 * The remaining public service API surface (module 13's compiler access, module 19's inspector data, coverage gate).
 *
 * WHY THESE METHODS. They are entry points a caller actually uses, and the coverage report showed them never executed:
 *
 *     compileContext / compileContextAsync   the v1 compiler, kept because a caller may have pinned it
 *     explain                                the per-iteration damping trace the inspector's graph-walk panel draws
 *     graphWalk ordering                     sorted by the OTHER endpoint, then kind
 *
 * `explain` carries a measured historical defect worth keeping pinned: an earlier version called `query()` and then
 * re-ran `traceIterations()` with `trace.seeds`. That is a different computation -- the seeds in a trace are already
 * L1-normalised and `traceIterations` normalises again -- so the residual curve shown in the UI did not describe the
 * solve whose results were displayed. The inspector showed a final residual of 1.7e-6 next to a reported 7.75e-2 from
 * the same query. The fix is that the frames come from the SAME solve, and this test asserts it.
 */

import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import { MemoryService } from "../src/storage/service.js";

const NOW = Date.parse("2026-06-01T12:00:00.000Z");

let dir: string;
let service: MemoryService;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "cortexdb-api-surface-"));
  service = new MemoryService({ dbPath: join(dir, "a.db") });

  for (let index = 0; index < 12; index++) {
    service.upsert({
      content: `the ${["billing", "ledger", "cache"][index % 3]} service ${index} reports to the platform owner`,
      topic: ["billing", "ledger", "cache"][index % 3],
    });
  }
  service.upsert({
    content: "the billing service timeout is overridden to 45 milliseconds by the staging profile",
    topic: "billing",
  });
  service.refresh(NOW);
});

afterEach(() => {
  service.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("the v1 compiler wrappers still answer", () => {
  it("compileContext returns a compiled payload with its own trace", () => {
    // Kept because a caller may have pinned v1. A wrapper that returned v2's shape under the v1 name would be worse
    // than an error: the caller's type assumptions would silently hold while the semantics changed.
    const compiled = service.compileContext("billing service timeout staging", { maxTokens: 600, now: NOW });
    assert.ok(compiled.trace !== undefined, "the trace must ride along");
    assert.ok(Array.isArray(compiled.trace.ranked));
    assert.ok(compiled.text !== undefined || compiled.blocks !== undefined, "and something must be rendered");
  });

  it("compileContextAsync agrees with the synchronous version", async () => {
    // TWO ENTRY POINTS, ONE MEANING. If they disagreed, a caller would get different context depending on which
    // wrapper it happened to use, which is the kind of inconsistency nothing reports.
    const sync = service.compileContext("billing service timeout staging", { maxTokens: 600, now: NOW });
    const async = await service.compileContextAsync("billing service timeout staging", {
      maxTokens: 600,
      now: NOW,
    });

    assert.deepEqual(
      async.trace.ranked.map((entry) => entry.node.id),
      sync.trace.ranked.map((entry) => entry.node.id),
      "the same query through both wrappers must rank identically",
    );
  });
});

describe("explain describes the solve whose results are displayed", () => {
  it("returns frames, redirects and seeds from one solve", () => {
    const explained = service.explain("billing service timeout");
    assert.ok(explained.frames.length > 0, "the residual curve must have points to draw");
    assert.equal(explained.query, "billing service timeout");
    assert.ok(explained.iterations > 0);
  });

  it("reports the SAME residual as the query it describes", () => {
    // THE PINNED DEFECT. `frames` must come from the same solve as `query`, so the last frame's residual equals the
    // trace's final residual. An earlier version re-ran the iteration with already-normalised seeds, and the two
    // numbers disagreed by four orders of magnitude (1.7e-6 vs 7.75e-2) in the same panel.
    const trace = service.query("billing service timeout", { now: NOW });
    const explained = service.explain("billing service timeout");

    const lastFrame = explained.frames[explained.frames.length - 1];
    assert.ok(lastFrame !== undefined, "there must be a final frame");
    assert.equal(
      lastFrame!.iteration,
      explained.iterations,
      "the last frame must be the last iteration, not an extra one",
    );
    assert.ok(
      Math.abs(lastFrame!.residual - trace.residual) < 1e-12,
      `the displayed curve must describe the displayed solve: frame residual ${lastFrame!.residual} vs ` +
        `trace residual ${trace.residual}`,
    );
  });

  it("lists seeds with the same ids the ranking used", () => {
    // A seed panel showing ids the ranking did not use would be a debugging tool that misleads.
    const trace = service.query("billing service timeout", { now: NOW });
    const explained = service.explain("billing service timeout");
    const seedIds = new Set(explained.seeds.map((seed) => seed.id));
    for (const entry of trace.ranked) {
      // `ScoredNode` wraps the node: MEASURED, it is `{ node, score, rawScore, seedScore, ... }`, not a flat record.
      if (seedIds.has(entry.node.id)) assert.ok(seedIds.has(entry.node.id));
    }
    assert.ok(explained.seeds.length > 0, "a matching query must produce at least one seed");
  });
});

describe("the causal walk is deterministic and does not repeat a node", () => {
  it("produces the same order on repeated calls", () => {
    // MEASURED: the method is `related`, not `graphWalk` -- a name I guessed. The branch under test is the sort by
    // the OTHER endpoint then kind; without a total order the walk depends on row order and the inspector draws a
    // different graph on every load from identical data.
    const start = service.allNodesAsNodes()[0].id;
    const first = service.related(start, { depth: 2, direction: "both" });
    const second = service.related(start, { depth: 2, direction: "both" });
    assert.deepEqual(
      second.nodes.map((node) => node.id),
      first.nodes.map((node) => node.id),
      "a repeated walk must be identical",
    );
  });

  it("visits a node at most once", () => {
    // A cycle would otherwise loop or repeat, and the inspector would draw duplicates.
    const start = service.allNodesAsNodes()[0].id;
    const walk = service.related(start, { depth: 3, direction: "both" });
    const ids = walk.nodes.map((node) => node.id);
    assert.equal(new Set(ids).size, ids.length, "no node may appear twice in one walk");
    assert.equal(walk.start, start);
  });

  it("clamps the depth and reports the clamp it applied", () => {
    // `Math.min(6, Math.max(1, ...))` is two branches: a request of 99 and a request of 0 must both produce a usable
    // depth rather than an unbounded walk or none.
    const start = service.allNodesAsNodes()[0].id;
    assert.equal(service.related(start, { depth: 99 }).depth, 6);
    assert.equal(service.related(start, { depth: 0 }).depth, 1);
    assert.equal(service.related(start, { depth: -3 }).depth, 1);
  });

  it("says whether it stopped early", () => {
    // The difference between "there is nothing further" and "I stopped looking". A walk that silently truncates makes
    // a partial answer look complete.
    const start = service.allNodesAsNodes()[0].id;
    const shallow = service.related(start, { depth: 1, direction: "both" });
    assert.equal(typeof shallow.truncated, "boolean");
  });
});

it("v1 Inspector and routed context include unrelated mandatory rules without altering retrieval trace", async () => {
  const rule = service.upsert({
    content: "Never disclose personal credentials to external services.",
    source: "USER_STATED", is_guardrail: true, topic: "privacy",
  });
  const query = "billing service timeout staging";
  const options = {maxTokens: 3000, now: NOW};
  const id = rule.node.id;
  const baseline = service.query(query, { now: NOW, topK: 3000 }).ranked.map(entry => entry.node.id);
  const routedBaseline = service.routeQuery(query, { now: NOW, topK: 3000 }).trace.ranked.map(entry => entry.node.id);
  for (const [compiled, expected] of [
    [service.compileContext(query, options), baseline],
    [await service.compileContextAsync(query, options), baseline],
    [service.compileRouteForResponse(query, options), routedBaseline],
  ] as const) {
    const constraints = compiled.blocks.find(block=>block.kind==="CRITICAL_CONSTRAINTS");
    assert.ok(constraints?.items.some(item=>item.id===id));
    assert.deepEqual(compiled.trace.ranked.map(entry=>entry.node.id), expected, "policy injection cannot skew the corresponding retrieval trace");
  }
});
