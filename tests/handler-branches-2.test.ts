/**
 * Branch behaviour of the tool handlers (module 16, module 20's coverage gate).
 *
 * WHY THESE THREE AREAS. Coverage showed `handlers.ts` at ~79% branches, and the uncovered ones are not decoration --
 * each is a place where the handler chooses between two behaviours the caller can observe:
 *
 *   1. `links` on a write: a valid array is converted and an absent field means no edges. A supplied malformed
 *      field is rejected before any write, matching the tool schema; silently discarding it would acknowledge
 *      a different fact/graph update than the caller requested.
 *   2. `page_tokens` on a paged omission: a real tokenizer when the host supplies one, an estimate otherwise. The
 *      number a caller uses to decide whether to fetch the next page must be right either way.
 *   3. `memory_history` filtering: no bounds returns everything; a `from`/`to` pair filters on VALID time. The
 *      half-open comparison decides whether a fact is in the answer, and an off-by-one there is invisible.
 */

import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import { MemoryService } from "../src/storage/service.js";
import { HANDLERS } from "../src/mcp/handlers.js";

const NOW = Date.parse("2026-06-01T12:00:00.000Z");

let dir: string;
let service: MemoryService;
let base: { service: MemoryService; now: number };

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "cortexdb-handler-branch-"));
  service = new MemoryService({ dbPath: join(dir, "h.db") });
  service.refresh(NOW);
  base = { service, now: NOW };
});

afterEach(() => {
  service.close();
  rmSync(dir, { recursive: true, force: true });
});

type Call = (input: Record<string, unknown>, context?: Record<string, unknown>) => Promise<Record<string, unknown>>;

