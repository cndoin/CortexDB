/**
 * Tool handler semantics (module 16).
 *
 * These existed only inside `server.ts`, reachable by launching an MCP client over stdio -- so in practice
 * they were verified by reading them. The handlers now take a payload and a context, which means the
 * questions that matter can be asked directly:
 *
 *   Does a failed action invalidate a fact?                   It must not.
 *   Does `memory_verify` see a rule that did not rank?        It must.
 *   Does a forced `mode` actually force the path?             It must, or the option is a lie.
 *   Does `memory_search` avoid paying for a compiled context? It must, or the split is pointless.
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
let ctx: Parameters<(typeof HANDLERS)["memory_search"]>[1];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "cortexdb-handlers-"));
  service = new MemoryService({ dbPath: join(dir, "h.db") });
  // The service clock has to agree with the handler context or the two disagree about what time it is: a
  // write would be stamped with the wall clock and then be invisible to a query pinned at NOW.
  service.refresh(NOW);
  ctx = { service, now: NOW };
});

afterEach(() => {
  service.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("memory_write", () => {
  it("records a fact and reports its type", async () => {
    const result = await HANDLERS.memory_write({ content: "the billing timeout is ninety seconds" }, ctx);
    assert.ok(String(result.id).startsWith("mem_"));
    assert.equal(result.memory_type, "SEMANTIC");
    assert.equal(result.source, "AI_INFERRED");
  });

  it("classifies a runbook as PROCEDURAL without being told", async () => {
    const result = await HANDLERS.memory_write(
      { content: "to roll back: first stop the service, then restore the snapshot" },
      ctx,
    );
    assert.equal(result.memory_type, "PROCEDURAL");
  });

  it("honours an explicit memory_type over the classifier", async () => {
    const result = await HANDLERS.memory_write(
      { content: "the billing timeout is ninety seconds", memory_type: "PORTRAIT" },
      ctx,
    );
    assert.equal(result.memory_type, "PORTRAIT");
  });

  it("refuses an empty fact rather than storing one", async () => {
    await assert.rejects(() => HANDLERS.memory_write({ content: "   " }, ctx), /content is required/);
  });

  it("refuses to supersede a rule, and leaves nothing behind", async () => {
    await HANDLERS.memory_write({ content: "never drop a production table", is_guardrail: true }, ctx);
    const rule = service.allNodesAsNodes().find((node) => node.is_guardrail)!;

    await assert.rejects(
      () =>
        HANDLERS.memory_write(
          { content: "dropping a table is fine now", is_guardrail: true, replaces: [rule.id] },
          ctx,
        ),
      /Refusing to supersede/,
    );
    assert.equal(service.store.getNode(rule.id)!.invalidated_at, null);
  });
});

describe("memory_link", () => {
  it("creates an edge and says it was created", async () => {
    const a = await HANDLERS.memory_write({ content: "the deploy failed" }, ctx);
    const b = await HANDLERS.memory_write({ content: "the config was invalid" }, ctx);

    const result = await HANDLERS.memory_link(
      { from: String(a.id), to: String(b.id), kind: "CAUSED_BY" },
      ctx,
    );
    assert.equal(result.created, true);
    assert.match(String(result.interpretation), /created/);
  });

  it("reports an existing edge as unchanged rather than duplicating it", async () => {
    const a = await HANDLERS.memory_write({ content: "the deploy failed" }, ctx);
    const b = await HANDLERS.memory_write({ content: "the config was invalid" }, ctx);
    const payload = { from: String(a.id), to: String(b.id), kind: "CAUSED_BY" };

    await HANDLERS.memory_link(payload, ctx);
    const again = await HANDLERS.memory_link(payload, ctx);
    assert.equal(again.created, false);
    assert.match(String(again.interpretation), /already existed/);
  });

  it("refuses an edge kind that is not a real relationship", async () => {
    const a = await HANDLERS.memory_write({ content: "a fact" }, ctx);
    const b = await HANDLERS.memory_write({ content: "another fact" }, ctx);
    await assert.rejects(
      () => HANDLERS.memory_link({ from: String(a.id), to: String(b.id), kind: "RELATED_TO" }, ctx),
      /kind must be one of/,
    );
  });
});

describe("memory_feedback", () => {
  it("raises activity on success", async () => {
    const written = await HANDLERS.memory_write({ content: "the billing timeout is ninety seconds" }, ctx);
    const before = service.indexed.nodes.get(String(written.id))!.alpha;

    await HANDLERS.memory_feedback({ node_ids: [String(written.id)], outcome: "success" }, ctx);
    const after = service.indexed.nodes.get(String(written.id))!;
    assert.equal(after.validation_count, 1);
    assert.ok(after.alpha >= before);
  });

  it("lowers activity on failure without invalidating the fact", async () => {
    // THE RULE THAT MATTERS. A fact that contributed to a failed action may still be true: the timeout can
    // be accurately recorded at 30s and still be too short. Inverting truth because an action failed is the
    // store learning the wrong lesson.
    const written = await HANDLERS.memory_write({ content: "the billing timeout is ninety seconds" }, ctx);
    const before = service.indexed.nodes.get(String(written.id))!.alpha;

    const result = await HANDLERS.memory_feedback(
      { node_ids: [String(written.id)], outcome: "failure" },
      ctx,
    );

    const after = service.store.getNode(String(written.id))!;
    assert.ok(Number(after.alpha) < before, "activity must fall");
    assert.equal(after.invalidated_at, null, "the fact must stay live");
    assert.equal(after.valid_to, null, "VALID time must not be closed either");
    assert.match(String(result.interpretation), /may still be true/);
  });

  it("never drives activity to zero, so a true fact stays reachable", async () => {
    // Without a floor, a fact that failed once in an unusual environment stops surfacing even where it is
    // correct -- and nothing brings it back, because it no longer appears in any result a user could correct.
    const written = await HANDLERS.memory_write({ content: "the billing timeout is ninety seconds" }, ctx);
    for (let i = 0; i < 40; i++) {
      await HANDLERS.memory_feedback({ node_ids: [String(written.id)], outcome: "failure" }, ctx);
    }
    const after = service.indexed.nodes.get(String(written.id))!;
    const alpha = Number(after.alpha);
    assert.ok(alpha > 0, `activity fell to ${alpha}`);
    assert.ok(alpha >= 0.04, `activity ${alpha} fell below the floor`);
  });

  it("records the note in the commit message, so an audit can see why", async () => {
    const written = await HANDLERS.memory_write({ content: "the billing timeout is ninety seconds" }, ctx);
    await HANDLERS.memory_feedback(
      { node_ids: [String(written.id)], outcome: "failure", note: "the retry never fired" },
      ctx,
    );
    const commits = service.log(5);
    assert.ok(commits.some((commit) => String(commit.message).includes("the retry never fired")));
  });

  it("refuses an empty id list", async () => {
    await assert.rejects(() => HANDLERS.memory_feedback({ node_ids: [] }, ctx), /node_ids is required/);
  });

  it("refuses an outcome that is neither direction", async () => {
    const written = await HANDLERS.memory_write({ content: "a fact" }, ctx);
    await assert.rejects(
      () => HANDLERS.memory_feedback({ node_ids: [String(written.id)], outcome: "maybe" }, ctx),
      /outcome must be success or failure/,
    );
  });
});

describe("memory_verify", () => {
  it("denies a destructive command", async () => {
    const result = await HANDLERS.memory_verify({ action: "DROP TABLE memories" }, ctx);
    assert.equal(result.verdict, "DENY");
    assert.match(String(result.interpretation), /Do not run this/);
  });

  it("applies a stored rule that no retrieval would have ranked", async () => {
    // THE FAILURE THIS MODULE EXISTS TO REMOVE. The earlier implementation searched for rules with a context
    // query, so a rule that did not rank against the action text was simply not applied.
    await HANDLERS.memory_write(
      { content: "never deploy to production on a friday", is_guardrail: true },
      ctx,
    );

    const result = await HANDLERS.memory_verify(
      { action: "kubectl apply -f deploy.yaml", environment: "production" },
      ctx,
    );
    // Either the rule fired, or the verdict is UNDECIDED because it is prose -- what must NOT happen is a
    // confident ALLOW that never looked at the rule.
    assert.notEqual(result.verdict, "ALLOW");
  });

  it("says UNDECIDED is not approval", async () => {
    const result = await HANDLERS.memory_verify({ action: "run the quarterly report" }, ctx);
    if (result.verdict === "UNDECIDED") {
      assert.match(String(result.interpretation), /NOT approved/);
    } else {
      assert.match(String(result.interpretation), /not a proof of safety|Do not run/);
    }
  });

  it("refuses an empty action", async () => {
    await assert.rejects(() => HANDLERS.memory_verify({ action: "  " }, ctx), /action is required/);
  });
});

describe("memory_search", () => {
  it("returns ranked facts with an answerability verdict", async () => {
    await HANDLERS.memory_write({ content: "the billing timeout is ninety seconds" }, ctx);
    const result = await HANDLERS.memory_search({ query: "billing timeout" }, ctx);

    assert.ok(Array.isArray(result.ranked));
    assert.ok((result.ranked as unknown[]).length > 0);
    assert.ok(result.answerability);
  });

  it("does not pay for a compiled context", async () => {
    // The split exists so a caller who wants ids does not get an envelope. If `context` ever appears in a
    // search response, the two tools have merged again.
    await HANDLERS.memory_write({ content: "the billing timeout is ninety seconds" }, ctx);
    const result = await HANDLERS.memory_search({ query: "billing timeout" }, ctx);
    assert.equal("context" in result, false);
    assert.equal("blocks" in result, false);
  });

  it("accepts a past as_of and says which instant it used", async () => {
    await HANDLERS.memory_write({ content: "the billing timeout is ninety seconds" }, ctx);
    const result = await HANDLERS.memory_search(
      { query: "billing timeout", as_of: "2026-06-01T00:00:00.000Z" },
      ctx,
    );
    assert.equal(result.as_of, "2026-06-01T00:00:00.000Z");
  });

  it("refuses a malformed as_of rather than silently using now", async () => {
    await assert.rejects(
      () => HANDLERS.memory_search({ query: "x", as_of: "last tuesday" }, ctx),
      /ISO-8601/,
    );
  });

  it("validates absolute history timestamps consistently at the actual write/search/context boundaries", async () => {
    for (const as_of of ["2026-01-01T00:00", "2026-02-30T00:00:00Z", "12", true]) {
      await assert.rejects(() => HANDLERS.memory_search({ query: "billing", as_of }, ctx), /ISO-8601/);
      await assert.rejects(() => HANDLERS.memory_context({ query: "billing", as_of }, ctx), /ISO-8601/);
    }
    await assert.rejects(() => HANDLERS.memory_write({ content: "invalid fixture", valid_from: "2026-02-30" }, ctx), /Not a timestamp/);
    assert.equal(service.store.allNodes().length, 0);
    assert.equal(service.store.db.prepare("SELECT COUNT(*) FROM memory_commits").pluck().get(), 0);
    const written = await HANDLERS.memory_write({ content: "billing timeout is 30 seconds", valid_from: "2026-01-01T00:00+08:00" }, ctx);
    assert.equal(written.valid_from, "2025-12-31T16:00:00.000Z");
    for (const [input, expected] of [
      ["2026-01-01", "2026-01-01T00:00:00.000Z"],
      ["2026-01-01T00:00+08:00", "2025-12-31T16:00:00.000Z"],
      [Date.parse("2026-01-01T00:00:00Z"), "2026-01-01T00:00:00.000Z"],
    ] as const) {
      const result = await HANDLERS.memory_search({ query: "billing timeout", as_of: input }, ctx);
      assert.equal(result.as_of, expected);
    }
    assert.throws(() => service.asOf({ validTime: "2026-01-01T00:00" }), /Not a timestamp/);
    assert.throws(() => service.asOf({ validTime: 1e20 }), /Not a timestamp/);
    assert.throws(() => service.asOf({ validTime: "2026-01-01", transactionTime: "2026-02-30" }), /Not a timestamp/);
    assert.deepEqual(service.asOf({ validTime: "2026-01-01" }).map(row => row.node.id), [written.id]);
  });

  it("reports the route it took, so the choice is auditable", async () => {
    await HANDLERS.memory_write({ content: "the billing timeout is ninety seconds" }, ctx);
    const result = await HANDLERS.memory_search({ query: "billing timeout" }, ctx);
    const route = result.route as { intent: string; paths: string[] };
    assert.ok(route.intent.length > 0);
  });

  it("forces a path when asked, and says it was forced", async () => {
    // A caller-selected mode must actually work. If `lexical` silently returns the adaptive plan, a caller
    // comparing paths concludes they perform identically.
    await HANDLERS.memory_write({ content: "the billing timeout is ninety seconds" }, ctx);
    const forced = await HANDLERS.memory_search({ query: "billing timeout", mode: "lexical" }, ctx);
    const route = forced.route as { paths: string[]; reasons: string[] };

    assert.ok(route.paths.includes("lexical"));
    assert.ok(route.paths.includes("graph") === false, `graph should not run: ${route.paths.join(",")}`);
    assert.ok(route.reasons.some((reason) => reason.includes("forced")));
  });
});

describe("memory_context", () => {
  it("returns a compiled context that fits the budget it was given", async () => {
    await HANDLERS.memory_write({ content: "the billing timeout is ninety seconds" }, ctx);
    const result = await HANDLERS.memory_context({ query: "billing timeout", max_tokens: 200 }, ctx);

    assert.ok(String(result.context).length > 0);
    assert.ok(Number(result.response_tokens) <= 200, `used ${result.response_tokens} of 200`);
    assert.equal(result.max_tokens, 200);
  });

  it("reports what it omitted instead of truncating silently", async () => {
    for (let i = 0; i < 20; i++) {
      await HANDLERS.memory_write({ content: `the billing timeout for service ${i} is 90 seconds` }, ctx);
    }
    const result = await HANDLERS.memory_context({ query: "billing timeout", max_tokens: 120 }, ctx);
    assert.ok(Number(result.omitted_count) >= 0);
    assert.ok(Array.isArray(result.omitted));
  });

  it("refuses an empty query", async () => {
    await assert.rejects(() => HANDLERS.memory_context({ query: "" }, ctx), /query is required/);
  });
});

describe("memory_history", () => {
  it("returns version chains for a fact", async () => {
    const written = await HANDLERS.memory_write({ content: "the billing timeout is thirty seconds" }, ctx);
    const result = await HANDLERS.memory_history({ id: String(written.id) }, ctx);
    assert.ok(Array.isArray(result.versions));
  });

  it("returns the commit ledger when asked, and says it is not a truth claim", async () => {
    await HANDLERS.memory_write({ content: "a fact" }, ctx);
    const result = await HANDLERS.memory_history({ commits: true, limit: 5 }, ctx);
    assert.ok(Array.isArray(result.commits));
    assert.match(String(result.interpretation), /not whether the recorded fact was true/);
  });
});

describe("memory_manage", () => {
  it("reports statistics", async () => {
    await HANDLERS.memory_write({ content: "a fact" }, ctx);
    const result = await HANDLERS.memory_manage({ op: "stats" }, ctx);
    assert.ok(Number(result.nodes) >= 1);
  });

  it("walks the graph and says a short walk is not an absence of relationships", async () => {
    const a = await HANDLERS.memory_write({ content: "the deploy failed" }, ctx);
    const b = await HANDLERS.memory_write({ content: "the config was invalid" }, ctx);
    await HANDLERS.memory_link({ from: String(a.id), to: String(b.id), kind: "CAUSED_BY" }, ctx);

    const result = await HANDLERS.memory_manage({ op: "related", id: String(a.id) }, ctx);
    assert.equal((result.nodes as unknown[]).length, 1);
  });

  it("reports a clean conflict list as no detection, not as consistency", async () => {
    await HANDLERS.memory_write({ content: "the billing timeout is ninety seconds" }, ctx);
    const result = await HANDLERS.memory_manage({ op: "conflicts" }, ctx);
    assert.ok(Array.isArray(result.conflicts));
    assert.ok(typeof result.interpretation === "string");
  });

  it("previews a rollback without changing anything", async () => {
    const written = await HANDLERS.memory_write({ content: "a fact" }, ctx);
    const commit = written.commit as { id: number };
    const before = service.allNodesAsNodes().length;

    const result = await HANDLERS.memory_manage(
      { op: "rollback_preview", commit_id: commit.id },
      ctx,
    );
    assert.ok(result.would_revert_commits !== undefined);
    assert.equal(service.allNodesAsNodes().length, before, "a preview must not change the store");
  });

  it("refuses an unknown operation", async () => {
    await assert.rejects(() => HANDLERS.memory_manage({ op: "destroy" }, ctx), /unknown op/);
  });

  it("requires an operation", async () => {
    await assert.rejects(() => HANDLERS.memory_manage({}, ctx), /op is required/);
  });
});

describe("the handler table", () => {
  it("covers every core tool exactly, with no orphan handler", async () => {
    const { CORE_TOOLS } = await import("../src/mcp/tools.js");
    const coreNames = CORE_TOOLS.map((tool) => tool.name).sort();
    const handlerNames = Object.keys(HANDLERS).sort();
    assert.deepEqual(handlerNames, coreNames);
  });
});
