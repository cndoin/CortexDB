/**
 * The node factory's defaulting rules (module 02).
 *
 * WHY A 76-LINE HELPER DESERVES TESTS. `makeNode` fills the fields a case does not care about, and those
 * defaults are not inert: `valid_from` becomes `recorded_at`, `alpha` becomes the ranking weight, and
 * `is_guardrail` decides which compiler block a fact can reach. A default that drifts silently changes what
 * every test in the suite is actually asserting.
 *
 * The specific branches here are the `??` fallbacks: they only execute when the caller passes `undefined`
 * explicitly rather than omitting the key, which is what a spread of a `Partial` does.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { makeNode } from "../src/engine/node.js";

describe("makeNode defaults", () => {
  it("uses the same instant for valid_from and recorded_at when neither is given", () => {
    // The invariant that makes a hand-built node behave like a stored one: a fact with no transaction clock is
    // treated as learned when it became true, not as learned at epoch.
    const node = makeNode({ id: "mem_a" });
    assert.equal(node.valid_from, "2026-01-01T00:00:00.000Z");
    assert.equal(node.recorded_at, node.valid_from);
    assert.equal(node.last_activated_at, node.valid_from);
  });

  it("keeps recorded_at equal to a caller-supplied valid_from", () => {
    // A future-dated fact should still be "learned now" by default rather than claiming it was recorded in the
    // future, but `makeNode` is a test helper: it mirrors valid_from so a case that only sets one clock does not
    // accidentally test the two-clock distinction.
    const node = makeNode({ id: "mem_b", valid_from: "2027-03-01T00:00:00.000Z" });
    assert.equal(node.recorded_at, "2027-03-01T00:00:00.000Z");
    assert.equal(node.valid_to, null);
  });

  it("normalises an explicit undefined valid_to to null", () => {
    // The branch a spread of a `Partial` produces. Leaving the key absent would violate the domain type, and a
    // caller reading `valid_to === null` to mean "still true" would get undefined and take the wrong path.
    const node = makeNode({ id: "mem_c", valid_to: undefined });
    assert.equal(node.valid_to, null);
  });

  it("normalises an explicit undefined recorded_at to valid_from", () => {
    const node = makeNode({ id: "mem_d", valid_from: "2026-05-01T00:00:00.000Z", recorded_at: undefined });
    assert.equal(node.recorded_at, "2026-05-01T00:00:00.000Z");
  });

  it("honours every field a caller supplies", () => {
    // The control: a factory that ignored its argument would pass the three tests above.
    const node = makeNode({
      id: "mem_e",
      content: "the billing timeout is ninety seconds",
      valid_from: "2026-02-01T00:00:00.000Z",
      valid_to: "2026-03-01T00:00:00.000Z",
      recorded_at: "2026-02-05T00:00:00.000Z",
      invalidated_at: "2026-04-01T00:00:00.000Z",
      source_authority: "USER_STATED",
      alpha: 0.9,
      validation_count: 3,
      last_activated_at: "2026-02-10T00:00:00.000Z",
      is_guardrail: true,
      session_id: "session-1",
      topic: "billing",
      created_commit: 7,
      memory_type: "CONSTRAINT",
    });

    assert.equal(node.content, "the billing timeout is ninety seconds");
    assert.equal(node.valid_to, "2026-03-01T00:00:00.000Z");
    assert.equal(node.recorded_at, "2026-02-05T00:00:00.000Z");
    assert.equal(node.invalidated_at, "2026-04-01T00:00:00.000Z");
    assert.equal(node.source_authority, "USER_STATED");
    assert.equal(node.alpha, 0.9);
    assert.equal(node.validation_count, 3);
    assert.equal(node.is_guardrail, true);
    assert.equal(node.session_id, "session-1");
    assert.equal(node.topic, "billing");
    assert.equal(node.created_commit, 7);
    assert.equal(node.memory_type, "CONSTRAINT");
  });

  it("defaults alpha to the write default, so a hand-built node ranks like a stored one", () => {
    // 0.6 is what `upsert` uses for a user-stated fact. If this default drifted, every test that builds a node
    // by hand would rank differently from the same node written through the service.
    const node = makeNode({ id: "mem_f" });
    assert.equal(node.alpha, 0.6);
    assert.equal(node.is_guardrail, false);
    assert.equal(node.source_authority, "AI_INFERRED");
  });
});