const call = (name: keyof typeof HANDLERS, input: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
  (HANDLERS[name] as unknown as Call)(input, { ...base, ...extra });

describe("links on a write", () => {
  it("converts an array of links into edges", async () => {
    // The path a normal caller takes: a target and a kind per link.
    const target = service.upsert({ content: "the cache ttl is five minutes", topic: "cache", source: "USER_STATED" });
    const written = await call("memory_write", {
      content: "the cache was slow because the ttl was too long",
      topic: "cache",
      links: [{ to: target.node.id, kind: "CAUSED_BY" }],
    });

    assert.ok(written.id, "the write must succeed");
    const edges = service.store.allEdges() as { kind: string; to_id: string }[];
    assert.ok(
      edges.some((edge) => String(edge.to_id) === target.node.id),
      "the link must have become an edge",
    );
  });

  it("treats an absent links field as no links", async () => {
    // Not an error: most writes have no links, and requiring the field would make the common call fail.
    const written = await call("memory_write", { content: "a fact with no links", topic: "test" });
    assert.ok(written.id);
    assert.equal(service.store.allEdges().length, 0);
  });

  it("rejects a supplied non-array links field without changing the store", async () => {
    // Intentional input-contract change: absence remains valid; supplied invalid links must not silently disappear.
    const before = service.stats();
    await assert.rejects(() => call("memory_write", {
      content: "a fact with a malformed links field",
      topic: "test",
      links: "not-an-array",
    }), /links must be an array/);
    assert.deepEqual(service.stats(), before, "nodes, edges, and commit counts must be unchanged");
  });
});

describe("page_tokens uses the real tokenizer when one is supplied", () => {
  it("counts with the supplied counter", async () => {
    // The host can inject a real tokenizer; when it does, the page size must reflect it rather than an estimate. A
    // caller deciding whether to fetch the next page is relying on this number.
    for (let index = 0; index < 30; index++) {
      service.upsert({ content: `fact ${index} about the deploy pipeline and its approval gate`, topic: "deploy" });
    }
    service.upsert({
      content: "the deploy pipeline requires a manual approval from the release manager before production",
      topic: "deploy",
    });

    // A counter that returns a distinctive number ONLY for a page-sized payload. MEASURED: my first version returned 7
    // for any non-empty text, but the host's counter is also used for the context budget itself, so `page_tokens` came
    // out 0 for an empty page and the assertion compared 0 to 7. Keying on a newline (the page join separator) is what
    // makes the stub answer the call under test rather than all of them.
    let pageCalls = 0;
    const context = await call(
      "memory_context",
      { query: "deploy pipeline approval", budget: 120, top_k: 30 },
      {
        countTokens: (text: string) => {
          if (text.includes("\n")) {
            pageCalls++;
            return 7;
          }
          return Math.ceil(text.length / 3.6);
        },
      },
    );

    assert.ok(pageCalls > 0, "the supplied counter must have been called for the page");
    const page = context.omitted_page as { page_tokens?: number } | undefined;
    assert.ok(page !== undefined, "this budget and corpus must produce a page");
    assert.equal(page!.page_tokens, 7, "and the reported size must be the counter's, not an estimate");
  });

  it("falls back to an estimate when no counter is supplied", async () => {
    // The default path. An estimate is allowed to be inexact; what is not allowed is `NaN` or `0` for a non-empty page,
    // which would make the caller think the next page is free.
    for (let index = 0; index < 30; index++) {
      service.upsert({ content: `fact ${index} about the deploy pipeline and its approval gate`, topic: "deploy" });
    }
    service.upsert({
      content: "the deploy pipeline requires a manual approval from the release manager before production",
      topic: "deploy",
    });

    const context = await call("memory_context", { query: "deploy pipeline approval", budget: 120, top_k: 30 });
    const page = context.omitted_page as { page_tokens?: number; items?: unknown[] } | undefined;
    if (page !== undefined && Array.isArray(page.items) && page.items.length > 0) {
      assert.ok(typeof page.page_tokens === "number");
      assert.ok((page.page_tokens as number) > 0, "a non-empty page must not report zero tokens");
    }
  });
});

describe("history filters on valid time, not recorded time", () => {
  beforeEach(() => {
    service.upsert({
      content: "the primary region is Osaka",
      topic: "infra",
      source: "USER_STATED",
      valid_from: "2026-01-01T00:00:00.000Z",
    });
    service.upsert({
      content: "the cache ttl is five minutes",
      topic: "cache",
      source: "USER_STATED",
      valid_from: "2026-03-01T00:00:00.000Z",
    });
    service.refresh(NOW);
  });

  it("returns every chain when no bounds are given", async () => {
    // The default call. A handler that required bounds would make the simplest question ("what has history?") fail.
    const history = await call("memory_history", {});
    const chains = history.chains as Record<string, unknown[]> | undefined;
    assert.ok(chains !== undefined, "an unbounded history returns the chains");
    assert.ok(Object.keys(chains).length >= 2, "and both topics appear");
  });

  it("keeps an OPEN fact at any later window, because it is still true", async () => {
    // MEASURED, and my first expectation was wrong: I asserted a January fact was absent from an April window. It is
    // present, correctly -- the fact has no `valid_to`, the handler maps that to `Infinity`, and a fact that is still
    // true IS true inside a later window. The engine was right and the test was reasoning about the wrong case.
    const history = await call("memory_history", { from: "2026-04-01T00:00:00.000Z" });
    const chains = history.chains as Record<string, unknown[]>;
    const infra = chains["infra"] as unknown[] | undefined;
    assert.ok(infra !== undefined && infra.length > 0, "an open fact from January is still true in April");

    const cache = chains["cache"] as unknown[] | undefined;
    assert.ok(cache !== undefined && cache.length > 0, "and so is the March one");
  });

  it("excludes a CLOSED fact that ended before the window opens", async () => {
    // The branch `end <= from` actually fires here: this fact was closed in February, so an April window excludes it.
    // Without a closed interval the exclusion branch is unreachable, which is why the earlier version of this test
    // could not exercise it.
    const closed = service.upsert({
      content: "the old region was Tokyo until February",
      topic: "region",
      source: "USER_STATED",
      valid_from: "2026-01-01T00:00:00.000Z",
      valid_to: "2026-02-01T00:00:00.000Z",
    });
    assert.ok(closed.node.id);
    service.refresh(NOW);

    const history = await call("memory_history", { from: "2026-04-01T00:00:00.000Z" });
    const chains = history.chains as Record<string, unknown[]>;
    const region = chains["region"] as unknown[] | undefined;
    assert.ok(region === undefined || region.length === 0, "a fact that ended in February is not in an April window");
  });

  it("excludes a chain that starts at or after the window closes", async () => {
    // `start >= to` returns false: a fact that begins exactly when the window closes is not inside it.
    const history = await call("memory_history", { to: "2026-02-01T00:00:00.000Z" });
    const chains = history.chains as Record<string, unknown[]>;
    const infra = chains["infra"] as unknown[] | undefined;
    assert.ok(infra !== undefined && infra.length > 0, "the January fact is inside a window ending in February");
    const cache = chains["cache"] as unknown[] | undefined;
    assert.ok(cache === undefined || cache.length === 0, "the March fact is not");
  });

  it("applies both bounds together", async () => {
    // The combined branch neither single-bound test reaches. With a closed fact in February and an open fact from
    // March, a February..March window contains the closed one and excludes the March one by its start.
    service.upsert({
      content: "the region was Tokyo during February",
      topic: "both",
      source: "USER_STATED",
      valid_from: "2026-02-05T00:00:00.000Z",
      valid_to: "2026-02-20T00:00:00.000Z",
    });
    service.refresh(NOW);

    const inside = await call("memory_history", {
      from: "2026-02-01T00:00:00.000Z",
      to: "2026-03-01T00:00:00.000Z",
    });
    const insideChains = inside.chains as Record<string, unknown[]>;
    const both = insideChains["both"] as unknown[] | undefined;
    assert.ok(both !== undefined && both.length > 0, "a February fact is inside February..March");

    // And a window that ends before it starts is empty for that topic, which is what `start >= to` produces.
    const before = await call("memory_history", { to: "2026-01-15T00:00:00.000Z" });
    const beforeChains = before.chains as Record<string, unknown[]>;
    const bothEarlier = beforeChains["both"] as unknown[] | undefined;
    assert.ok(bothEarlier === undefined || bothEarlier.length === 0, "a February fact is not in a January window");
  });

  it("returns the direct chain for an id, without the double-nesting bug", async () => {
    // MEASURED historical defect, kept as a regression guard: spreading `service.history` under a `versions` key
    // produced `versions: { versions: [...] }`, so a caller reading `versions[0]` got undefined and concluded the fact
    // had no history.
    const node = service.allNodesAsNodes().find((candidate) => String(candidate.topic) === "infra")!;
    const history = await call("memory_history", { id: node.id });
    assert.equal(history.id, node.id);
    const versions = history.versions as unknown;
    assert.ok(Array.isArray(versions), "versions must be an array, not an object wrapping one");
    assert.ok((versions as unknown[]).length > 0, "and the fact must appear in its own history");
  });
});

describe("the commit ledger filters by recorded time", () => {
  it("returns every commit with no `since`", async () => {
    service.upsert({ content: "first fact", topic: "test" });
    service.upsert({ content: "second fact", topic: "test" });
    const result = await call("memory_history", { commits: true });
    const commits = result.commits as unknown[];
    assert.ok(Array.isArray(commits));
    assert.ok(commits.length >= 2);
  });

  it("filters with a `since` bound that excludes everything old", async () => {
    service.upsert({ content: "an old fact", topic: "test" });
    // A future bound excludes commits recorded before it. The handler compares `created_at`, and a commit with an
    // unparsable timestamp is dropped rather than treated as recent.
    const result = await call("memory_history", { commits: true, since: "2099-01-01T00:00:00.000Z" });
    const commits = result.commits as unknown[];
    assert.equal(commits.length, 0, "nothing was recorded in 2099");
    assert.equal(result.since, "2099-01-01T00:00:00.000Z");
  });
});
