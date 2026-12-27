import { it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { MemoryService } from "../src/storage/service.js";
import { copyDatabase, inspectDatabase } from "../src/storage/maintenance.js";
import { ERASED_WRITE_FINGERPRINT } from "../src/storage/erase.js";
import { validWriteReceipt } from "../src/storage/store.js";

const cli = (...args: string[]) => spawnSync(process.execPath, ["--import", "tsx", "src/cli-entry.ts", ...args],
  { encoding: "utf8", timeout: 30_000 });

it("rejects malformed idempotency receipts rather than returning wrongly typed replays or publishing backups", () => {
  const dir = mkdtempSync(join(tmpdir(), "cortex-receipt-"));
  const source = join(dir, "source.db");
  const backup = join(dir, "backup.db");
  const service = new MemoryService({ dbPath: source });
  try {
    service.upsert({ id: "previous", content: "synthetic previous" });
    const input = { id: "next", content: "synthetic replacement", replaces: ["previous"], request_id: "one" };
    const original = service.upsert(input);
    assert.deepEqual(original.superseded, ["previous"]);
    assert.deepEqual(service.upsert(input), original);
    const persisted = service.store.writeRequest("one")!.result_json;
    assert.equal(validWriteReceipt(persisted), true);
    // Optional outcomes are additive: legacy absence stays valid, and the
    // lenient repeated-target case may mix a historical link and supersession.
    assert.equal(validWriteReceipt(JSON.stringify({
      superseded: ["previous"], edges: 0, replacement_outcomes: [
        { id: "previous", status: "superseded" },
        { id: "previous", status: "historical_link" },
        { id: "missing", status: "not_found" },
      ],
    })), true);
    assert.equal(inspectDatabase(source).ok, true);
    for (const corrupt of ["{not json", "null", "[]", "{}",
      '{"superseded":null,"edges":"not a count"}', '{"superseded":[3],"edges":0}',
      '{"superseded":[],"edges":-1}', '{"superseded":[],"edges":0.5}',
      '{"superseded":["previous"],"edges":0,"replacement_outcomes":null}',
      '{"superseded":["previous"],"edges":0,"replacement_outcomes":[]}',
      '{"superseded":["previous"],"edges":0,"replacement_outcomes":[{"id":3,"status":"superseded"}]}',
      '{"superseded":["previous"],"edges":0,"replacement_outcomes":[{"id":"previous","status":"wrong"}]}',
      '{"superseded":["previous"],"edges":0,"replacement_outcomes":[{"id":"wrong","status":"superseded"}]}',
      '{"superseded":["previous"],"edges":0,"replacement_outcomes":[{"id":"previous","status":"historical_link"}]}']) {
      service.store.db.prepare("UPDATE memory_write_requests SET result_json=? WHERE request_id=?").run(corrupt, "one");
      assert.throws(() => service.upsert(input), /Stored idempotent write receipt is invalid/);
      assert.equal(service.stats().nodes, 2);
      assert.equal(service.stats().commits, 2);
      assert.match(inspectDatabase(source).issues.join("; "), /Idempotent write receipt is invalid/);
    }
    const check = cli("db-check", "--db", source);
    assert.equal(check.status, 1, check.stderr || check.stdout);
    assert.match(check.stdout, /Idempotent write receipt is invalid/);
    const failed = cli("db-backup", backup, "--db", source);
    assert.equal(failed.status, 1, failed.stderr || failed.stdout);
    assert.equal(existsSync(backup), false);
    assert.throws(() => service.store.saveWriteRequest("bad", "ignored", original.commit.id, "{}"), /Invalid idempotent write receipt/);
    service.store.db.prepare("UPDATE memory_write_requests SET result_json=? WHERE request_id=?").run(persisted, "one");
    assert.deepEqual(service.upsert(input), original);
    assert.equal(cli("db-backup", backup, "--db", source).status, 0);
    const copied = new MemoryService({ dbPath: backup });
    try { assert.deepEqual(copied.upsert(input), original); } finally { copied.close(); }
  } finally {
    service.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

it("refuses a receipt detached from its originating node write, including valid JSON with a wrong commit identity", () => {
  const dir = mkdtempSync(join(tmpdir(), "cortex-receipt-origin-"));
  const source = join(dir, "source.db");
  const service = new MemoryService({ dbPath: source });
  try {
    const input = { id: "synthetic", content: "original synthetic", request_id: "once" };
    const write = service.upsert(input);
    const db = service.store.db;
    const after = String(db.prepare("SELECT after_json FROM commit_ops WHERE commit_id=? AND seq=0").pluck().get(write.commit.id));
    db.prepare("UPDATE commit_ops SET after_json=? WHERE commit_id=? AND seq=0").run(JSON.stringify({ ...JSON.parse(after), created_commit: 999 }), write.commit.id);
    assert.throws(() => service.upsert(input), /Stored idempotent write receipt is invalid/);
    assert.match(inspectDatabase(source).issues.join("; "), /Idempotent write receipt is invalid/);
    for (const partial of [{ id: "wrong" }, { content: 123 }, { content: null }]) {
      db.prepare("UPDATE commit_ops SET after_json=? WHERE commit_id=? AND seq=0")
        .run(JSON.stringify({ ...JSON.parse(after), ...partial }), write.commit.id);
      assert.throws(() => service.upsert(input), /Stored idempotent write receipt is invalid/);
      assert.match(inspectDatabase(source).issues.join("; "), /Idempotent write receipt is invalid/);
    }
    // An arbitrary well-typed alternate text cannot be detected by a schema-
    // only offline check, but an actual retry has the sanitized original input.
    db.prepare("UPDATE commit_ops SET after_json=? WHERE commit_id=? AND seq=0")
      .run(JSON.stringify({ ...JSON.parse(after), content: "plausible but false" }), write.commit.id);
    assert.throws(() => service.upsert(input), /Stored idempotent write receipt is invalid/);
    db.prepare("UPDATE commit_ops SET after_json=? WHERE commit_id=? AND seq=0").run(after, write.commit.id);
    assert.deepEqual(service.upsert(input), write);
    const unrelated = service.bulkLoad([{ id: "other", content: "unrelated synthetic" }]);
    assert.equal(unrelated, 1);
    const latest = service.log(1)[0].id;
    db.prepare("UPDATE memory_write_requests SET commit_id=? WHERE request_id=?").run(latest, "once");
    assert.throws(() => service.upsert(input), /Stored idempotent write receipt is invalid/);
    assert.match(inspectDatabase(source).issues.join("; "), /Idempotent write receipt is invalid/);
    db.prepare("UPDATE memory_write_requests SET commit_id=? WHERE request_id=?").run(write.commit.id, "once");
    db.prepare("DELETE FROM commit_ops WHERE commit_id=?").run(write.commit.id);
    assert.throws(() => service.upsert(input), /Stored idempotent write receipt is invalid/);
    assert.match(inspectDatabase(source).issues.join("; "), /Idempotent write receipt is invalid/);
    assert.equal(service.stats().nodes, 2);
    assert.equal(service.stats().commits, 2);
    assert.equal(cli("db-backup", join(dir,"bad.db"), "--db", source).status, 1);
    assert.equal(existsSync(join(dir,"bad.db")), false);
  } finally { service.close(); rmSync(dir,{recursive:true,force:true}); }
});

it("refuses a malformed receipt fingerprint instead of blessing a broken retry or backup", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cortex-receipt-fingerprint-"));
  const source = join(dir, "source.db"), backup = join(dir, "backup.db");
  const service = new MemoryService({ dbPath: source });
  try {
    const input = { id: "synthetic", content: "synthetic receipt fact", request_id: "once" };
    const written = service.upsert(input);
    const original = service.store.writeRequest("once")!;
    const mutate = service.store.db.prepare("UPDATE memory_write_requests SET fingerprint=? WHERE request_id='once'");
    for (const corrupt of [ERASED_WRITE_FINGERPRINT, "invalid-shape", "a".repeat(64) + "\n",
      "G".repeat(64), Buffer.from("a".repeat(64))]) {
      mutate.run(corrupt);
      assert.throws(() => service.upsert(input), /Stored idempotent write receipt is invalid/);
      assert.equal(service.stats().commits, 1);
      assert.equal(inspectDatabase(source).ok, false);
      assert.match(inspectDatabase(source).issues.join("; "), /receipt fingerprint is invalid/);
      await assert.rejects(copyDatabase(source, backup), /receipt fingerprint is invalid/);
      assert.equal(existsSync(backup), false);
    }
    const checked = cli("db-check", "--db", source);
    assert.equal(checked.status, 1, checked.stderr || checked.stdout);
    assert.match(checked.stdout, /receipt fingerprint is invalid/);
    assert.throws(() => service.store.saveWriteRequest("bad", ERASED_WRITE_FINGERPRINT,
      written.commit.id, original.result_json), /Invalid idempotent write receipt/);
    mutate.run(original.fingerprint);
    assert.deepEqual(service.upsert(input), written);
    assert.equal(inspectDatabase(source).ok, true);
    await copyDatabase(source, backup);
    assert.equal(inspectDatabase(backup).ok, true);
  } finally { service.close(); rmSync(dir, { recursive: true, force: true }); }
});
