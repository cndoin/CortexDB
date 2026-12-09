/**
 * Database inspection, checkpointing and snapshot publication (module 01, module 18).
 *
 * WHY THESE EXIST SEPARATELY FROM `reliability.test.ts`. That file proves the happy path: a snapshot is
 * taken, restored, and a second copy to the same destination is refused. What it cannot reach are the paths
 * where the FILE SYSTEM is wrong -- a destination inside a directory that cannot be stat'd, a source that is
 * not a database, a schema that is missing a table. Those are the paths a user hits when a disk fills or a
 * backup lands on a network share, and they were the uncovered branches.
 *
 * Each test names the failure it induces, because "increases coverage" is not a reason to keep a test.
 */

import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, existsSync, chmodSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import Database from "better-sqlite3";
import { checkpointDatabase, copyDatabase, inspectDatabase } from "../src/storage/maintenance.js";
import { MemoryService } from "../src/storage/service.js";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "cortexdb-maint-"));
});

afterEach(() => {
  try {
    chmodSync(dir, 0o755);
  } catch {
    // Restoring permissions may fail on a directory the test deliberately locked; nothing to do.
  }
  rmSync(dir, { recursive: true, force: true });
});

describe("inspectDatabase refuses to bless a damaged file", () => {
  it("reports a schema that is missing required tables", () => {
    // A database that opens cleanly and passes `integrity_check` but is not a CortexDB store. Without this
    // check, restoring from the wrong file would look successful and then fail on the first query.
    const path = join(dir, "foreign.db");
    const db = new Database(path);
    db.exec("CREATE TABLE unrelated (id INTEGER PRIMARY KEY)");
    db.close();

    const report = inspectDatabase(path);
    assert.equal(report.ok, false);
    assert.ok(
      report.issues.some((issue) => issue.includes("missing required tables")),
      `expected a missing-table issue, got: ${report.issues.join("; ")}`,
    );
  });

  it("reports a memory with no full-text entry", () => {
    // The failure that makes search silently incomplete: the row exists, the index does not have it, and every
    // query that should have returned it comes back short with no error.
    const path = join(dir, "no-fts.db");
    const service = new MemoryService({ dbPath: path });
    service.upsert({ id: "mem_a", content: "a fact that should be searchable" });
    service.close();

    const db = new Database(path);
    db.prepare("DELETE FROM memory_fts WHERE id = ?").run("mem_a");
    db.close();

    const report = inspectDatabase(path);
    assert.equal(report.ok, false);
    assert.ok(
      report.issues.some((issue) => issue.includes("missing or duplicate FTS")),
      `expected an FTS issue, got: ${report.issues.join("; ")}`,
    );
  });

  it("reports an orphaned full-text entry", () => {
    // The mirror of the previous case: the index points at a row that does not exist, so search returns an id
    // that cannot be loaded.
    const path = join(dir, "orphan.db");
    const service = new MemoryService({ dbPath: path });
    service.upsert({ id: "mem_b", content: "a fact" });
    service.close();

    const db = new Database(path);
    db.prepare("INSERT INTO memory_fts (id, content) VALUES (?, ?)").run("mem_ghost", "not a real fact");
    db.close();

    const report = inspectDatabase(path);
    assert.equal(report.ok, false);
    assert.ok(report.issues.some((issue) => issue.includes("orphaned")));
  });

  it("reports a broken commit parent chain", () => {
    // Rollback walks this chain. A gap means a rollback target is unreachable, and the store cannot say which
    // commit produced a given state.
    const path = join(dir, "chain.db");
    const service = new MemoryService({ dbPath: path });
    service.upsert({ id: "mem_c", content: "first" });
    service.upsert({ id: "mem_d", content: "second" });
    service.close();

    const db = new Database(path);
    // The foreign key blocks the corruption through a normal UPDATE, so it is disabled for this write -- which
    // is what a torn or partially-repaired file looks like on disk, and exactly the state the check must catch.
    db.pragma("foreign_keys = OFF");
    db.prepare("UPDATE memory_commits SET parent_id = 999 WHERE id = 2").run();
    db.close();

    const report = inspectDatabase(path);
    assert.equal(report.ok, false);
    assert.ok(report.issues.some((issue) => issue.includes("parent chain")));
  });

  it("reports an inconsistent operation sequence", () => {
    // `seq` is what makes a diff ordered. A gap or a duplicate means the diff renders in the wrong order or
    // repeats an operation, and a rollback replays it wrongly.
    const path = join(dir, "seq.db");
    const service = new MemoryService({ dbPath: path });
    service.upsert({ id: "mem_e", content: "a fact" });
    service.close();

    const db = new Database(path);
    db.prepare("UPDATE commit_ops SET seq = 5 WHERE seq = 0").run();
    db.close();

    const report = inspectDatabase(path);
    assert.equal(report.ok, false);
    assert.ok(report.issues.some((issue) => issue.includes("sequence is inconsistent")));
  });

  it("reports invalid JSON in the audit ledger", () => {
    // The ledger is parsed to produce a diff. Invalid JSON there means the diff for that commit cannot be
    // produced at all, so it must be reported rather than thrown on later.
    const path = join(dir, "json.db");
    const service = new MemoryService({ dbPath: path });
    service.upsert({ id: "mem_f", content: "a fact" });
    service.close();

    const db = new Database(path);
    db.prepare("UPDATE commit_ops SET after_json = ? WHERE seq = 0").run("{not json");
    db.close();

    const report = inspectDatabase(path);
    assert.equal(report.ok, false);
    assert.ok(report.issues.some((issue) => issue.includes("invalid JSON")));
  });

  it("returns ok for a healthy store", () => {
    // The control. A checker that always reports a problem is as useless as one that never does, so the
    // negative case has to be asserted alongside all the positive ones above.
    const path = join(dir, "healthy.db");
    const service = new MemoryService({ dbPath: path });
    service.upsert({ id: "mem_g", content: "a healthy fact" });
    service.close();

    const report = inspectDatabase(path);
    assert.equal(report.ok, true, `expected a clean report, got: ${report.issues.join("; ")}`);
    assert.deepEqual(report.issues, []);
    assert.ok(report.schemaVersion >= 1);
  });

  it("refuses a path that is not a database rather than creating one", () => {
    // `fileMustExist` matters: without it, inspecting a typo'd path would CREATE an empty database and report
    // it as damaged, which is a confusing answer to "is my backup good".
    const path = join(dir, "typo.db");
    assert.throws(() => inspectDatabase(path));
    assert.equal(existsSync(path), false, "inspection must not create the file it was asked to inspect");
  });
});

