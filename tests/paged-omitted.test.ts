/**
 * Paged retrieval of what a compile could not fit (module 13).
 *
 * THE GAP THESE TESTS CLOSE. `memory_context` reported an `omitted` list and suggested "retrieve again with a larger
 * max_tokens". That is advice, not a capability: a caller that has already spent its context window cannot act on
 * it, and a caller with a hard 200-token ceiling can never reach fact eleven. The whole result set is now walkable
 * page by page under any budget.
 *
 * TWO PROPERTIES THAT MUST HOLD, and both are about termination rather than content:
 *   - `next_offset` is null exactly at the end, so a caller does not make one extra request every time.
 *   - Walking the pages yields EVERY omitted id exactly once, so nothing is unreachable and nothing repeats.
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
let ctx: { service: MemoryService; now: number };

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "cortexdb-page-"));
  service = new MemoryService({ dbPath: join(dir, "p.db") });
  service.refresh(NOW);
  ctx = { service, now: NOW };
});

afterEach(() => {
  service.close();
  rmSync(dir, { recursive: true, force: true });
});

/** Enough overlapping facts that a small budget must omit some. */
function seed(n = 24): void {
  for (let index = 0; index < n; index++) {
    service.upsert({
      id: `mem_stage_${String(index).padStart(2, "0")}`,
      content: `deploy pipeline stage ${index} requires a manual approval before the production rollout can proceed`,
      topic: "deploy pipeline",
    });
  }
}

interface Page {
  offset: number;
  limit: number;
  total: number;
  returned: number;
  items: { id: string; content: string; score: number; reason: string }[];
  page_tokens: number;
  next_offset: number | null;
}

interface ContextResult {
  response_tokens: number;
  omitted_count: number;
  omitted: { id: string; reason: string }[];
  omitted_page: Page;
}

async function compile(extra: Record<string, unknown> = {}): Promise<ContextResult> {
  return (await HANDLERS.memory_context(
    { query: "deploy pipeline stage approval", max_tokens: 200, ...extra },
    ctx,
  )) as unknown as ContextResult;
}

describe("a page carries readable content", () => {
  it("returns the fact text, not only its id", async () => {
    // THE POINT OF THE WHOLE FEATURE. The main payload's `omitted` list carries ids so it does not defeat the budget
    // it was computed under. If the page carried ids too, the caller would still be unable to read fact eleven.
    seed();
    const result = await compile({ omitted_limit: 3 });
    assert.ok(result.omitted_page.items.length > 0, "there must be something omitted for this to test");
    for (const item of result.omitted_page.items) {
      assert.ok(item.content.length > 0, `item ${item.id} must carry its content`);
      assert.match(item.content, /deploy pipeline stage/);
    }
  });

  it("reports the page's own token cost", async () => {
    // A caller needs to know whether the next page fits before asking for it. Without a per-page count the only way
    // to find out is to receive it and overflow.
    seed();
    const result = await compile({ omitted_limit: 5 });
    assert.ok(result.omitted_page.page_tokens > 0);
    assert.equal(Number.isFinite(result.omitted_page.page_tokens), true);
  });

  it("keeps the main response under budget while the page is not", async () => {
    // The division of labour: the budgeted response stays small, and the page is where content is allowed. If the
    // page were counted against the budget, asking for it would defeat the purpose.
    seed();
    const result = await compile({ omitted_limit: 5 });
    assert.ok(
      result.response_tokens <= 200,
      `the budgeted response must stay under 200 tokens, was ${result.response_tokens}`,
    );
  });
});

describe("walking the pages reaches everything exactly once", () => {
  it("collects every omitted id with no repeats and no gaps", async () => {
    // The completeness property. A paging scheme with an off-by-one either repeats an item or skips one, and a skip
    // means a fact the caller can never reach.
    seed();
    const first = await compile({ omitted_limit: 3 });
    const expected = first.omitted_count;
    assert.ok(expected > 3, `need more than one page to test paging; got ${expected} omitted`);

    const collected: string[] = [];
    let offset: number | null = 0;
    let guard = 0;
    while (offset !== null && guard < 20) {
      const page: Page = (await compile({ omitted_limit: 3, omitted_offset: offset })).omitted_page;
      for (const item of page.items) collected.push(item.id);
      offset = page.next_offset;
      guard++;
    }

    assert.equal(collected.length, expected, "every omitted fact must be reachable");
    assert.equal(new Set(collected).size, expected, "no fact may appear on two pages");
    assert.deepEqual(
      [...collected].sort(),
      first.omitted.map((entry) => entry.id).sort(),
      "the pages must cover exactly the ids the main payload listed",
    );
  });

  it("ends with next_offset null rather than a full page implying more", async () => {
    // Termination. A caller reading a full page and inferring "there may be more" makes one wasted request every
    // time; a caller reading a short page and inferring "done" stops early when the total is an exact multiple.
    seed();
    const first = await compile({ omitted_limit: 100 });
    assert.equal(first.omitted_page.next_offset, null, "one page holding everything must terminate");
    assert.equal(first.omitted_page.returned, first.omitted_count);
  });

  it("terminates when the total is an exact multiple of the limit", async () => {
    // The specific case an off-by-one breaks: 4 omitted facts read 2 at a time must end after the second page, not
    // offer an empty third one.
    seed();
    const probe = await compile({ omitted_limit: 100 });
    const total = probe.omitted_count;
    assert.ok(total >= 2);

    const limit = Math.max(1, Math.floor(total / 2));
    const first = (await compile({ omitted_limit: limit })).omitted_page;
    if (first.next_offset === null) return; // total was 1; nothing to page

    const second = (await compile({ omitted_limit: limit, omitted_offset: first.next_offset })).omitted_page;
    assert.equal(
      second.next_offset,
      null,
      `a page that ends the set must say so; total=${total} limit=${limit}`,
    );
  });

  it("returns an empty page past the end rather than throwing", async () => {
    // A caller that overshoots has made an arithmetic mistake, not a protocol error. Throwing would make a client
    // abandon the whole retrieval.
    seed();
    const page = (await compile({ omitted_offset: 9999 })).omitted_page;
    assert.equal(page.returned, 0);
    assert.deepEqual(page.items, []);
    assert.equal(page.next_offset, null);
    assert.equal(page.offset, page.total, "the offset is clamped to the end, not echoed as 9999");
  });

  it("defaults to a page that is not empty when facts were omitted", async () => {
    // A caller that does not pass paging arguments must still get something usable. A default limit of 0 would make
    // the field exist and return nothing, which reads as "there was nothing omitted".
    seed();
    const result = await compile();
    if (result.omitted_count > 0) {
      assert.ok(result.omitted_page.returned > 0, "the default page must not be empty");
      assert.equal(result.omitted_page.limit > 0, true);
    }
  });
});

describe("nothing omitted means nothing to page", () => {
  it("reports an empty page when the budget held everything", async () => {
    // The degenerate case. A large budget on a small store omits nothing, and the page must say so rather than
    // returning a phantom entry.
    service.upsert({ id: "mem_only", content: "the deploy pipeline needs one approval", topic: "deploy pipeline" });
    const result = (await HANDLERS.memory_context(
      { query: "deploy pipeline approval", max_tokens: 4000 },
      ctx,
    )) as unknown as ContextResult;

    assert.equal(result.omitted_count, 0);
    assert.equal(result.omitted_page.total, 0);
    assert.equal(result.omitted_page.returned, 0);
    assert.equal(result.omitted_page.next_offset, null);
  });
});
