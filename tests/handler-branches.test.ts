/**
 * Handler branches that the happy-path suite never reaches (module 16).
 *
 * WHY A SEPARATE FILE. `mcp-handlers.test.ts` proves each of the eight capabilities does its job. What it does
 * not prove is that the REFUSALS work: a bad `kinds` array, a non-integer `commit_id`, a `since` that is not a
 * date, an `op` nobody implements. Those branches are where a caller learns what they did wrong, and a branch
 * nobody executes is a branch nobody has read since it was written.
 *
 * Every test here asserts a MESSAGE as well as a throw, because an error that says "invalid input" tells a
 * caller nothing about which field.
 */

import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import { HANDLERS } from "../src/mcp/handlers.js";
import { MemoryService } from "../src/storage/service.js";

const NOW = Date.parse("2026-06-01T12:00:00.000Z");

let dir: string;
let service: MemoryService;
let ctx: { service: MemoryService; now: number };

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "cortexdb-branch-"));
  service = new MemoryService({ dbPath: join(dir, "b.db") });
  service.refresh(NOW);
  ctx = { service, now: NOW };
});

afterEach(() => {
  service.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("edge-kind validation", () => {
  it("refuses a kind outside the closed set", async () => {
    // The transition matrix has a φ weight per kind. An unknown kind would either be silently dropped from the
    // matrix or weighted zero, and in both cases the caller's link would look stored and never propagate.
    //
    // MEASURED: `memory_search` has no `kinds` field at all -- it is a filter on `memory_manage op=related`. My
    // first version asserted it here and the call succeeded, because an unknown field is ignored rather than
    // rejected. Testing the field where it actually lives is the only version that means anything.
    const a = (await HANDLERS.memory_write({ content: "the deploy script runs migrations" }, ctx)) as { id: string };
    const b = (await HANDLERS.memory_write({ content: "migrations need a backup" }, ctx)) as { id: string };
    await HANDLERS.memory_link({ from: a.id, to: b.id, kind: "CAUSED_BY" }, ctx);

    await assert.rejects(
      () => HANDLERS.memory_link({ from: a.id, to: b.id, kind: "MADE_UP" }, ctx),
      /kind must be one of/,
    );
    await assert.rejects(
      () => HANDLERS.memory_manage({ op: "related", id: a.id, kinds: ["NOT_A_KIND"] }, ctx),
      /must be drawn from/,
    );
  });

  it("accepts every documented kind", async () => {
    // The control: a validator that rejects everything would pass the test above.
    const a = (await HANDLERS.memory_write({ content: "fact one" }, ctx)) as { id: string };
    const b = (await HANDLERS.memory_write({ content: "fact two" }, ctx)) as { id: string };

    for (const kind of ["CAUSED_BY", "SUPPORTS", "CONSTRAINED_BY", "REPLACED_BY"]) {
      const result = (await HANDLERS.memory_link({ from: a.id, to: b.id, kind }, ctx)) as { created: boolean };
      assert.equal(typeof result.created, "boolean", `${kind} should be accepted`);
    }
  });

  it("ignores a non-array kinds field rather than throwing", async () => {
    // A caller who sends a string instead of an array gets the unfiltered result, not an exception: the field is
    // a filter, and no filter is the safe reading of a malformed one.
    const a = (await HANDLERS.memory_write({ content: "the deploy script" }, ctx)) as { id: string };
    const b = (await HANDLERS.memory_write({ content: "the backup step" }, ctx)) as { id: string };
    await HANDLERS.memory_link({ from: a.id, to: b.id, kind: "CAUSED_BY" }, ctx);

    const result = (await HANDLERS.memory_manage({
      op: "related",
      id: a.id,
      kinds: "CAUSED_BY",
    }, ctx)) as { nodes: unknown[] };
    assert.ok(Array.isArray(result.nodes));
  });
});

describe("manage: commit operations", () => {
  it("refuses a non-integer commit_id for rollback", async () => {
    await assert.rejects(
      () => HANDLERS.memory_manage({ op: "rollback", commit_id: "not-a-number" }, ctx),
      /commit_id must be an integer/,
    );
  });

  it("refuses a non-integer commit_id for rollback_preview", async () => {
    // Preview is the operation a cautious caller reaches for, so its validation matters more than rollback's.
    await assert.rejects(
      () => HANDLERS.memory_manage({ op: "rollback_preview", commit_id: 1.5 }, ctx),
      /commit_id must be an integer/,
    );
  });

  it("previews without changing anything", async () => {
    const written = (await HANDLERS.memory_write({ content: "a fact to roll back" }, ctx)) as {
      commit: { id: number };
    };
    const before = service.allNodesAsNodes().length;

    const preview = (await HANDLERS.memory_manage(
      { op: "rollback_preview", commit_id: written.commit.id },
      ctx,
    )) as { would_revert_commits: number; note: string };

    assert.equal(service.allNodesAsNodes().length, before, "preview must not change the store");
    assert.match(preview.note, /Nothing was changed/);
    assert.equal(typeof preview.would_revert_commits, "number");
  });

  it("reports counts rather than a commit list", async () => {
    // MEASURED: `op=stats` returns aggregate counts, not commits. My first version asserted a `commits` array
    // and failed -- the field is on `memory_manage op=related`'s sibling operations, not here. Asserting the
    // real shape is the only version that would catch a count going wrong.
    await HANDLERS.memory_write({ content: "a fact" }, ctx);
    const stats = (await HANDLERS.memory_manage({ op: "stats" }, ctx)) as {
      nodes: number;
      live: number;
      invalidated: number;
      edges: number;
      commits: number;
    };

    assert.equal(typeof stats.nodes, "number");
    assert.equal(typeof stats.commits, "number");
    assert.ok(stats.nodes >= 1);
    // live + invalidated must account for every node, or the header lies about how much is current.
    assert.equal(stats.live + stats.invalidated, stats.nodes);
  });

  it("refuses an unknown op instead of doing nothing", async () => {
    // A silent no-op here would make a typo look like a successful maintenance call.
    await assert.rejects(
      () => HANDLERS.memory_manage({ op: "drop_everything" }, ctx),
      /unknown op/,
    );
  });

  it("refuses erase without confirm", async () => {
    const written = (await HANDLERS.memory_write({ content: "a fact" }, ctx)) as { id: string };
    await assert.rejects(
      () => HANDLERS.memory_manage({ op: "erase", ids: [written.id] }, ctx),
      /confirm: true/,
    );
    assert.ok(service.store.getNode(written.id), "the refused erase must not have removed anything");
  });

  it("refuses erase with no ids", async () => {
    await assert.rejects(
      () => HANDLERS.memory_manage({ op: "erase", confirm: true }, ctx),
      /ids is required/,
    );
  });

  it("accepts a single id instead of an array for erase", async () => {
    // A caller erasing one fact should not have to wrap it, and the handler says so.
    const written = (await HANDLERS.memory_write({ content: "a single fact to erase" }, ctx)) as { id: string };
    const report = (await HANDLERS.memory_manage(
      { op: "erase", id: written.id, confirm: true },
      ctx,
    )) as { erased: { id: string }[] };
    assert.equal(report.erased[0].id, written.id);
  });
});

describe("related: the walk itself", () => {
  it("returns the neighbourhood with the seed excluded or included per the walk", async () => {
    const a = (await HANDLERS.memory_write({ content: "the deploy script runs the migration" }, ctx)) as { id: string };
    const b = (await HANDLERS.memory_write({ content: "the migration requires a backup" }, ctx)) as { id: string };
    await HANDLERS.memory_link({ from: a.id, to: b.id, kind: "CAUSED_BY" }, ctx);

    const related = (await HANDLERS.memory_manage({ op: "related", id: a.id }, ctx)) as {
      start: string;
      depth: number;
      truncated: boolean;
      nodes: { id: string }[];
      edges: unknown[];
      interpretation: string;
    };

    assert.equal(related.start, a.id);
    assert.ok(related.nodes.some((node) => node.id === b.id));
    assert.equal(typeof related.truncated, "boolean");
    assert.ok(related.interpretation.length > 0);
  });

  it("says an empty walk is not evidence of no relationship", async () => {
    // The honesty clause. A static walk cannot resolve an indirect call, so an empty result must not read as
    // "these facts are unrelated".
    const lonely = (await HANDLERS.memory_write({ content: "an isolated fact with no edges" }, ctx)) as {
      id: string;
    };
    const related = (await HANDLERS.memory_manage({ op: "related", id: lonely.id }, ctx)) as {
      nodes: unknown[];
      interpretation: string;
    };

    assert.equal(related.nodes.length, 0);
    assert.match(related.interpretation, /not evidence that no relationship exists/);
  });

  it("refuses an id that is not in the store", async () => {
    await assert.rejects(
      () => HANDLERS.memory_manage({ op: "related", id: "mem_missing" }, ctx),
      /no such fact/,
    );
  });

  it("refuses a direction outside out, in and both", async () => {
    const a = (await HANDLERS.memory_write({ content: "a fact" }, ctx)) as { id: string };
    await assert.rejects(
      () => HANDLERS.memory_manage({ op: "related", id: a.id, direction: "sideways" }, ctx),
      /direction must be out, in or both/,
    );
  });
});
describe("search: optional-field coercion", () => {
  it("accepts an instant as a string and as a number", async () => {
    // Two callers will do this two different ways, and a handler that only accepted one would look broken to the
    // other. The string form is what an MCP client sends.
    await HANDLERS.memory_write({ content: "a fact about the billing timeout" }, ctx);
    const asString = (await HANDLERS.memory_search(
      { query: "billing", as_of: "2026-06-01T12:00:00.000Z" },
      ctx,
    )) as { ranked: unknown[] };
    const asNumber = (await HANDLERS.memory_search({ query: "billing", as_of: NOW }, ctx)) as {
      ranked: unknown[];
    };
    assert.ok(Array.isArray(asString.ranked));
    assert.ok(Array.isArray(asNumber.ranked));
  });

  it("refuses an unparsable instant rather than falling back to now", async () => {
    // A caller who asked about a specific instant and received today's answer has no way to notice.
    await assert.rejects(
      () => HANDLERS.memory_search({ query: "billing", as_of: "not-a-date" }, ctx),
      /instant|ISO/i,
    );
  });
});
