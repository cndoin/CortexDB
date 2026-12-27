/**
 * Backup retention: bounded history, and the failure that reported success.
 *
 * THE BUG THIS FILE EXISTS FOR. The first version named snapshots with `toISOString().replace(/:/g, "-")`, which produces
 * `2026-12-10T00-32-01.064Z` -- the millisecond separator is still a dot. The recogniser used a character class of `[0-9-]`,
 * which cannot match a dot. So `listSnapshots` returned an empty list every time, `planPrune` planned nothing, and the CLI
 * printed `kept: 0` while leaving every snapshot on disk.
 *
 * That is the worst shape a retention bug can take: the command looks like it ran, the policy looks like it was applied, and the
 * only way to notice is to count the files afterwards. Measured before the fix: ten snapshots taken with `--keep 3` left all ten
 * present and reported `kept: 0`. After: three kept, the rest removed.
 *
 * The round-trip test below is the one that catches it, because it feeds `snapshotName`'s output back into the recogniser. A test
 * that only constructed names by hand would have passed.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, readdirSync, symlinkSync, renameSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import { applyPrune, listSnapshots, planPrune, snapshotName, DEFAULT_KEEP, type Snapshot } from "../src/storage/backup-retention.js";

const T0 = Date.parse("2026-12-01T00:00:00.000Z");

/** A snapshot record, as `listSnapshots` would produce. */
const snap = (hoursAgo: number, bytes = 1024): Snapshot => ({
  path: `/tmp/memory.db.${hoursAgo}.bak`,
  takenAt: T0 - hoursAgo * 3600_000,
  bytes,
});

