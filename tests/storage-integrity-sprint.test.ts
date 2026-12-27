import { it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import Database from "better-sqlite3";
import { MemoryService } from "../src/storage/service.js";
import { inspectDatabase, copyDatabase } from "../src/storage/maintenance.js";
import { STORAGE_SCHEMA_VERSION } from "../src/storage/store.js";

const fixture = () => mkdtempSync(join(tmpdir(), "cortex-integrity-"));
function cli(...args: string[]) {
  return spawnSync(process.execPath, ["--import", "tsx", "src/cli-entry.ts", ...args], {
    encoding: "utf8", timeout: 30_000,
  });
}

it("db-check and db-backup refuse a current schema missing its retry ledger", async () => {
  const dir = fixture();
  try {
    const path = join(dir, "source.db");
    const service = new MemoryService({ dbPath: path });
    service.upsert({ id: "keep", content: "synthetic retained fact", request_id: "once" });
    service.close();
    const good = join(dir, "healthy.db");
    await copyDatabase(path, good);
    assert.equal(cli("db-check", "--db", good).status, 0);
    const db = new Database(path);
    db.exec("DROP TABLE memory_write_requests");
    db.close();
    const check = cli("db-check", "--db", path);
    assert.equal(check.status, 1, check.stderr || check.stdout);
    assert.match(check.stdout, /missing required table memory_write_requests/);
    const destination = join(dir, "broken.db");
    const backup = cli("db-backup", destination, "--db", path);
    assert.equal(backup.status, 1, backup.stderr || backup.stdout);
    assert.match(backup.stderr, /missing required table memory_write_requests/);
    assert.equal(existsSync(destination), false);
    assert.equal(inspectDatabase(good).ok, true);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

it("db-check detects missing reservation machinery and incomplete live or reverted ID history", () => {
  const dir = fixture();
  try {
    const path = join(dir, "source.db");
    const service = new MemoryService({ dbPath: path, fullTextIndex: false });
    service.upsert({ id: "live", content: "synthetic live fact" });
    const removed = service.upsert({ id: "removed", content: "synthetic reverted fact" });
    service.rollback(removed.commit.id);
    service.close();
    assert.equal(inspectDatabase(path).ok, true);
    const db = new Database(path);
    try {
      db.prepare("DELETE FROM memory_ids WHERE id=?").run("removed");
      assert.match(inspectDatabase(path).issues.join("; "), /reservation ledger is incomplete/);
      db.prepare("INSERT INTO memory_ids(id) VALUES (?)").run("removed");
      db.prepare("DELETE FROM memory_ids WHERE id=?").run("live");
      assert.match(inspectDatabase(path).issues.join("; "), /reservation ledger is incomplete/);
      db.prepare("INSERT INTO memory_ids(id) VALUES (?)").run("live");
      db.exec("DROP TRIGGER reserve_memory_id");
      assert.match(inspectDatabase(path).issues.join("; "), /missing the memory ID reservation trigger/);
    } finally { db.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

it("db-check does not bless a database written by an unsupported future schema", () => {
  const dir = fixture();
  try {
    const path = join(dir, "future.db");
    const service = new MemoryService({ dbPath: path });
    service.store.db.pragma(`user_version = ${STORAGE_SCHEMA_VERSION + 1}`);
    service.close();
    assert.match(inspectDatabase(path).issues.join("; "), /newer than this version supports/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
