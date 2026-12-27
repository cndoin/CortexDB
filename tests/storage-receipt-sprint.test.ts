import { it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { MemoryService } from "../src/storage/service.js";
import { inspectDatabase } from "../src/storage/maintenance.js";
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
    assert.equal(inspectDatabase(source).ok, true);
    for (const corrupt of ["{not json", "null", "[]", "{}",
      '{"superseded":null,"edges":"not a count"}', '{"superseded":[3],"edges":0}',
      '{"superseded":[],"edges":-1}', '{"superseded":[],"edges":0.5}']) {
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