describe("snapshotName and the recogniser agree", () => {
  it("ROUND-TRIPS through a real file", () => {
    // The regression. Hand-written names would pass while the generated format was unrecognisable.
    const dir = mkdtempSync(join(tmpdir(), "bak-round-"));
    try {
      const dbPath = join(dir, "memory.db");
      const takenAt = Date.parse("2026-12-10T00:32:01.064Z");
      const name = snapshotName(dbPath, takenAt);
      writeFileSync(join(dir, name), "x");

      const found = listSnapshots(dbPath);
      assert.equal(found.length, 1, `recognised ${found.length} of 1 snapshot. The name it writes is ${name}`);
      assert.equal(found[0].takenAt, takenAt, "the timestamp did not survive the round trip");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps the millisecond dot, which is what broke the first matcher", () => {
    const name = snapshotName("/x/memory.db", Date.parse("2026-12-10T00:32:01.064Z"));
    assert.ok(name.includes("01.064Z"), `the millisecond separator is not a dot: ${name}`);
  });

  it("orders chronologically when sorted by name", () => {
    // The whole reason for the format. If lexical order and chronological order disagree, a directory listing keeps the wrong
    // backups.
    const names = [3, 1, 2].map((hour) => snapshotName("/x/memory.db", T0 - hour * 3600_000));
    assert.deepEqual([...names].sort(), [3, 2, 1].map((hour) => snapshotName("/x/memory.db", T0 - hour * 3600_000)));
  });
});

describe("listSnapshots", () => {
  it("IGNORES files this module did not create", () => {
    // A user's own files sit next to the database. Deleting one because a policy said "keep 3" would be unforgivable, so the
    // pattern is anchored on both ends and requires the full timestamp.
    const dir = mkdtempSync(join(tmpdir(), "bak-ignore-"));
    try {
      const dbPath = join(dir, "memory.db");
      writeFileSync(join(dir, snapshotName(dbPath, T0)), "x");
      writeFileSync(join(dir, "notes.txt"), "x");
      writeFileSync(join(dir, "memory.db.bak"), "x"); // no timestamp
      writeFileSync(join(dir, "old.memory.db.2026-12-01T00-00-00.000Z.bak"), "x"); // wrong prefix
      writeFileSync(join(dir, "memory.db.2026-12-01T00-00-00.000Z.bak.tmp"), "x"); // wrong suffix
      writeFileSync(join(dir, "memory.db-shm"), "x");

      const found = listSnapshots(dbPath);
      assert.equal(found.length, 1, `recognised ${found.length} files as snapshots: ${JSON.stringify(found.map((s) => s.path))}`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("returns an empty list for a directory that does not exist", () => {
    // A backup must not fail because the listing did.
    assert.deepEqual(listSnapshots("/definitely/not/here/memory.db"), []);
  });

  it("sorts newest first", () => {
    const dir = mkdtempSync(join(tmpdir(), "bak-sort-"));
    try {
      const dbPath = join(dir, "memory.db");
      for (const hour of [5, 1, 3]) writeFileSync(join(dir, snapshotName(dbPath, T0 - hour * 3600_000)), "x");
      const found = listSnapshots(dbPath);
      assert.deepEqual(
        found.map((entry) => entry.takenAt),
        [...found.map((entry) => entry.takenAt)].sort((a, b) => b - a),
        "snapshots are not newest-first",
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("planPrune", () => {
  it("keeps the NEWEST n, not the first n the filesystem returned", () => {
    const snapshots = [snap(1), snap(100), snap(5), snap(50)];
    const plan = planPrune(snapshots, { keep: 2 }, T0);
    assert.deepEqual(
      plan.kept.map((entry) => entry.takenAt),
      [snap(1).takenAt, snap(5).takenAt],
      "the wrong snapshots were kept",
    );
    assert.equal(plan.wouldRemove.length, 2);
  });

  it("REFUSES keep: 0 instead of obeying it", () => {
    // Obeying it would delete every snapshot on the next run -- the one outcome a user cannot recover from.
    const plan = planPrune([snap(1), snap(2)], { keep: 0 }, T0);
    assert.ok(plan.refused !== undefined, "keep: 0 was accepted");
    assert.deepEqual(plan.wouldRemove, [], "a refused policy still planned deletions");
  });

  it("refuses a negative or fractional keep", () => {
    for (const keep of [-1, 1.5, Number.NaN]) {
      assert.ok(planPrune([snap(1)], { keep }, T0).refused !== undefined, `keep ${keep} was accepted`);
    }
  });

  it("drops by age even when under the count", () => {
    // A quiet project would otherwise keep a year-old snapshot forever because it only has three.
    const plan = planPrune([snap(1), snap(500)], { keep: 7, maxAgeMs: 24 * 3600_000 }, T0);
    assert.deepEqual(plan.kept.map((entry) => entry.takenAt), [snap(1).takenAt]);
    assert.equal(plan.wouldRemove.length, 1);
  });

  it("keeps everything when the policy allows", () => {
    const plan = planPrune([snap(1), snap(2)], {}, T0);
    assert.equal(plan.wouldRemove.length, 0);
    assert.equal(plan.kept.length, 2);
    assert.equal(DEFAULT_KEEP, 7, "the documented default changed without the docs changing");
  });
});

describe("applyPrune", () => {
  it("deletes exactly what the plan named, and nothing else", () => {
    const dir = mkdtempSync(join(tmpdir(), "bak-apply-"));
    try {
      const dbPath = join(dir, "memory.db");
      for (const hour of [1, 2, 3]) writeFileSync(join(dir, snapshotName(dbPath, T0 - hour * 3600_000)), "x");
      writeFileSync(join(dir, "notes.txt"), "keep me");

      const plan = planPrune(listSnapshots(dbPath), { keep: 1 }, T0);
      const applied = applyPrune(plan);

      assert.equal(applied.removed.length, 2);
      assert.equal(applied.kept.length, 1);
      const left = readdirSync(dir).sort();
      assert.ok(left.includes("notes.txt"), "a user file was deleted by the retention policy");
      assert.equal(left.filter((name) => name.endsWith(".bak")).length, 1, `wrong number of snapshots left: ${JSON.stringify(left)}`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reports a file it could not delete as KEPT, not as removed", () => {
    // A deletion that failed must not be reported as success, or the next listing disagrees with the report the user was given.
    const plan = planPrune([snap(1), snap(2)], { keep: 1 }, T0);
    // Point the removable entry at a path that cannot exist, so `unlinkSync` throws.
    plan.wouldRemove = [{ path: "/definitely/not/here/gone.bak", takenAt: snap(2).takenAt, bytes: 1 }];
    const applied = applyPrune(plan);
    assert.equal(applied.removed.length, 0);
    assert.equal(applied.kept.length, 2, "the undeletable snapshot was dropped from `kept`, so the report undercounts what exists");
  });
});

it("ignores impossible timestamps and symlinks, including a symlink newer than the real backup", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "bak-links-"));
  try {
    const db = join(dir, "memory.db");
    const valid = join(dir, snapshotName(db, T0));
    writeFileSync(valid, "verified");
    writeFileSync(join(dir, "memory.db.2026-11-31T00-00-00.000Z.bak"), "not ours");
    try { symlinkSync(valid, join(dir, snapshotName(db, T0 + 3600000))); }
    catch (error) {
      if (process.platform !== "win32" || (error as NodeJS.ErrnoException).code !== "EPERM") throw error;
      t.diagnostic("Windows symlinks unavailable; impossible timestamp still covered");
    }
    assert.deepEqual(listSnapshots(db).map((s) => s.path), [valid]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

it("protects the newly verified copy against future filenames and refuses a missing protected snapshot", () => {
  const fresh = snap(0), future = snap(-1), old = snap(1);
  const plan = planPrune([fresh, future, old], { keep: 1 }, T0, fresh.path);
  assert.deepEqual(plan.kept, [fresh, future]);
  assert.deepEqual(plan.wouldRemove, [old]);
  const missing = planPrune([old], { keep: 1 }, T0, fresh.path);
  assert.match(missing.refused!, /not present/);
  assert.deepEqual(missing.wouldRemove, []);
});

it("does not delete stale paths or prune the last surviving backup if its planned survivor vanished", () => {
  const dir = mkdtempSync(join(tmpdir(), "bak-replacement-"));
  try {
    const db = join(dir, "memory.db");
    const newest = join(dir, snapshotName(db, T0));
    const older = join(dir, snapshotName(db, T0 - 1000));
    writeFileSync(newest, "ok"); writeFileSync(older, "ok");
    let plan = planPrune(listSnapshots(db), { keep: 1 }, T0, newest);
    renameSync(older, join(dir,"moved.bak"));
    writeFileSync(older, "replacement");
    assert.equal(applyPrune(plan).removed.length, 0);
    assert.equal(existsSync(older), true);
    plan = planPrune(listSnapshots(db), { keep: 1 }, T0, newest);
    renameSync(newest, join(dir,"newest-moved.bak"));
    assert.equal(applyPrune(plan).removed.length, 0);
    assert.equal(existsSync(older), true);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
