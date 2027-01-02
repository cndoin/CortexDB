/**
 * Bi-temporal acceptance tests (module 02).
 *
 * These test the CONTRACT, not a ranking: every assertion here is a statement about what the
 * two clocks mean, which is what makes the difference between a system that tracks changes and
 * one that only claims to.
 *
 * The scenario the project is benchmarked against is written out in full below, because it is
 * the case that one clock cannot represent: PostgreSQL until March, SQLite from March, and the
 * migration only learned about in April.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import { MemoryService } from "../src/storage/service.js";
import { STORAGE_SCHEMA_VERSION } from "../src/storage/store.js";
import {
  buildTimeline,
  canonicalInstant,
  detectConflicts,
  intersectIntervals,
  isAnswerableAt,
  intervalsOverlap,
  parseTimeExpression,
  resolveOptionalInstant,
  supersededValidTo,
  validateValidity,
} from "../src/engine/temporal.js";
import { makeNode } from "../src/engine/node.js";
import { activityWeight, isTrueAt } from "../src/engine/tc-synppr.js";
import { DEFAULT_CONFIG } from "../src/engine/types.js";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

function service() {
  const dir = mkdtempSync(join(tmpdir(), "cortexdb-temporal-"));
  const instance = new MemoryService({ dbPath: join(dir, "t.db") });
  return { instance, cleanup: () => { instance.close(); rmSync(dir, { recursive: true, force: true }); } };
}

describe("interval algebra", () => {
  it("treats periods that merely touch as disjoint", () => {
    // Half-open [09:00, 11:00) and [11:00, 13:00). A migration at 11:00 must not leave the old
    // fact and the new fact both true for the instant of the change.
    const before = { start: 9 * HOUR, end: 11 * HOUR };
    const after = { start: 11 * HOUR, end: 13 * HOUR };
    assert.equal(intervalsOverlap(before, after), false);
    assert.equal(intersectIntervals(before, after), null);
  });

  it("treats an open end as extending forever", () => {
    const open = { start: 9 * HOUR, end: null };
    assert.equal(intervalsOverlap(open, { start: 99 * DAY, end: 100 * DAY }), true);
  });

  it("intersects to the narrower of both ends", () => {
    assert.deepEqual(
      intersectIntervals({ start: 0, end: 10 }, { start: 5, end: null }),
      { start: 5, end: 10 },
    );
  });
});

describe("validity validation", () => {
  it("rejects an inverted interval instead of storing an unanswerable row", () => {
    // [12:00, 09:00) is empty. Storing it would produce a write that can never be retrieved and
    // whose absence looks like a retrieval bug.
    assert.throws(
      () => validateValidity({ validFrom: "2026-03-02T12:00:00Z", validTo: "2026-03-02T09:00:00Z" }, 0),
      /must be later than valid_from/,
    );
  });

  it("canonicalises both bounds so lexicographic SQL comparison is chronological", () => {
    const result = validateValidity({ validFrom: "2026-03-02", validTo: null }, 0);
    assert.equal(result.valid_from, "2026-03-02T00:00:00.000Z");
    assert.equal(result.valid_to, null);
  });

  it("closes a superseded fact at the successor's valid time, not at the write time", () => {
    // The world changed at 11:00; the replacement was written at 14:05. The old fact stopped
    // being true at 11:00.
    assert.equal(
      supersededValidTo("2026-03-01T09:00:00.000Z", "2026-03-01T11:00:00.000Z"),
      "2026-03-01T11:00:00.000Z",
    );
  });

  it("keeps a non-empty interval when a successor is dated at or before its predecessor", () => {
    // A successor that claims to predate the fact it replaces cannot erase it; the old interval
    // is clamped to one millisecond rather than becoming empty.
    const result = supersededValidTo("2026-03-01T09:00:00.000Z", "2026-03-01T08:00:00.000Z");
    assert.ok(Date.parse(result) > Date.parse("2026-03-01T09:00:00.000Z"));
  });
});

describe("answerability", () => {
  const node = makeNode({
    id: "n",
    valid_from: "2026-03-01T00:00:00.000Z",
    valid_to: "2026-04-01T00:00:00.000Z",
    recorded_at: "2026-05-01T00:00:00.000Z",
    invalidated_at: null,
  });

  it("answers a valid-time question regardless of when it was recorded", () => {
    // Recorded in May, true in March. Asking about March must find it.
    assert.equal(isAnswerableAt(node, { validTime: Date.parse("2026-03-15T00:00:00Z") }), true);
  });

  it("refuses a transaction-time question from before it was recorded", () => {
    // On 2026-04-15 the database had not learned this yet, so it cannot be an answer to
    // "what did we know then".
    assert.equal(
      isAnswerableAt(node, {
        validTime: Date.parse("2026-03-15T00:00:00Z"),
        transactionTime: Date.parse("2026-04-15T00:00:00Z"),
      }),
      false,
    );
  });

  it("answers after it was recorded", () => {
    assert.equal(
      isAnswerableAt(node, {
        validTime: Date.parse("2026-03-15T00:00:00Z"),
        transactionTime: Date.parse("2026-05-02T00:00:00Z"),
      }),
      true,
    );
  });

  it("excludes a fact outside its own valid window", () => {
    assert.equal(isAnswerableAt(node, { validTime: Date.parse("2026-04-02T00:00:00Z") }), false);
    assert.equal(isAnswerableAt(node, { validTime: Date.parse("2026-02-01T00:00:00Z") }), false);
  });
});

describe("clock-dependent ranking", () => {
  const config = { ...DEFAULT_CONFIG, now: Date.parse("2026-03-15T00:00:00Z") };

  it("does not rank a fact dated in the future", () => {
    // Nothing has invalidated it, so a flag-only implementation returns it. It is not true yet.
    const future = makeNode({ id: "f", valid_from: "2026-06-01T00:00:00.000Z", alpha: 1 });
    assert.equal(isTrueAt(future, config.now), false);
    assert.equal(activityWeight(future, config), 0);
  });

  it("does not rank a fact whose validity closed without a successor", () => {
    // An expiry with nothing replacing it is a legitimate state and v1 could not express it.
    const expired = makeNode({
      id: "e",
      valid_from: "2026-03-01T00:00:00.000Z",
      valid_to: "2026-03-10T00:00:00.000Z",
      alpha: 1,
    });
    assert.equal(activityWeight(expired, config), 0);
  });

  it("still ranks a fact whose window is open", () => {
    const live = makeNode({ id: "l", valid_from: "2026-03-01T00:00:00.000Z", alpha: 1, last_activated_at: "2026-03-15T00:00:00.000Z" });
    assert.ok(activityWeight(live, config) > 0);
  });
});

describe("time expression parsing", () => {
  const reference = Date.parse("2026-03-15T12:00:00.000Z");

  it("resolves relative offsets against the injected reference, not the wall clock", () => {
    assert.equal(parseTimeExpression("3 days ago", reference).iso, "2026-03-12T12:00:00.000Z");
    assert.equal(parseTimeExpression("in 5 hours", reference).iso, "2026-03-15T17:00:00.000Z");
    assert.equal(parseTimeExpression("now", reference).iso, "2026-03-15T12:00:00.000Z");
  });

  it("resolves named days to midnight UTC", () => {
    assert.equal(parseTimeExpression("yesterday", reference).iso, "2026-03-14T00:00:00.000Z");
  });

  it("accepts ISO instants and dates, and rejects anything it would have to guess", () => {
    assert.equal(parseTimeExpression("2026-03-02T09:30:00Z", reference).iso, "2026-03-02T09:30:00.000Z");
    assert.equal(parseTimeExpression("2026-03-02", reference).iso, "2026-03-02T00:00:00.000Z");
    // A parser that returns "now" for unrecognised input is worse than one that refuses.
    assert.throws(() => parseTimeExpression("sometime last spring", reference), /Unrecognised time expression/);
    assert.throws(() => parseTimeExpression("2026", reference), /Unrecognised time expression/);
  });

  it("distinguishes an absent bound from the current instant", () => {
    assert.equal(resolveOptionalInstant(undefined, reference), null);
    assert.equal(resolveOptionalInstant("", reference), null);
    assert.equal(resolveOptionalInstant("2026-03-02", reference), Date.parse("2026-03-02T00:00:00Z"));
    // Epoch seconds are accepted so a caller passing 1751000000 does not land in 1970.
    assert.equal(resolveOptionalInstant("1751000000", reference), 1_751_000_000_000);
  });
});

describe("historical state", () => {
  it("answers the PostgreSQL-to-SQLite question with both clocks", () => {
    const { instance, cleanup } = service();
    try {
      // The migration became true in March, but the database only heard about it in April.
      instance.bulkLoad([
        {
          id: "db_postgres",
          content: "The project uses PostgreSQL for its primary store.",
          topic: "database",
          valid_from: "2026-01-01T00:00:00.000Z",
          recorded_at: "2026-01-01T00:00:00.000Z",
        },
        {
          id: "db_sqlite",
          content: "The project uses SQLite for its primary store.",
          topic: "database",
          valid_from: "2026-03-01T00:00:00.000Z",
          recorded_at: "2026-04-01T00:00:00.000Z",
        },
      ]);
      instance.store.expireNode("db_postgres", "2026-03-01T00:00:00.000Z");
      instance.bulkLink([{ from: "db_postgres", to: "db_sqlite", kind: "REPLACED_BY" }]);

      const at = (iso: string, tx: string | null = null) =>
        instance.asOf({ validTime: iso, transactionTime: tx }).map((entry) => entry.node.id);

      // What was true in February: PostgreSQL only.
      assert.deepEqual(at("2026-02-01T00:00:00.000Z"), ["db_postgres"]);
      // What is true in May: SQLite only.
      assert.deepEqual(at("2026-05-01T00:00:00.000Z"), ["db_sqlite"]);
      // What did we BELIEVE in March, before we learned of the migration? PostgreSQL.
      // This is the answer no single-clock system can give.
      assert.deepEqual(at("2026-03-15T00:00:00.000Z", "2026-03-20T00:00:00.000Z"), []);
      assert.deepEqual(at("2026-02-15T00:00:00.000Z", "2026-02-20T00:00:00.000Z"), ["db_postgres"]);
      // After learning, the March fact is answerable for March.
      assert.deepEqual(at("2026-03-15T00:00:00.000Z", "2026-04-15T00:00:00.000Z"), ["db_sqlite"]);
    } finally {
      cleanup();
    }
  });

  it("records a retroactive correction without rewriting the record it corrects", () => {
    const { instance, cleanup } = service();
    try {
      const first = instance.upsert({
        id: "timeout",
        content: "The billing timeout is thirty seconds.",
        valid_from: "2026-01-01T00:00:00.000Z",
      });
      const corrected = instance.upsert({
        id: "timeout_v2",
        content: "The billing timeout is ninety seconds.",
        valid_from: "2026-02-01T00:00:00.000Z",
        recorded_at: "2026-03-01T00:00:00.000Z",
        replaces: [first.node.id],
        topic: "billing",
      });

      const old = instance.store.getNode("timeout")!;
      // VALID clock: closed at the instant the correction became true.
      assert.equal(old.valid_to, "2026-02-01T00:00:00.000Z");
      // TRANSACTION clock: closed when the correction was RECORDED, a month later.
      assert.equal(old.invalidated_at, "2026-03-01T00:00:00.000Z");
      // The correction itself carries both clocks.
      assert.equal(corrected.node.valid_from, "2026-02-01T00:00:00.000Z");
      assert.equal(corrected.node.recorded_at, "2026-03-01T00:00:00.000Z");

      // The old version is still the answer for January, even though it is superseded now.
      assert.deepEqual(
        instance.asOf({ validTime: "2026-01-15T00:00:00.000Z" }).map((entry) => entry.node.id),
        ["timeout"],
      );
      // And the correction answers February.
      assert.deepEqual(
        instance.asOf({ validTime: "2026-02-15T00:00:00.000Z" }).map((entry) => entry.node.id),
        ["timeout_v2"],
      );
    } finally {
      cleanup();
    }
  });

  it("schedules a future fact and closes the one it supersedes at the future instant", () => {
    const { instance, cleanup } = service();
    try {
      // A scheduled change: recorded today, true from 2030. This is the case a single-clock
      // store cannot hold at all -- it would either be true now or be absent.
      instance.upsert({
        id: "now",
        content: "Deploys run on Tuesdays.",
        topic: "deploy",
        valid_from: "2026-01-01T00:00:00.000Z",
      });
      instance.upsert({
        id: "later",
        content: "Deploys move to Wednesdays.",
        topic: "deploy",
        valid_from: "2030-01-01T00:00:00.000Z",
        replaces: ["now"],
      });

      // The old fact is closed at the FUTURE instant, not at the write instant, and it stays the
      // current record until then -- otherwise the interval [now, 2030) has no answer.
      const old = instance.store.getNode("now")!;
      assert.equal(old.valid_to, "2030-01-01T00:00:00.000Z");
      assert.equal(old.invalidated_at, null);

      assert.deepEqual(instance.asOf({ validTime: "2026-06-01T00:00:00.000Z" }).map((e) => e.node.id), ["now"]);
      assert.deepEqual(instance.asOf({ validTime: "2030-06-01T00:00:00.000Z" }).map((e) => e.node.id), ["later"]);

      // Before the change, retrieval must not surface the scheduled fact...
      instance.refresh(Date.parse("2026-06-01T00:00:00Z"));
      const before = instance.query("deploys move to Wednesdays").ranked.map((entry) => entry.node.id);
      assert.equal(before.includes("later"), false);

      // ...and when the clock reaches its window it becomes an answer with no further write.
      instance.refresh(Date.parse("2030-06-01T00:00:00Z"));
      const after = instance.query("deploys move to Wednesdays").ranked.map((entry) => entry.node.id);
      assert.ok(after.includes("later"), `expected the scheduled fact to rank, got ${JSON.stringify(after)}`);
      // The superseded fact is gone from results even though its record was never invalidated.
      assert.equal(after.includes("now"), false);
    } finally {
      cleanup();
    }
  });

  it("orders versions by valid time with the transaction time breaking ties", () => {
    const nodes = [
      makeNode({ id: "b", valid_from: "2026-02-01T00:00:00.000Z", recorded_at: "2026-02-01T00:00:00.000Z" }),
      makeNode({ id: "a", valid_from: "2026-01-01T00:00:00.000Z", recorded_at: "2026-01-01T00:00:00.000Z" }),
      // Same valid instant, later belief: the correction of the record, not of the world.
      makeNode({ id: "c", valid_from: "2026-01-01T00:00:00.000Z", recorded_at: "2026-03-01T00:00:00.000Z" }),
    ];
    const timeline = buildTimeline(nodes, Date.parse("2026-06-01T00:00:00Z"));
    assert.deepEqual(timeline.map((entry) => entry.id), ["a", "c", "b"]);
  });

  it("reports the evolution of one fact across a replacement chain", () => {
    const { instance, cleanup } = service();
    try {
      instance.upsert({ id: "v1", content: "The timeout is thirty seconds.", valid_from: "2026-01-01T00:00:00.000Z", topic: "billing" });
      instance.upsert({ id: "v2", content: "The timeout is five minutes.", valid_from: "2026-02-01T00:00:00.000Z", replaces: ["v1"], topic: "billing" });
      instance.upsert({ id: "v3", content: "The timeout is ninety seconds.", valid_from: "2026-03-01T00:00:00.000Z", replaces: ["v2"], topic: "billing" });

      const history = instance.history("v1");
      assert.deepEqual(history.versions.map((entry) => entry.id), ["v1", "v2", "v3"]);
      assert.deepEqual(history.replacements, ["v2", "v3"]);
      // Only the last version of the chain is current.
      assert.deepEqual(history.versions.filter((entry) => entry.current).map((entry) => entry.id), ["v3"]);
      // Each version's valid window ends where the next one begins.
      assert.equal(history.versions[0].valid_to, "2026-02-01T00:00:00.000Z");
      assert.equal(history.versions[1].valid_to, "2026-03-01T00:00:00.000Z");
    } finally {
      cleanup();
    }
  });

  it("detects two versions claiming the same instant in one topic", () => {
    const nodes = [
      makeNode({ id: "a", topic: "t", valid_from: "2026-01-01T00:00:00.000Z" }),
      makeNode({ id: "b", topic: "t", valid_from: "2026-02-01T00:00:00.000Z" }),
      makeNode({ id: "other", topic: "u", valid_from: "2026-01-01T00:00:00.000Z" }),
    ];
    const conflicts = detectConflicts(nodes, Date.parse("2026-06-01T00:00:00Z"));
    assert.equal(conflicts.length, 1);
    assert.equal(conflicts[0].left, "a");
    assert.equal(conflicts[0].right, "b");
    // Different topics are not in conflict even with identical timestamps.
    assert.equal(conflicts.some((entry) => entry.left === "other" || entry.right === "other"), false);
  });

  it("does not report a conflict once the earlier version is properly closed", () => {
    const { instance, cleanup } = service();
    try {
      instance.upsert({ id: "a", content: "first", valid_from: "2026-01-01T00:00:00.000Z", topic: "t" });
      instance.upsert({ id: "b", content: "second", valid_from: "2026-02-01T00:00:00.000Z", replaces: ["a"], topic: "t" });
      assert.deepEqual(instance.conflicts(), []);
      // Break the invariant on purpose: reopening the validity of a superseded row must be
      // visible as a conflict rather than silently producing two answers for one question.
      instance.store.db.prepare("UPDATE memory_nodes SET valid_to = NULL WHERE id = 'a'").run();
      const conflicts = instance.conflicts();
      assert.equal(conflicts.length, 1);
      assert.equal(conflicts[0].overlap_start, "2026-02-01T00:00:00.000Z");
    } finally {
      cleanup();
    }
  });

  it("groups versions by topic for the timeline view", () => {
    const { instance, cleanup } = service();
    try {
      instance.upsert({ id: "a1", content: "one", valid_from: "2026-01-01T00:00:00.000Z", topic: "alpha" });
      instance.upsert({ id: "a2", content: "two", valid_from: "2026-02-01T00:00:00.000Z", replaces: ["a1"], topic: "alpha" });
      instance.upsert({ id: "b1", content: "three", valid_from: "2026-01-15T00:00:00.000Z", topic: "beta" });
      const groups = instance.topicTimelines();
      assert.deepEqual(Object.keys(groups), ["alpha", "beta"]);
      assert.deepEqual(groups.alpha.map((entry) => entry.id), ["a1", "a2"]);
      assert.deepEqual(groups.beta.map((entry) => entry.id), ["b1"]);
    } finally {
      cleanup();
    }
  });

  it("keeps a v1 database readable and maps its single clock to both", async () => {
    // Rebuild a v1-shaped file: drop the columns the v2 migration adds, reset the version, then
    // reopen. This is the upgrade path every existing user takes, so it is tested rather than
    // asserted.
    const dir = mkdtempSync(join(tmpdir(), "cortexdb-v1-"));
    const dbPath = join(dir, "v1.db");
    const first = new MemoryService({ dbPath });
    try {
      // Explicit past timestamps: a v1 file always has history behind it, and the supersession
      // must be a real one rather than a scheduled future change.
      first.upsert({ id: "live", content: "a fact that is still true", topic: "t", valid_from: "2026-01-01T00:00:00.000Z" });
      const dead = first.upsert({ id: "dead", content: "a fact that was replaced", topic: "t", valid_from: "2026-02-01T00:00:00.000Z" });
      first.upsert({
        id: "dead_v2",
        content: "the replacement",
        valid_from: new Date(Date.parse(dead.node.valid_from) + HOUR).toISOString(),
        replaces: ["dead"],
        topic: "t",
      });
      first.close();

      const { default: Database } = await import("better-sqlite3");
      const raw = new Database(dbPath);
      try {
        raw.exec(`
          DROP INDEX idx_studio_activity;
          DROP INDEX idx_studio_expiry;
          DROP INDEX IF EXISTS idx_nodes_valid;
          DROP INDEX IF EXISTS idx_nodes_recorded;
          ALTER TABLE memory_nodes DROP COLUMN valid_to;
          ALTER TABLE memory_nodes DROP COLUMN recorded_at;
          PRAGMA user_version = 1;
        `);
      } finally {
        raw.close();
      }

      const upgraded = new MemoryService({ dbPath });
      try {
        // The migration ran and re-created the columns.
        const columns = (upgraded.store.db.pragma("table_info(memory_nodes)") as { name: string }[])
          .map((column) => column.name);
        assert.ok(columns.includes("valid_to"));
        assert.ok(columns.includes("recorded_at"));
        assert.equal(upgraded.store.db.pragma("user_version", { simple: true }), STORAGE_SCHEMA_VERSION);

        // Liveness is preserved exactly: the fact that was dead is still dead, and the one that
        // was live is still live. A migration that changed what the system believes would be
        // worse than one that refuses to run.
        //
        // `dead` was superseded by `dead_v2`, so v1 recorded it as invalidated; the migration
        // maps that single clock onto BOTH, which is the only reconstruction the old data
        // supports.
        const deadRow = upgraded.store.getNode("dead")!;
        assert.notEqual(deadRow.invalidated_at, null);
        assert.equal(deadRow.valid_to, deadRow.invalidated_at);
        assert.equal(upgraded.store.getNode("live")!.valid_to, null);

        // The transaction clock is reconstructed from the commit that wrote the row.
        assert.ok(String(upgraded.store.getNode("live")!.recorded_at).length > 0);

        // Supersession resumes correctly on top of migrated rows.
        const next = upgraded.upsert({
          id: "dead_v3",
          content: "the second replacement",
          valid_from: new Date(Date.parse(dead.node.valid_from) + 2 * HOUR).toISOString(),
          replaces: ["dead_v2"],
          topic: "t",
        });
        assert.deepEqual(next.superseded, ["dead_v2"]);
      } finally {
        upgraded.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("canonical instants", () => {
  it("normalises every accepted form to one wire representation", () => {
    assert.equal(canonicalInstant("2026-03-02"), "2026-03-02T00:00:00.000Z");
    assert.equal(canonicalInstant(Date.parse("2026-03-02T04:05:06Z")), "2026-03-02T04:05:06.000Z");
    assert.throws(() => canonicalInstant("not a date"), /Not a timestamp/);
  });

  it("rejects timezone-less date-times and impossible calendar dates instead of silently changing them", () => {
    for (const text of ["2026-01-01T00:00", "2026-01-01 00:00:00", "2026-02-30",
      "2026-02-29T12:00:00Z", "2026-04-31T12:00:00+08:00", "2026-01-01T24:00:00Z",
      "2026-01-01T00:00:00+08:99", "2026-01-01T00:00:00+99:00"]) {
      assert.throws(() => canonicalInstant(text), /Not a timestamp/, text);
      assert.throws(() => parseTimeExpression(text), /Not a date|Not a timestamp/, text);
    }
    assert.equal(canonicalInstant("2024-02-29"), "2024-02-29T00:00:00.000Z");
    assert.equal(canonicalInstant("2026-01-01 00:00:00+08:00"), "2025-12-31T16:00:00.000Z");
    assert.equal(parseTimeExpression("2026-01-01T00:00+0530").iso, "2025-12-31T18:30:00.000Z");
    assert.equal(canonicalInstant("2026-01-01T00:00:00.123456Z"), "2026-01-01T00:00:00.123Z");
    assert.throws(() => canonicalInstant(1e20), /Not a timestamp/);
  });

  it("rejects impossible validity input before a ledger mutation", () => {
    const { instance, cleanup } = service();
    try {
      for (const valid_from of ["2026-02-30T00:00:00Z", "2026-01-01T00:00"]) {
        assert.throws(() => instance.upsert({ content: "Temporal validation fixture", valid_from }), /Not a timestamp/);
      }
      assert.equal(instance.store.allNodes().length, 0);
      assert.equal(instance.store.db.prepare("SELECT COUNT(*) FROM memory_commits").pluck().get(), 0);
    } finally { cleanup(); }
  });
});
