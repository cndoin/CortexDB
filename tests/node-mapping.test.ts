/**
 * The row-to-node boundary (module 01's schema-compatibility guarantee).
 *
 * WHY THIS DESERVES ITS OWN TESTS. `nodeFromRow` is where a database row -- which may predate a column, hold NULL, or
 * store `0`/`1` for a boolean -- becomes the domain object every other module reasons about. A wrong default here is
 * invisible: a fact whose `recorded_at` silently became `""` would sort last in every timeline, and a guardrail whose
 * `is_guardrail` read as `false` would stop protecting anything without a single error anywhere.
 *
 * The fallbacks encode real decisions, and each one is asserted with the reason:
 *
 *   - `valid_to` NULL/undefined/"" all mean OPEN, because the schema has used all three.
 *   - `recorded_at` falls back to `valid_from`, not to "now": a row that predates the transaction clock was recorded
 *     when it became valid, and using the wall clock would make an old import look like a fresh write.
 *   - `memory_type: ""` is PRESERVED, not substituted. An empty value means the row predates typing, and `typeOf`
 *     reads that as SEMANTIC; filling in a type here would erase the distinction between "untyped" and "typed as
 *     semantic".
 *   - `is_guardrail` accepts both the INTEGER encoding (1) and the BOOLEAN a driver may hand back.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { nodeFromRow, makeNode } from "../src/engine/node.js";
import { typeOf } from "../src/engine/memory-types.js";

describe("a row that predates a column still produces a usable node", () => {
  it("fills every missing field with the documented default", () => {
    // The minimum a row can be: an id. Everything else has to come from somewhere, and if it does not, the node must
    // still be well formed rather than full of `undefined`.
    const node = nodeFromRow({ id: "mem_old_row" });

    assert.equal(node.id, "mem_old_row");
    assert.equal(node.content, "");
    assert.equal(node.valid_from, "");
    assert.equal(node.valid_to, null, "an absent valid_to is OPEN, not closed");
    assert.equal(node.recorded_at, "", "recorded_at falls back to valid_from, which is also empty here");
    assert.equal(node.invalidated_at, null);
    assert.equal(node.source_authority, "AI_INFERRED", "an unknown author must not be trusted as USER_STATED");
    assert.equal(node.alpha, 0.6);
    assert.equal(node.validation_count, 0);
    assert.equal(node.is_guardrail, false);
    assert.equal(node.topic, "");
    assert.equal(node.created_commit, 0);
    assert.equal(node.memory_type, "");
  });

  it("treats all three representations of an open interval as open", () => {
    // The schema has stored NULL, absent and "" at different times. Treating "" as a timestamp would produce
    // `Date.parse("")` = NaN, and a NaN end makes every interval comparison false -- a fact that is never true.
    for (const valid_to of [null, undefined, ""]) {
      const node = nodeFromRow({ id: "mem_x", valid_from: "2026-01-01T00:00:00.000Z", valid_to });
      assert.equal(node.valid_to, null, `valid_to=${JSON.stringify(valid_to)} must read as open`);
    }
  });

  it("falls back to valid_from for a missing recorded_at, not to now", () => {
    // A row that predates the transaction clock was recorded when it became valid. Using the wall clock would make an
    // old import look like a write from this second, which changes every "what did we know on date X" answer.
    const node = nodeFromRow({ id: "mem_x", valid_from: "2020-03-01T00:00:00.000Z" });
    assert.equal(node.recorded_at, "2020-03-01T00:00:00.000Z");
  });

  it("keeps an explicit recorded_at that differs from valid_from", () => {
    // The control, and the distinction the two clocks exist for: a fact can be true since 2020 and recorded in 2026.
    const node = nodeFromRow({
      id: "mem_x",
      valid_from: "2020-03-01T00:00:00.000Z",
      recorded_at: "2026-01-15T00:00:00.000Z",
    });
    assert.equal(node.valid_from, "2020-03-01T00:00:00.000Z");
    assert.equal(node.recorded_at, "2026-01-15T00:00:00.000Z");
  });

  it("accepts is_guardrail as either an integer or a boolean", () => {
    // SQLite stores INTEGER; a driver or a JSON round trip can hand back a boolean. A mapper that only understood one
    // encoding would silently demote a rule to a fact, and a demoted rule protects nothing.
    assert.equal(nodeFromRow({ id: "a", is_guardrail: 1 }).is_guardrail, true);
    assert.equal(nodeFromRow({ id: "b", is_guardrail: true }).is_guardrail, true);
    assert.equal(nodeFromRow({ id: "c", is_guardrail: 0 }).is_guardrail, false);
    assert.equal(nodeFromRow({ id: "d", is_guardrail: false }).is_guardrail, false);
    assert.equal(nodeFromRow({ id: "e" }).is_guardrail, false);
  });

  it("preserves an empty memory_type so 'untyped' stays distinguishable from SEMANTIC", () => {
    // THE SUBTLE ONE. `typeOf` reads "" as SEMANTIC because that is the right behaviour for content that predates the
    // column. Substituting "SEMANTIC" here would produce the same behaviour today and lose the ability to tell an
    // imported legacy row from a deliberately typed one -- which is exactly the information a migration needs.
    const legacy = nodeFromRow({ id: "mem_legacy", content: "the timeout is 300 seconds" });
    assert.equal(legacy.memory_type, "");
    assert.equal(typeOf(legacy), "SEMANTIC", "and typeOf must read the empty value as semantic");

    const typed = nodeFromRow({ id: "mem_typed", content: "x", memory_type: "EPISODIC" });
    assert.equal(typed.memory_type, "EPISODIC");
    assert.equal(typeOf(typed), "EPISODIC");
  });

  it("does not coerce a zero alpha into the default", () => {
    // `alpha: 0` is a real state -- a fact pushed to the floor by negative feedback. `Number(row.alpha ?? 0.6)` must
    // keep the zero, and a naive `||` would replace it with 0.6 and resurrect a fact the user demoted.
    assert.equal(nodeFromRow({ id: "mem_floor", alpha: 0 }).alpha, 0);
  });

  it("does not coerce a zero validation_count into the default", () => {
    // Same trap, same reason: `count || 1` would claim a fact had been confirmed when it never had.
    assert.equal(nodeFromRow({ id: "mem_new", validation_count: 0 }).validation_count, 0);
  });

  it("keeps an invalidated_at of null distinct from an empty string", () => {
    // A NULL invalidation means the fact was never withdrawn. An empty string would mean "withdrawn at an unparsable
    // instant", which a timeline cannot render and a query cannot compare.
    assert.equal(nodeFromRow({ id: "a", invalidated_at: null }).invalidated_at, null);
    assert.equal(nodeFromRow({ id: "b", invalidated_at: "" }).invalidated_at, "");
  });
});

describe("makeNode fills what a test does not care about", () => {
  it("defaults valid_from and recorded_at to the same instant", () => {
    // A test that only cares about an id gets a coherent node, and the two clocks agree because nothing suggested
    // otherwise -- which is what "recorded when it became true" looks like for a fact invented in a test.
    const node = makeNode({ id: "mem_t" });
    assert.equal(node.valid_from, "2026-01-01T00:00:00.000Z");
    assert.equal(node.recorded_at, node.valid_from);
  });

  it("honours every field the caller passes", () => {
    const node = makeNode({
      id: "mem_u",
      content: "a fact",
      valid_from: "2025-05-05T00:00:00.000Z",
      valid_to: "2025-06-05T00:00:00.000Z",
      topic: "infra",
      is_guardrail: true,
    });
    assert.equal(node.content, "a fact");
    assert.equal(node.valid_from, "2025-05-05T00:00:00.000Z");
    assert.equal(node.valid_to, "2025-06-05T00:00:00.000Z");
    assert.equal(node.topic, "infra");
    assert.equal(node.is_guardrail, true);
    // And recorded_at follows the valid_from it was given, not the module default.
    assert.equal(node.recorded_at, "2025-05-05T00:00:00.000Z");
  });

  it("produces a node that the memory-type classifier accepts", () => {
    // A fixture that cannot go through the real classifier would let tests pass against a shape production never
    // produces.
    const node = makeNode({ id: "mem_v", content: "never deploy on a Friday", is_guardrail: true });
    assert.equal(typeOf(node), "CONSTRAINT", "a guardrail is a constraint regardless of its text");
  });
});
