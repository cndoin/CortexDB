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

it("rejects missing update images before rollback preview or backup, without deleting current memory", async () => {
  const dir = fixture();
  try {
    const path = join(dir, "source.db");
    const service = new MemoryService({ dbPath: path });
    try {
      service.upsert({ id: "one", content: "original" });
      const update = service.upsert({ id: "one", content: "new value" });
      const later = service.upsert({ id: "two", content: "unrelated" });
      const db = service.store.db;
      const oldImage = db.prepare("SELECT before_json FROM commit_ops WHERE commit_id=? AND target_id='one'").pluck().get(update.commit.id);
      db.prepare("UPDATE commit_ops SET before_json=NULL WHERE commit_id=? AND target_id='one'").run(update.commit.id);
      assert.throws(() => service.store.rollbackCandidates(update.commit.id), /invalid rollback operation image/);
      assert.throws(() => service.rollback(update.commit.id), /invalid rollback operation image/);
      assert.equal(service.store.getNode("one")?.content, "new value");
      assert.equal(service.store.getNode("two")?.content, "unrelated");
      assert.equal(service.log(10).find((entry) => entry.id === later.commit.id)?.reverted, 0);
      assert.match(inspectDatabase(path).issues.join("; "), /rollback image is inconsistent/);
      const check = cli("db-check", "--db", path);
      assert.equal(check.status, 1);
      assert.match(check.stdout, /rollback image is inconsistent/);
      const backup = cli("db-backup", join(dir, "bad.db"), "--db", path);
      assert.equal(backup.status, 1);
      assert.equal(existsSync(join(dir, "bad.db")), false);
      const wrongTarget = { ...JSON.parse(String(oldImage)), id: "two" };
      db.prepare("UPDATE commit_ops SET before_json=? WHERE commit_id=? AND target_id='one'").run(JSON.stringify(wrongTarget), update.commit.id);
      assert.throws(() => service.rollback(update.commit.id), /invalid rollback operation image/);
      assert.equal(service.store.getNode("two")?.content, "unrelated");
      db.prepare("UPDATE commit_ops SET before_json=? WHERE commit_id=? AND target_id='one'").run('{"id":"one"}', update.commit.id);
      assert.throws(() => service.rollback(update.commit.id), /invalid rollback operation image/);
      assert.match(inspectDatabase(path).issues.join("; "), /rollback image is inconsistent/);
      db.prepare("UPDATE commit_ops SET before_json=? WHERE commit_id=? AND target_id='one'").run(oldImage, update.commit.id);
      assert.equal(inspectDatabase(path).ok, true);
      assert.equal(service.rollback(update.commit.id).undone, 2);
      assert.equal(service.store.getNode("one")?.content, "original");
      assert.equal(service.store.getNode("two"), undefined);
    } finally { service.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

it("preserves a newly verified rotating snapshot when future-dated filenames exist", () => {
  const dir = fixture();
  try {
    const path = join(dir, "source.db");
    const service = new MemoryService({ dbPath: path });
    service.upsert({ id: "one", content: "verified snapshot content" });
    service.close();
    // Date intentionally far in future: a clock-corrected process must not prune its new checked copy.
    const future = path + ".2099-12-01T00-00-00.000Z.bak";
    const db = new Database(future); db.exec("CREATE TABLE not_a_backup(id INTEGER)"); db.close();
    const run = cli("db-backup", "--db", path, "--keep", "1");
    assert.equal(run.status, 0, run.stderr || run.stdout);
    const output = JSON.parse(run.stdout);
    assert.equal(output.kept, 2);
    assert.equal(existsSync(future), true);
    assert.notEqual(output.snapshot, future);
    assert.equal(inspectDatabase(output.snapshot).ok, true);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

it("does not bless a current database with unsupported rollback metadata", () => {
  const dir = fixture();
  try {
    const path = join(dir, "source.db");
    const service = new MemoryService({ dbPath: path });
    try {
      const row = service.upsert({ content: "synthetic" });
      service.store.db.prepare("UPDATE memory_commits SET rollback_format=99 WHERE id=?").run(row.commit.id);
      assert.match(inspectDatabase(path).issues.join("; "), /rollback format or state is invalid/);
      assert.throws(() => service.rollback(row.commit.id), /unsupported rollback format or state/);
      assert.equal(service.stats().nodes, 1);
      service.store.db.prepare("UPDATE memory_commits SET rollback_format=2 WHERE id=?").run(row.commit.id);
      service.store.db.exec("ALTER TABLE memory_commits DROP COLUMN rollback_format");
      assert.match(inspectDatabase(path).issues.join("; "), /rollback metadata is missing/);
    } finally { service.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

it("privacy-erased before-images remain healthy audit tombstones but cannot be restored", async () => {
  const dir = fixture();
  try {
    const path = join(dir, "source.db");
    const service = new MemoryService({ dbPath: path });
    try {
      service.upsert({ id: "erased", content: "original synthetic" });
      const changed = service.upsert({ id: "erased", content: "updated synthetic" });
      const { eraseFacts } = await import("../src/storage/erase.js");
      eraseFacts(service.store.db, [{ id: "erased" }], { now: Date.now() });
      assert.equal(inspectDatabase(path).ok, true);
      assert.throws(() => service.store.rollbackCandidates(changed.commit.id), /erased history/);
      assert.equal(service.store.getNode("erased"), undefined);
      await copyDatabase(path, join(dir,"erased-backup.db"));
      assert.equal(inspectDatabase(join(dir,"erased-backup.db")).ok, true);
    } finally { service.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

it("blocks a backup if an erased ID has been reintroduced as a live row", async () => {
  const dir = fixture();
  try {
    const path = join(dir, "source.db");
    const service = new MemoryService({ dbPath: path });
    try {
      const write = service.upsert({ id: "erased", content: "synthetic private text", request_id: "once" });
      const previous = service.store.getNode("erased")!;
      const { eraseFacts } = await import("../src/storage/erase.js");
      eraseFacts(service.store.db, [{ id: "erased" }], { now: Date.now() });
      assert.equal(inspectDatabase(path).ok, true);
      // Simulate corruption by bypassing the supported service's ID-reservation guard.
      service.store.upsertNode({ ...previous, created_commit: write.commit.id });
      assert.match(inspectDatabase(path).issues.join("; "), /erased memory ID has a live row/);
      const output = join(dir, "bad.db");
      await assert.rejects(copyDatabase(path, output), /erased memory ID has a live row/);
      assert.equal(existsSync(output), false);
    } finally { service.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

it("does not invent previous node text from the current row, and preserves legitimate redacted after-images", async () => {
  const dir = fixture();
  try {
    const path = join(dir, "source.db"), rejected = join(dir, "rejected.db");
    const service = new MemoryService({ dbPath: path, redactLedgerContent: true, fullTextIndex: false });
    try {
      const initial = service.upsert({ id: "text", content: "synthetic original value" });
      const changed = service.upsert({ id: "text", content: "synthetic replacement value" });
      const later = service.upsert({ id: "later", content: "must not be reverted on refusal" });
      const db = service.store.db;
      const op = db.prepare("SELECT before_json,after_json FROM commit_ops WHERE commit_id=? AND seq=0")
        .get(changed.commit.id) as { before_json: string; after_json: string };
      assert.equal(JSON.parse(op.before_json).content, initial.node.content);
      assert.equal(Object.hasOwn(JSON.parse(op.after_json), "content"), false);
      assert.equal(inspectDatabase(path).ok, true);

      // Only the prior content is missing. Everything else (incl. prior
      // created_commit/validity and valid redacted after-image) is intact.
      const missingText = JSON.parse(op.before_json);
      delete missingText.content;
      db.prepare("UPDATE commit_ops SET before_json=? WHERE commit_id=? AND seq=0")
        .run(JSON.stringify(missingText), changed.commit.id);
      assert.equal(inspectDatabase(path).ok, false);
      assert.match(inspectDatabase(path).issues.join("; "), /rollback image is inconsistent/);
      assert.throws(() => service.store.rollbackCandidates(changed.commit.id), /invalid rollback operation image/);
      assert.throws(() => service.rollback(changed.commit.id), /invalid rollback operation image/);
      assert.equal(service.store.getNode("text")?.content, changed.node.content);
      assert.equal(service.store.getNode("text")?.created_commit, changed.commit.id);
      assert.equal(service.store.getNode("later")?.content, later.node.content);
      assert.equal(service.log(10).find(e => e.id === later.commit.id)?.reverted, 0);
      assert.equal(cli("db-backup", rejected, "--db", path).status, 1);
      assert.equal(existsSync(rejected), false);

      // Format-1 stores remain structurally readable / backupable, but old
      // incomplete content cannot support exact undo. No newer edit is lost.
      db.prepare("UPDATE memory_commits SET rollback_format=1 WHERE id=?").run(changed.commit.id);
      assert.equal(inspectDatabase(path).ok, true);
      assert.throws(() => service.store.rollbackCandidates(changed.commit.id), /incomplete legacy before-image/);
      assert.throws(() => service.rollback(changed.commit.id), /incomplete legacy before-image/);
      assert.equal(service.store.getNode("text")?.content, changed.node.content);
      assert.equal(service.store.getNode("later")?.content, later.node.content);
      assert.equal(service.log(10).find(e => e.id === later.commit.id)?.reverted, 0);

      // A genuine complete prior image works for old format and a redacted
      // after-image. This is an exact restoration, not a forced refusal.
      db.prepare("UPDATE commit_ops SET before_json=? WHERE commit_id=? AND seq=0")
        .run(op.before_json, changed.commit.id);
      assert.equal(service.rollback(changed.commit.id).undone, 2);
      assert.equal(service.store.getNode("text")?.content, initial.node.content);
      assert.equal(service.store.getNode("text")?.created_commit, initial.commit.id);
      assert.equal(service.store.getNode("later"), undefined);
      assert.equal(inspectDatabase(path).ok, true);
    } finally { service.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
