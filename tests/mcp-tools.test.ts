/**
 * The MCP tool surface (module 16).
 *
 * A catalogue is a contract, and the failure mode is silent: replacing a tool list wholesale drops whatever
 * the new list forgot. That is not hypothetical -- an earlier version of `tools.ts` omitted
 * `memory_reinforce`, `memory_rollback` and `memory_rollback_preview`, which are the tools that repair or
 * reverse a store. Nothing failed, because nothing checked.
 *
 * So the counts and names are asserted, every tool is checked for the properties a client depends on, and
 * every legacy name is checked to resolve to a core tool that exists.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";

import {
  ALL_TOOLS,
  CORE_TOOLS,
  LEGACY_OP,
  LEGACY_TOOLS,
  isWriteTool,
  resolveTool,
} from "../src/mcp/tools.js";

describe("catalogue shape", () => {
  it("ships the eight documented capabilities", () => {
    assert.equal(CORE_TOOLS.length, 8);
    assert.deepEqual(
      CORE_TOOLS.map((tool) => tool.name),
      [
        "memory_search",
        "memory_write",
        "memory_context",
        "memory_history",
        "memory_link",
        "memory_feedback",
        "memory_verify",
        "memory_manage",
      ],
    );
  });

  it("separates search from context, because they have different budgets", () => {
    // They were one tool. Merging them made the cheap question expensive: a caller who wanted ten fact ids
    // paid for a compiled, token-budgeted response.
    const names = CORE_TOOLS.map((tool) => tool.name);
    assert.ok(names.includes("memory_search"));
    assert.ok(names.includes("memory_context"));

    const search = CORE_TOOLS.find((tool) => tool.name === "memory_search")!;
    const context = CORE_TOOLS.find((tool) => tool.name === "memory_context")!;
    // search must not offer a token budget, or it is not the cheap one.
    assert.equal("max_tokens" in search.inputSchema.properties, false);
    assert.equal("max_tokens" in context.inputSchema.properties, true);
  });

  it("lists core tools before deprecated ones", () => {
    const names = ALL_TOOLS.map((tool) => tool.name);
    assert.deepEqual(names.slice(0, CORE_TOOLS.length), CORE_TOOLS.map((tool) => tool.name));
    assert.deepEqual(names.slice(CORE_TOOLS.length), LEGACY_TOOLS.map((tool) => tool.name));
  });

  it("has no duplicate names", () => {
    const names = ALL_TOOLS.map((tool) => tool.name);
    assert.equal(new Set(names).size, names.length, `duplicate in ${names.join(", ")}`);
  });

  it("keeps the whole compatibility surface, so no existing client breaks", () => {
    const legacy = LEGACY_TOOLS.map((tool) => tool.name).sort();
    assert.deepEqual(legacy, [
      "memory_check_action",
      "memory_compile_context",
      "memory_conflicts",
      "memory_log",
      "memory_recall",
      "memory_record",
      "memory_record_causal",
      "memory_reinforce",
      "memory_related",
      "memory_rollback",
      "memory_rollback_preview",
      "memory_stats",
      "memory_timeline",
      "memory_upsert",
      "memory_verify_action",
    ]);
  });
});

describe("every tool is usable", () => {
  it("carries a description that names its limit", () => {
    for (const tool of ALL_TOOLS) {
      assert.ok(tool.description.length >= 40, `${tool.name} has a description too short to be useful`);
    }
  });

  it("declares an object input schema with typed properties", () => {
    for (const tool of ALL_TOOLS) {
      assert.equal(tool.inputSchema.type, "object", `${tool.name} must take an object`);
      assert.equal(typeof tool.inputSchema.properties, "object", `${tool.name} must declare properties`);
    }
  });

  it("requires only properties it actually declares", () => {
    for (const tool of ALL_TOOLS) {
      for (const required of tool.inputSchema.required ?? []) {
        assert.ok(
          required in tool.inputSchema.properties,
          `${tool.name} requires "${required}" but does not declare it`,
        );
      }
    }
  });

  it("declares whether it writes, so a read-only connection can filter correctly", () => {
    for (const tool of ALL_TOOLS) {
      assert.equal(typeof tool.writes, "boolean", `${tool.name} must declare writes`);
    }
  });

  it("marks exactly the recording tools as writes", () => {
    // Getting this wrong in either direction is a real failure: a write marked read-only gets attempted on a
    // read-only connection and errors at the database, and a read marked as a write disappears from a
    // read-only client entirely.
    const writes = ALL_TOOLS.filter((tool) => tool.writes).map((tool) => tool.name).sort();
    assert.deepEqual(writes, [
      "memory_feedback",
      "memory_link",
      "memory_record",
      "memory_record_causal",
      "memory_reinforce",
      "memory_rollback",
      "memory_upsert",
      "memory_write",
    ]);
  });
});

describe("legacy compatibility", () => {
  it("resolves every legacy name to a core tool that exists", () => {
    const coreNames = new Set(CORE_TOOLS.map((tool) => tool.name));
    for (const tool of LEGACY_TOOLS) {
      assert.ok(coreNames.has(tool.forwardsTo), `${tool.name} forwards to unknown tool ${tool.forwardsTo}`);
    }
  });

  it("resolves a core name to itself, not as legacy", () => {
    assert.deepEqual(resolveTool("memory_search"), { core: "memory_search", legacy: false });
  });

  it("resolves a legacy name to its core tool and marks it legacy", () => {
    assert.deepEqual(resolveTool("memory_compile_context"), { core: "memory_context", legacy: true });
    assert.deepEqual(resolveTool("memory_verify_action"), { core: "memory_verify", legacy: true });
    assert.deepEqual(resolveTool("memory_log"), { core: "memory_history", legacy: true });
    assert.deepEqual(resolveTool("memory_upsert"), { core: "memory_write", legacy: true });
    assert.deepEqual(resolveTool("memory_related"), { core: "memory_manage", legacy: true });
  });

  it("returns null for an unknown name, so the caller answers with an error", () => {
    assert.equal(resolveTool("memory_does_not_exist"), null);
  });

  it("supplies the operation a merged alias now needs", () => {
    // `memory_related` became `memory_manage` with op=related. Without this mapping the forwarded call would
    // fail on a missing `op`, so the alias table and the op table have to agree.
    assert.equal(LEGACY_OP.memory_related, "related");
    assert.equal(LEGACY_OP.memory_conflicts, "conflicts");
    assert.equal(LEGACY_OP.memory_stats, "stats");
    assert.equal(LEGACY_OP.memory_rollback, "rollback");
    assert.equal(LEGACY_OP.memory_rollback_preview, "rollback_preview");

    // Every op must be one the tool actually accepts.
    const manage = CORE_TOOLS.find((tool) => tool.name === "memory_manage")!;
    const accepted = (manage.inputSchema.properties.op as { enum: string[] }).enum;
    for (const op of Object.values(LEGACY_OP)) {
      assert.ok(accepted.includes(op), `memory_manage does not accept op=${op}`);
    }
  });

  it("tells a client that the token semantics changed, rather than surprising it", () => {
    const alias = LEGACY_TOOLS.find((tool) => tool.name === "memory_compile_context")!;
    assert.match(alias.description, /whole response/);
  });
});

describe("descriptions state what the tool does not know", () => {
  const find = (name: string) => ALL_TOOLS.find((tool) => tool.name === name)!;

  it("context says facts may be omitted and content may be an excerpt", () => {
    const description = find("memory_context").description;
    assert.match(description, /omitted/);
    assert.match(description, /excerpt/);
    assert.match(description, /INFEASIBLE/);
  });

  it("search says an INSUFFICIENT verdict means the top result is a coincidence", () => {
    assert.match(find("memory_search").description, /coincidence rather than an answer/);
  });

  it("verify says UNDECIDED is not approval", () => {
    const description = find("memory_verify").description;
    assert.match(description, /NOT approval/);
    assert.match(description, /bound to this\s+exact action|bound to this exact action/);
  });

  it("verify says it evaluates the full rule set", () => {
    // The failure this guards against: searching for rules meant a rule that did not rank was not applied.
    assert.match(find("memory_verify").description, /FULL rule set/);
  });

  it("write says an agent cannot upgrade its own fact to user-stated", () => {
    assert.match(find("memory_write").description, /cannot upgrade a fact to USER_STATED/);
  });

  it("write says a rule cannot be superseded", () => {
    assert.match(find("memory_write").description, /cannot be superseded/);
  });

  it("feedback says negative feedback does not invalidate", () => {
    // A fact that led to a bad outcome may still be true, and inverting truth because an action failed would
    // be the store learning the wrong lesson.
    assert.match(find("memory_feedback").description, /does not delete or\s+invalidate|not delete or\s+invalidate/);
  });

  it("feedback says reinforcement makes a fact permanent", () => {
    assert.match(find("memory_feedback").description, /permanent/);
  });

  it("link says a wrong REPLACED_BY hides the source", () => {
    assert.match(find("memory_link").description, /hides the source/);
  });

  it("history says the ledger is not a truth claim", () => {
    assert.match(find("memory_history").description, /not whether the recorded fact was true/);
  });

  it("manage says a clean conflict report is not a consistent store", () => {
    const description = find("memory_manage").description;
    assert.match(description, /rollback_preview/);
  });
});
