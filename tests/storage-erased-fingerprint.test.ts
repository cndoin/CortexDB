import assert from "node:assert/strict";
import { it } from "node:test";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { MemoryService } from "../src/storage/service.js";
import { ERASED_WRITE_FINGERPRINT, eraseFacts, readErasedIds } from "../src/storage/erase.js";
import { copyDatabase, inspectDatabase } from "../src/storage/maintenance.js";

const input = { id: "synthetic-erased", content: "synthetic note value 42", request_id: "erased-key" };
const untouched = { id: "untouched", content: "independent synthetic note", request_id: "untouched-key" };
function fingerprint(service: MemoryService, requestId: string): string {
  return String(service.store.db.prepare("SELECT fingerprint FROM memory_write_requests WHERE request_id=?").pluck().get(requestId));
}
function guess(content: string): string {
  return createHash("sha256").update(JSON.stringify([
    input.id, content, "AI_INFERRED", false, undefined, null, null, "", "", [], [],
  ])).digest("hex");
}

it("removes erased low-entropy receipt digests but keeps request keys reserved and other receipts unchanged", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cortex-erased-digest-"));
  const source = join(dir, "source.db"), backup = join(dir, "backup.db");
  const service = new MemoryService({ dbPath: source });
  try {
    service.upsert(input);
    service.upsert({ ...input, content: "another synthetic note", request_id: "erased-update-key" });
    const unaffected = service.upsert(untouched);
    const old = fingerprint(service, input.request_id);
    const unaffectedFingerprint = fingerprint(service, untouched.request_id);
    // This reproduces the original leak with known synthetic request metadata.
    assert.equal(guess(input.content), old);
    const report = eraseFacts(service.store.db, [{ id: input.id }], { now: Date.now() });
    assert.equal(report.receipt_fingerprints_scrubbed, 2);
    assert.equal(fingerprint(service, input.request_id), ERASED_WRITE_FINGERPRINT);
    assert.equal(fingerprint(service, "erased-update-key"), ERASED_WRITE_FINGERPRINT);
    assert.equal(fingerprint(service, untouched.request_id), unaffectedFingerprint);
    const candidates = Array.from({ length: 100 }, (_, n) => guess(`synthetic note value ${n}`));
    assert.ok(!candidates.includes(fingerprint(service, input.request_id)));
    // A correct and an incorrect guess both yield the same refusal.
    assert.throws(() => service.upsert(input), /privacy-erased write cannot be replayed/);
    assert.throws(() => service.upsert({ ...input, content: "different" }), /privacy-erased write cannot be replayed/);
    assert.throws(() => service.upsert({ id: "another-id", content: "new", request_id: input.request_id }), /privacy-erased write cannot be replayed/);
    assert.deepEqual(service.upsert(untouched), unaffected);
    assert.equal(inspectDatabase(source).ok, true);
    await copyDatabase(source, backup);
    const restored = new MemoryService({ dbPath: backup });
    try {
      assert.equal(fingerprint(restored, input.request_id), ERASED_WRITE_FINGERPRINT);
      assert.throws(() => restored.upsert(input), /privacy-erased write cannot be replayed/);
      assert.deepEqual(restored.upsert(untouched), unaffected);
      assert.equal(restored.stats().nodes, 1);
    } finally { restored.close(); }
  } finally { service.close(); rmSync(dir, { recursive: true, force: true }); }
});

it("legacy tombstone refusal does not compare a retained digest, and explicit re-erasure scrubs the old value", () => {
  const service = new MemoryService({ dbPath: ":memory:" });
  try {
    service.upsert(input);
    const old = fingerprint(service, input.request_id);
    eraseFacts(service.store.db, [{ id: input.id }], { now: Date.now() });
    // Simulate an older database whose content/tombstone was already erased
    // but whose write fingerprint had not yet been scrubbed.
    service.store.db.prepare("UPDATE memory_write_requests SET fingerprint=? WHERE request_id=?").run(old, input.request_id);
    assert.throws(() => service.upsert(input), /privacy-erased write cannot be replayed/);
    assert.throws(() => service.upsert({ ...input, content: "wrong guess" }), /privacy-erased write cannot be replayed/);
    assert.equal(fingerprint(service, input.request_id), old); // ordinary retry did not mutate
    const result = eraseFacts(service.store.db, [{ id: input.id }], { now: Date.now() });
    assert.deepEqual(result.not_found, [input.id]);
    assert.equal(result.receipt_fingerprints_scrubbed, 1);
    assert.equal(fingerprint(service, input.request_id), ERASED_WRITE_FINGERPRINT);
    assert.equal(eraseFacts(service.store.db, [{ id: input.id }], { now: Date.now() }).receipt_fingerprints_scrubbed, 0);
  } finally { service.close(); }
});

