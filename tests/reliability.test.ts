import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, it } from "node:test";

import { checkpointDatabase, copyDatabase, inspectDatabase } from "../src/storage/maintenance.js";
import { databasePath } from "../src/storage/location.js";
import { MemoryService } from "../src/storage/service.js";
import { STORAGE_SCHEMA_VERSION } from "../src/storage/store.js";

const run = promisify(execFile);
const serviceUrl = new URL("../src/storage/service.ts", import.meta.url).href;

describe("storage reliability", () => {
  let dir: string;
  let dbPath: string;
  let service: MemoryService;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "cortexdb-reliability-"));
    dbPath = join(dir, "memory.db");
    service = new MemoryService({ dbPath });
  });

  afterEach(() => {
    service.close();
    rmSync(dir, { recursive: true, force: true });
  });

  function child(source: string, worker = "0") {
    return run(process.execPath, [
      "--import", "tsx", "--input-type=module", "-e",
      `import { MemoryService } from ${JSON.stringify(serviceUrl)};
       const [dbPath, worker] = process.argv.slice(1);
       const service = new MemoryService({ dbPath });
       ${source}`,
      dbPath, worker,
    ], { timeout: 15000 });
  }

  it("deduplicates a retry across competing processes and keeps each distinct write", async () => {
    const add = `
      const replay = service.upsert({ content: "one shared request", request_id: "shared" });
      service.upsert({ content: "writer " + worker, request_id: "writer:" + worker });
      console.log(JSON.stringify(replay.commit));
      service.close();
    `;
    const results = await Promise.all(["1", "2", "3"].map((worker) => child(add, worker)));
    assert.equal(new Set(results.map(({ stdout }) => stdout.trim())).size, 1);
    assert.equal(service.stats().nodes, 4);
    assert.equal(service.stats().commits, 4);
    assert.equal(inspectDatabase(dbPath).ok, true);
    assert.throws(() => service.upsert({ content: "conflicting retry", request_id: "shared" }), /different input/);
  });

  it("keeps retry keys and allocated IDs reserved across rollback", () => {
    const write = { content: "temporary, but its ID remains reserved", request_id: "retry-1" };
    const first = service.upsert(write);
    assert.deepEqual(service.upsert(write), first);
    service.rollback(first.commit.id);
    assert.throws(() => service.upsert(write), /rolled-back write/);
    assert.throws(() => service.upsert({ id: first.node.id, content: "replacement" }), /already allocated/);
    assert.throws(() => service.bulkLoad([{ id: first.node.id, content: "replacement" }]), /already allocated/);
    assert.notEqual(service.upsert({ content: "another fact" }).node.id, first.node.id);
  });

  it("rolls back the audit, FTS and retry key if a process exits mid-write", async () => {
    service.upsert({ id: "old", content: "original statement" });
    await assert.rejects(child(`
      service.store.db.function("abrupt_exit", () => process.exit(19));
      service.store.db.exec("CREATE TEMP TRIGGER crash BEFORE INSERT ON memory_edges BEGIN SELECT abrupt_exit(); END");
      service.upsert({ content: "uncommitted replacement", request_id: "replace", replaces: ["old"] });
    `), { code: 19 });
    assert.equal(service.store.getNode("old")?.invalidated_at, null);
    assert.equal(service.store.ftsSearch("uncommitted").length, 0);
    assert.equal(service.stats().commits, 1);
    assert.equal(inspectDatabase(dbPath).ok, true);
    const committed = service.upsert({ content: "uncommitted replacement", request_id: "replace", replaces: ["old"] });
    assert.deepEqual(committed.superseded, ["old"]);
  });

  it("takes a standalone WAL snapshot and restores a separate copy without overwriting", async () => {
    const current = service.upsert({ content: "committed in WAL", request_id: "first" });
    const snapshot = join(dir, "snapshot.db");
    const restored = join(dir, "restored.db");
    await copyDatabase(dbPath, snapshot);
    service.upsert({ content: "after snapshot" });
    await copyDatabase(snapshot, restored);
    await assert.rejects(copyDatabase(snapshot, restored), /already exists/);
    await assert.rejects(copyDatabase(snapshot, dbPath), /already exists/);
    assert.equal(existsSync(snapshot + "-wal"), false);
    assert.equal(inspectDatabase(restored).ok, true);
    const wal = checkpointDatabase(dbPath);
    assert.equal(wal.busy, 0);
    assert.ok(wal.log >= wal.checkpointed && wal.checkpointed >= 0);
    if (process.platform !== "win32") {
      assert.equal(statSync(dbPath).mode & 0o077, 0);
      assert.equal(statSync(snapshot).mode & 0o077, 0);
    }
    const copy = new MemoryService({ dbPath: restored });
    try {
      assert.equal(copy.stats().nodes, 1);
      assert.deepEqual(copy.upsert({ content: "committed in WAL", request_id: "first" }), current);
    } finally {
      copy.close();
    }
  });

  it("reports inconsistent audit or FTS entries and refuses to publish a damaged snapshot", async () => {
    const result = service.upsert({ content: "index consistency" });
    service.store.db.prepare("DELETE FROM memory_fts WHERE id = ?").run(result.node.id);
    service.store.db.prepare("UPDATE commit_ops SET seq = 4 WHERE commit_id = ?").run(result.commit.id);
    const status = inspectDatabase(dbPath);
    assert.equal(status.ok, false);
    assert.ok(status.issues.some((issue) => issue.includes("FTS")));
    assert.ok(status.issues.some((issue) => issue.includes("sequence")));
    const snapshot = join(dir, "should-not-exist.db");
    await assert.rejects(copyDatabase(dbPath, snapshot), /integrity checks/);
    assert.equal(existsSync(snapshot), false);
  });

  it("migrates unversioned V2 history and refuses schema versions it cannot read", () => {
    const first = service.upsert({ id: "historic", content: "previous version" });
    service.rollback(first.commit.id);
    service.store.db.exec(`
      DROP TRIGGER reserve_memory_id;
      DROP TABLE memory_write_requests;
      DROP TABLE memory_ids;
      PRAGMA user_version = 0;
    `);
    service.close();
    service = new MemoryService({ dbPath });
    assert.equal(inspectDatabase(dbPath).schemaVersion, STORAGE_SCHEMA_VERSION);
    assert.throws(() => service.upsert({ id: "historic", content: "new content" }), /already allocated/);
    service.store.db.pragma(`user_version = ${STORAGE_SCHEMA_VERSION + 1}`);
    assert.throws(() => new MemoryService({ dbPath }), /newer than this CortexDB/);
  });

  it("opens an existing database with SQLite read-only enforcement", () => {
    service.upsert({ content: "visible in the read-only connection" });
    const reader = new MemoryService({ dbPath, readonly: true });
    try {
      assert.equal(reader.stats().nodes, 1);
      assert.throws(() => reader.upsert({ content: "blocked" }), /readonly/);
      assert.equal(service.stats().nodes, 1);
    } finally {
      reader.close();
    }
  });
});

it("derives separate project files and rejects namespace traversal", () => {
  const alpha = databasePath("default.db", { CORTEXDB_NAMESPACE: "alpha" });
  const beta = databasePath("default.db", { CORTEXDB_NAMESPACE: "beta" });
  assert.notEqual(alpha, beta);
  assert.ok(alpha.endsWith(join("projects", "ns-alpha", "memory.db")));
  assert.throws(() => databasePath("default.db", { CORTEXDB_NAMESPACE: "../alpha" }), /CORTEXDB_NAMESPACE/);
  assert.equal(databasePath("default.db", { CORTEXDB_PATH: "explicit.db", CORTEXDB_NAMESPACE: "alpha" }), "explicit.db");
});
