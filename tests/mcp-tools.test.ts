/**
 * The MCP tool surface (module 16).
 *
 * A catalogue is a contract, and the failure mode is silent: replacing a tool list wholesale drops whatever
 * the new list forgot. That is not hypothetical -- the first version of `tools.ts` omitted
 * `memory_reinforce`, `memory_rollback` and `memory_rollback_preview`, which are the three tools that repair
 * or reverse a store. Nothing failed, because nothing checked.
 *
 * So the counts are asserted here, every tool is checked for the properties a client depends on, and every
 * legacy name is checked to resolve to a tool that exists.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";

import {
  ALL_TOOLS,
  CORE_TOOLS,
  LEGACY_TOOLS,
  MAINTENANCE_TOOLS,
  isWriteTool,
  resolveTool,
} from "../src/mcp/tools.js";

describe("catalogue shape", () => {
  it("ships eight core tools, which is the documented surface", () => {
    assert.equal(CORE_TOOLS.length, 8);
    assert.deepEqual(
      CORE_TOOLS.map((tool) => tool.name),
      [
        "memory_record",
        "memory_recall",
        "memory_related",
        "memory_timeline",
        "memory_conflicts",
        "memory_check_action",
        "memory_history",
        "memory_stats",
      ],
    );
  });

  it("keeps the maintenance tools that a wholesale rewrite would have dropped", () => {
    assert.equal(MAINTENANCE_TOOLS.length, 3);
    assert.deepEqual(
      MAINTENANCE_TOOLS.map((tool) => tool.name),
      ["memory_reinforce", "memory_rollback", "memory_rollback_preview"],
    );
  });

  it("lists core tools before maintenance before deprecated ones", () => {
    // A client displays tools in the order it receives them, and a deprecated tool at the top of that list
    // is a tool new users are invited to pick.
    const names = ALL_TOOLS.map((tool) => tool.name);
    const coreEnd = CORE_TOOLS.length;
    const maintenanceEnd = coreEnd + MAINTENANCE_TOOLS.length;
    assert.deepEqual(names.slice(0, coreEnd), CORE_TOOLS.map((tool) => tool.name));
    assert.deepEqual(names.slice(coreEnd, maintenanceEnd), MAINTENANCE_TOOLS.map((tool) => tool.name));
    assert.deepEqual(names.slice(maintenanceEnd), LEGACY_TOOLS.map((tool) => tool.name));
  });

  it("has no duplicate names", () => {
    const names = ALL_TOOLS.map((tool) => tool.name);
    assert.equal(new Set(names).size, names.length, `duplicate in ${names.join(", ")}`);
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
      "memory_record",
      "memory_record_causal",
      "memory_reinforce",
      "memory_rollback",
      "memory_upsert",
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
    const resolved = resolveTool("memory_recall");
    assert.deepEqual(resolved, { core: "memory_recall", legacy: false });
  });

  it("resolves a legacy name to its core tool and marks it legacy", () => {
    assert.deepEqual(resolveTool("memory_compile_context"), { core: "memory_recall", legacy: true });
    assert.deepEqual(resolveTool("memory_verify_action"), { core: "memory_check_action", legacy: true });
    assert.deepEqual(resolveTool("memory_log"), { core: "memory_history", legacy: true });
    assert.deepEqual(resolveTool("memory_upsert"), { core: "memory_record", legacy: true });
  });

  it("returns null for an unknown name, so the caller answers with an error", () => {
    assert.equal(resolveTool("memory_does_not_exist"), null);
  });

  it("tells a client that the token semantics changed, rather than surprising it", () => {
    // `memory_compile_context` to `memory_recall` is a change of contract: the ceiling now applies to the
    // whole response. A client relying on the old behaviour has to be told in the description.
    const alias = LEGACY_TOOLS.find((tool) => tool.name === "memory_compile_context")!;
    assert.match(alias.description, /whole response/);
  });

  it("exposes isWriteTool for both core and legacy names", () => {
    assert.equal(isWriteTool("memory_record"), true);
    assert.equal(isWriteTool("memory_upsert"), true);
    assert.equal(isWriteTool("memory_recall"), false);
    assert.equal(isWriteTool("memory_compile_context"), false);
    assert.equal(isWriteTool("nonsense"), false);
  });
});

describe("descriptions state what the tool does not know", () => {
  const find = (name: string) => ALL_TOOLS.find((tool) => tool.name === name)!;

  it("recall says facts may be omitted and content may be an excerpt", () => {
    const description = find("memory_recall").description;
    assert.match(description, /omitted/);
    assert.match(description, /excerpt/);
    assert.match(description, /INFEASIBLE/);
  });

  it("check_action says UNDECIDED is not approval", () => {
    const description = find("memory_check_action").description;
    assert.match(description, /NOT approval/);
    assert.match(description, /bound to this\s+exact action|bound to this exact action/);
  });

  it("related says a missing link is not evidence of absence", () => {
    assert.match(find("memory_related").description, /not evidence that no link exists/);
  });

  it("conflicts says nothing is resolved automatically", () => {
    assert.match(find("memory_conflicts").description, /Nothing is resolved automatically/);
  });

  it("record says an agent cannot upgrade its own fact to user-stated", () => {
    assert.match(find("memory_record").description, /cannot upgrade a fact to\s+USER_STATED/);
  });

  it("reinforce says reinforcement makes a fact permanent", () => {
    // The mistake this guards against: reinforcing on every read, which turns decay off for the facts the
    // agent looks at most often -- exactly the ones that should be allowed to age.
    assert.match(find("memory_reinforce").description, /permanent/);
  });
});