it("fingerprint scrubbing rolls back with content and tombstones if erasure aborts", () => {
  const service = new MemoryService({ dbPath: ":memory:" });
  try {
    const written = service.upsert(input);
    const old = fingerprint(service, input.request_id);
    // This runs after receipt/tombstone scrubbing but before deleting the row.
    service.store.db.exec(`CREATE TRIGGER abort_erase BEFORE DELETE ON memory_nodes
      BEGIN SELECT RAISE(ABORT,'synthetic abort after fingerprint scrub'); END`);
    assert.throws(() => eraseFacts(service.store.db, [{ id: input.id }], { now: Date.now() }), /synthetic abort/);
    assert.equal(fingerprint(service, input.request_id), old);
    assert.equal(service.store.getNode(input.id)?.content, input.content);
    assert.equal(readErasedIds(service.store.db).has(input.id), false);
    assert.deepEqual(service.upsert(input), written);
    service.store.db.exec("DROP TRIGGER abort_erase");
    assert.equal(eraseFacts(service.store.db, [{ id: input.id }], { now: Date.now() }).receipt_fingerprints_scrubbed, 1);
  } finally { service.close(); }
});

it("hard process exit inside the erase transaction cannot commit a half-scrubbed receipt", () => {
  const dir = mkdtempSync(join(tmpdir(), "cortex-erased-crash-"));
  const path = join(dir, "crash.db");
  const initial = new MemoryService({ dbPath: path });
  let old: string;
  try { initial.upsert(input); old = fingerprint(initial, input.request_id); }
  finally { initial.close(); }
  try {
    const program = `
      import { MemoryService } from ${JSON.stringify(new URL("../src/storage/service.ts", import.meta.url).href)};
      import { eraseFacts } from ${JSON.stringify(new URL("../src/storage/erase.ts", import.meta.url).href)};
      import { writeSync } from "node:fs";
      const service = new MemoryService({ dbPath: process.argv.at(-1) });
      service.store.db.function("hard_stop", () => {
        writeSync(1,"inside-erase-before-delete");
        process.kill(process.pid,"SIGKILL"); return 0;
      });
      service.store.db.exec("CREATE TEMP TRIGGER hard_stop_before_delete BEFORE DELETE ON memory_nodes BEGIN SELECT hard_stop(); END");
      eraseFacts(service.store.db,[{id:${JSON.stringify(input.id)}}],{now:Date.now()});
      process.exit(17);
    `;
    const child = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", program, path],
      { encoding: "utf8", timeout: 30_000 });
    assert.equal(child.stdout, "inside-erase-before-delete", child.stderr);
    if (process.platform === "win32") {
      // Windows emulates SIGKILL; the process can be reported by exit status.
      assert.ok(child.signal === "SIGKILL" || (child.status !== null && child.status !== 0 && child.status !== 17));
    } else {
      assert.equal(child.signal, "SIGKILL", child.stderr || String(child.status));
    }
    const recovered = new MemoryService({ dbPath: path });
    try {
      assert.equal(fingerprint(recovered, input.request_id), old);
      assert.equal(recovered.store.getNode(input.id)?.content, input.content);
      assert.equal(readErasedIds(recovered.store.db).has(input.id), false);
      assert.equal(inspectDatabase(path).ok, true);
      assert.equal(eraseFacts(recovered.store.db, [{ id: input.id }], { now: Date.now() }).receipt_fingerprints_scrubbed, 1);
    } finally { recovered.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