describe("checkpointDatabase", () => {
  it("reports the checkpoint status and leaves the file readable", () => {
    const path = join(dir, "ckpt.db");
    const service = new MemoryService({ dbPath: path });
    for (let i = 0; i < 20; i++) service.upsert({ id: `mem_${i}`, content: `fact number ${i}` });
    service.close();

    const status = checkpointDatabase(path);
    assert.equal(typeof status.checkpointed, "number");
    assert.equal(typeof status.log, "number");
    assert.equal(typeof status.busy, "number");

    // The point of a checkpoint is that the main file becomes self-contained; a subsequent read must still work.
    const report = inspectDatabase(path);
    assert.equal(report.ok, true);
  });

  it("refuses a path that is not a database", () => {
    assert.throws(() => checkpointDatabase(join(dir, "absent.db")));
  });
});

describe("copyDatabase publishes only a complete snapshot", () => {
  it("writes the snapshot and a reader can open it", async () => {
    const source = join(dir, "source.db");
    const service = new MemoryService({ dbPath: source });
    service.upsert({ id: "mem_keep", content: "the fact that must survive the snapshot" });
    service.close();

    const destination = join(dir, "snapshot.db");
    await copyDatabase(source, destination);

    assert.equal(existsSync(destination), true);
    const report = inspectDatabase(destination);
    assert.equal(report.ok, true);
  });

  it("refuses a source that is not a valid database", async () => {
    // A snapshot of a corrupt file is worse than no snapshot: it looks like a backup. The integrity check has
    // to happen before publication, not after.
    const source = join(dir, "prose.db");
    writeFileSync(source, "this is not a database, it is text");
    // MEASURED: the rejection comes from SQLite refusing to open the file ("file is not a database"), before
    // copyDatabase reaches its own integrity check. Both are correct refusals and both must fail the copy --
    // the assertion covers either, because pinning the exact origin would make the test break on a SQLite
    // message change while the behaviour stayed right.
    await assert.rejects(
      copyDatabase(source, join(dir, "out.db")),
      /integrity|not a database/i,
    );
  });

  it("leaves no partial file behind when the source is rejected", async () => {
    // The staging-directory design exists so a failed copy cannot leave a half-written destination that a user
    // might later restore from.
    const source = join(dir, "bad.db");
    writeFileSync(source, "not a database");
    const destination = join(dir, "should-not-exist.db");

    await assert.rejects(copyDatabase(source, destination));
    assert.equal(existsSync(destination), false, "a rejected copy must not publish a destination");
  });

  it("refuses a destination whose directory does not exist", async () => {
    const source = join(dir, "src2.db");
    const service = new MemoryService({ dbPath: source });
    service.upsert({ id: "mem_x", content: "a fact" });
    service.close();

    await assert.rejects(copyDatabase(source, join(dir, "no-such-dir", "out.db")));
  });

  it("refuses to overwrite a WAL sidecar even when the main file is absent", async () => {
    // The subtle case: the destination itself does not exist, but a stale `-wal` does. Publishing over it would
    // attach an old write-ahead log to a new snapshot, and SQLite would replay it into the wrong database.
    const source = join(dir, "src3.db");
    const service = new MemoryService({ dbPath: source });
    service.upsert({ id: "mem_y", content: "a fact" });
    service.close();

    const destination = join(dir, "target.db");
    writeFileSync(`${destination}-wal`, "stale wal bytes");

    await assert.rejects(copyDatabase(source, destination), /already exists/);
  });

  it("refuses to overwrite a directory at the destination path", async () => {
    // A directory at the destination is not ENOENT, so it must surface as the destination-exists error rather
    // than as an EISDIR from a later step. This is the branch the `requireAbsent` rethrow exists for.
    const source = join(dir, "src4.db");
    const service = new MemoryService({ dbPath: source });
    service.upsert({ id: "mem_z", content: "a fact" });
    service.close();

    const destination = join(dir, "occupied");
    mkdirSync(destination);

    await assert.rejects(copyDatabase(source, destination), /already exists/);
  });
});
