/**
 * The defaulting branches in `toExportedNode` / `toExportedEdge` -- where an OLD STORED ROW becomes a NEW EXPORT.
 *
 * THIS FILE WAS REWRITTEN AFTER ITS FIRST VERSION FAILED, and the failure is instructive. I assumed the defaults lived in
 * `parseExport`, so I fed a "legacy document" missing fields into it and asserted the defaults appeared. Eight assertions
 * failed with `actual: undefined, expected: null`, because `parseExport` returns the rows as given -- the defaulting happens on
 * the EXPORT side, in `toExportedNode`, which takes a stored `MemoryNode` and emits the export shape.
 *
 * That distinction is the whole point of the function. An export is built from rows an older build wrote; the fields this build
 * added are absent from those rows, and `toExportedNode` is the only thing between them and an export file containing
 * `undefined` -- which `JSON.stringify` DROPS, so the importer cannot tell "absent" from "null". For `valid_to` that is the
 * difference between "still true" and "not recorded".
 *
 * And the NaN case is real: `Number(undefined)` is `NaN`, so a missing `alpha` would produce a fact whose activity is NaN. It
 * stays in the store, looks present, and contributes nothing to a ranking. Each default is therefore asserted BY VALUE.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { toExportedEdge, toExportedNode } from "../src/storage/portability.js";
import type { MemoryEdge, MemoryNode } from "../src/engine/types.js";

const AT = "2026-01-01T00:00:00.000Z";

/** A row as an older build would have written it: only the fields that existed then. */
function legacyRow(overrides: Record<string, unknown> = {}): MemoryNode {
  return {
    id: "a",
    content: "fact a",
    source: "USER_STATED",
    is_guardrail: false,
    session_id: "s",
    topic: "t",
    valid_from: AT,
    ...overrides,
  } as unknown as MemoryNode;
}

describe("toExportedNode on a row that predates a field", () => {
  it("emits null for the optional clocks rather than dropping the key", () => {
    // A dropped key and a null are indistinguishable after a round trip, and valid_to = null means STILL TRUE.
    const exported = toExportedNode(legacyRow());
    assert.equal(exported.valid_to, null);
    assert.equal(exported.invalidated_at, null);
    assert.ok("valid_to" in exported, "the key must survive so JSON.stringify does not drop it");
    assert.ok("invalidated_at" in exported);
  });

  it("defaults recorded_at to valid_from, not to now", () => {
    // Using the wall clock would make an imported fact look like it was learned today and break every as-of query.
    assert.equal(toExportedNode(legacyRow()).recorded_at, AT);
  });

  it("defaults source_authority to AI_INFERRED, the cautious choice", () => {
    // Provenance determines whether a fact counts as something the user said. Promoting an unknown origin to USER_STATED would
    // let an unverified inference pass as a user statement.
    assert.equal(toExportedNode(legacyRow()).source_authority, "AI_INFERRED");
  });

  it("gives alpha and validation_count FINITE numeric defaults, not NaN", () => {
    // THE MEASURED FAILURE. `Number(undefined)` is NaN; a NaN alpha makes activity NaN, and the fact silently never ranks.
    const exported = toExportedNode(legacyRow());
    assert.equal(typeof exported.alpha, "number");
    assert.ok(Number.isFinite(exported.alpha), `alpha was ${String(exported.alpha)}`);
    assert.equal(exported.validation_count, 0);
  });

  it("defaults last_activated_at to valid_from", () => {
    assert.equal(toExportedNode(legacyRow()).last_activated_at, AT);
  });

  it("defaults the optional text fields to empty strings, never undefined", () => {
    const row = legacyRow();
    const mutable = row as unknown as Record<string, unknown>;
    delete mutable.content;
    delete mutable.session_id;
    delete mutable.topic;
    const exported = toExportedNode(row);
    assert.equal(typeof exported.content, "string");
    assert.equal(typeof exported.session_id, "string");
    assert.equal(typeof exported.topic, "string");
    assert.equal(typeof exported.memory_type, "string");
  });

  it("keeps a supplied value instead of overwriting it with the default", () => {
    // The other half of every `??`. A default that always applied would pass every assertion above.
    const exported = toExportedNode(
      legacyRow({
        valid_to: "2026-02-01T00:00:00.000Z",
        invalidated_at: "2026-03-01T00:00:00.000Z",
        recorded_at: "2026-01-05T00:00:00.000Z",
        source_authority: "USER_STATED",
        alpha: 0.9,
        validation_count: 7,
        last_activated_at: "2026-01-09T00:00:00.000Z",
      }),
    );
    assert.equal(exported.valid_to, "2026-02-01T00:00:00.000Z");
    assert.equal(exported.invalidated_at, "2026-03-01T00:00:00.000Z");
    assert.equal(exported.recorded_at, "2026-01-05T00:00:00.000Z");
    assert.equal(exported.source_authority, "USER_STATED");
    assert.equal(exported.alpha, 0.9);
    assert.equal(exported.validation_count, 7);
    assert.equal(exported.last_activated_at, "2026-01-09T00:00:00.000Z");
  });

  it("treats is_guardrail as true only for the boolean true", () => {
    // A guardrail is a security boundary. Truthy values must not promote an ordinary fact into one, and -- more importantly --
    // a stored "false" or 0 must not be read as a rule.
    assert.equal(toExportedNode(legacyRow({ is_guardrail: true })).is_guardrail, true);
    assert.equal(toExportedNode(legacyRow({ is_guardrail: false })).is_guardrail, false);
    assert.equal(toExportedNode(legacyRow({ is_guardrail: undefined })).is_guardrail, false);
  });
});

describe("toExportedEdge on a row that predates a field", () => {
  it("uses from/to in the export shape, and defaults coactivation_count to zero", () => {
    // MEASURED: my first fixture used `from`/`to`, and `parseExport` rejected it with "references undefined". The EXPORT shape
    // uses from/to; the STORED row uses from_id/to_id. Getting that backwards is the mistake this comment records.
    const stored: MemoryEdge = {
      id: 1,
      from_id: "a",
      to_id: "b",
      kind: "CAUSED_BY",
      weight: 1.5,
      coactivation_count: undefined as unknown as number,
    } as MemoryEdge;

    const exported = toExportedEdge(stored);
    assert.equal(exported.from, "a");
    assert.equal(exported.to, "b");
    assert.equal(exported.coactivation_count, 0);
    assert.ok(Number.isFinite(exported.coactivation_count));
  });

  it("preserves the REINFORCED weight rather than resetting it to the kind's base", () => {
    // A Hebbian-strengthened edge above EDGE_PHI[kind] would otherwise export at base strength, quietly losing the thing that
    // makes a well-worn route rank higher.
    const stored: MemoryEdge = {
      id: 1,
      from_id: "a",
      to_id: "b",
      kind: "CAUSED_BY",
      weight: 2.75,
      coactivation_count: 9,
    } as MemoryEdge;
    assert.equal(toExportedEdge(stored).weight, 2.75);
    assert.equal(toExportedEdge(stored).coactivation_count, 9);
  });
});
