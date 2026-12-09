/**
 * Two-point-in-time comparison (module 19's version diff, module 02's interval rule).
 *
 * THE SCENARIO FROM THE MODULE BRIEF, used as the fixture because it is the one that matters: a project used
 * PostgreSQL, then migrated to SQLite. A correct comparison must answer four separate questions and not confuse
 * them -- what is true at the earlier instant, what is true at the later one, which facts appeared or vanished, and
 * which one fact REPLACED which other.
 *
 * The last one is the one that is easy to get wrong. A supersession produces one `removed` entry and one `added`
 * entry, so a naive diff reports a correction as two unrelated events. Pairing them requires the recorded
 * `REPLACED_BY` relationship, not a guess that two sentences look alike -- a similarity heuristic would happily pair
 * "the cache ttl is five minutes" with "the project uses SQLite" because they share a topic.
 *
 * The interval rule is asserted at the boundary, because half-open `[start, end)` means the instant a fact is
 * superseded is the instant its replacement begins, and a user looking at that exact moment must see ONE answer, not
 * two or none.
 */

import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import { MemoryService } from "../src/storage/service.js";

interface TimelineNode {
  id: string;
  content: string;
  valid_from: string;
  valid_to: string | null;
  topic: string;
  invalidated_at: string | null;
}

const JAN = Date.parse("2026-01-01T00:00:00.000Z");
const MAR = Date.parse("2026-03-01T00:00:00.000Z");
const JUN = Date.parse("2026-06-01T00:00:00.000Z");
const JUL = Date.parse("2026-07-01T00:00:00.000Z");

let dir: string;
let service: MemoryService;
let postgresId: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "cortexdb-diff-"));
  service = new MemoryService({ dbPath: join(dir, "d.db") });

  service.refresh(JAN);
  const postgres = service.upsert({
    content: "the project uses PostgreSQL for storage",
    topic: "infra",
    source: "USER_STATED",
    valid_from: "2026-01-01T00:00:00.000Z",
  });
  postgresId = postgres.node.id;

  service.upsert({
    content: "the cache ttl is five minutes",
    topic: "cache",
    source: "USER_STATED",
    valid_from: "2026-01-01T00:00:00.000Z",
  });

  service.refresh(JUN);
  service.upsert({
    content: "the project uses SQLite for storage",
    topic: "infra",
    source: "USER_STATED",
    replaces: [postgresId],
    valid_from: "2026-06-01T00:00:00.000Z",
  });
});

afterEach(() => {
  service.close();
  rmSync(dir, { recursive: true, force: true });
});

/** The route's rule, replicated here so the semantics are tested without an HTTP server. */
function trueAt(node: TimelineNode, at: number): boolean {
  const from = Date.parse(node.valid_from);
  if (Number.isFinite(from) && from > at) return false;
  if (node.valid_to !== null) {
    const to = Date.parse(node.valid_to);
    if (Number.isFinite(to) && to <= at) return false;
  }
  if (node.invalidated_at !== null) {
    const invalidated = Date.parse(node.invalidated_at);
    if (Number.isFinite(invalidated) && invalidated <= at) return false;
  }
  return true;
}

function heldAt(at: number): Map<string, TimelineNode> {
  const nodes = service.timeline() as TimelineNode[];
  return new Map(nodes.filter((node) => trueAt(node, at)).map((node) => [node.id, node]));
}

describe("the supersession is recorded in both clocks", () => {
  it("closes the old fact's valid interval exactly at the replacement", () => {
    // The precision that makes the comparison meaningful. If `valid_to` were set to "now" at write time instead of
    // to the replacement's `valid_from`, the two facts would overlap or leave a gap, and a historical query would
    // return two answers or none.
    const nodes = service.timeline() as TimelineNode[];
    const old = nodes.find((node) => node.id === postgresId)!;
    assert.equal(old.valid_to, "2026-06-01T00:00:00.000Z");
  });

  it("records a REPLACED_BY edge, which is what makes pairing possible", () => {
    // Without this edge a diff can report "one fact removed, one added" but cannot say they are the same fact
    // corrected. Pairing by text similarity would be a guess; the edge is a recorded fact.
    const edges = service.store.allEdges() as { kind: string; from_id: string; to_id: string }[];
    const supersession = edges.filter((edge) => String(edge.kind) === "REPLACED_BY");
    assert.equal(supersession.length, 1);
    assert.equal(String(supersession[0].from_id), postgresId);
  });
});

describe("a two-point comparison separates the four answers", () => {
  it("answers March and July differently, and says which fact changed", () => {
    const march = heldAt(MAR);
    const july = heldAt(JUL);

    assert.equal(march.size, 2, "March: PostgreSQL and the cache fact");
    assert.equal(july.size, 2, "July: SQLite and the cache fact");

    const added = [...july.keys()].filter((id) => !march.has(id));
    const removed = [...march.keys()].filter((id) => !july.has(id));
    assert.equal(added.length, 1);
    assert.equal(removed.length, 1);
    assert.equal(removed[0], postgresId, "the removed fact is the PostgreSQL one");
    assert.match(july.get(added[0])!.content, /SQLite/);
  });

  it("keeps an untouched fact in both snapshots", () => {
    // The control for the test above: a comparison that reported everything as changed would pass it.
    const march = heldAt(MAR);
    const july = heldAt(JUL);
    const cache = [...july.values()].find((node) => node.content.includes("cache ttl"));
    assert.ok(cache, "the cache fact must be true in July");
    assert.ok(march.has(cache!.id), "and must have been true in March, unchanged");
  });

  it("pairs the removed fact with its replacement through the edge", () => {
    const march = heldAt(MAR);
    const july = heldAt(JUL);
    const superseded = new Map<string, string>();
    for (const edge of service.store.allEdges() as { kind: string; from_id: string; to_id: string }[]) {
      if (String(edge.kind) === "REPLACED_BY") superseded.set(String(edge.from_id), String(edge.to_id));
    }
    const pairs = [...superseded.entries()].filter(([oldId, newId]) => march.has(oldId) && july.has(newId));
    assert.equal(pairs.length, 1);
    assert.match(july.get(pairs[0][1])!.content, /SQLite/);
  });
});

describe("the boundary instant has exactly one answer", () => {
  it("gives the old fact at one millisecond before the supersession and the new one at it", () => {
    // Half-open `[start, end)`. This is the instant a user is most likely to inspect -- "what did we believe at the
    // moment of the migration" -- and returning both facts or neither would be a defect that only shows up there.
    const before = heldAt(JUN - 1);
    const at = heldAt(JUN);

    assert.ok(
      [...before.values()].some((node) => /PostgreSQL/.test(node.content)),
      "one millisecond earlier, PostgreSQL is still the answer",
    );
    assert.equal(
      [...before.values()].some((node) => /SQLite/.test(node.content)),
      false,
      "and SQLite is not yet true",
    );

    assert.ok(
      [...at.values()].some((node) => /SQLite/.test(node.content)),
      "at the boundary, SQLite is true",
    );
    assert.equal(
      [...at.values()].some((node) => /PostgreSQL/.test(node.content)),
      false,
      "and PostgreSQL is not: exactly one answer, not two",
    );
  });

  it("never reports a fact as true at an instant before it existed", () => {
    // A fact with a future `valid_from` must be absent from a snapshot taken earlier, which is what makes
    // "what will be true next month" a different question from "what is true now".
    const future = heldAt(Date.parse("2025-06-01T00:00:00.000Z"));
    assert.equal(future.size, 0, "nothing existed in 2025");
  });
});
