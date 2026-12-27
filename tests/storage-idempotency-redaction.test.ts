import assert from "node:assert/strict";
import { it } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createHash } from "node:crypto";
import { MemoryService } from "../src/storage/service.js";

it("keys identify sanitized operations across restart, without retaining a raw contact fingerprint", () => {
  const dir = mkdtempSync(join(tmpdir(), "cortex-redacted-idempotency-"));
  const dbPath = join(dir, "memory.db");
  let service = new MemoryService({ dbPath });
  try {
    const a = "Synthetic lab contact alpha@example.invalid";
    const b = "Synthetic lab contact beta@example.invalid";
    const first = service.upsert({ content: a, request_id: "same" });
    assert.notEqual(first.node.content, a);
    const expectedFingerprint = createHash("sha256").update(JSON.stringify([
      undefined, first.node.content, "AI_INFERRED", false, undefined, null, null, "", "", [], [],
    ])).digest("hex");
    const request = service.store.writeRequest("same")!;
    assert.equal(request.fingerprint, expectedFingerprint);
    const rawDigest = createHash("sha256").update(JSON.stringify([
      undefined, a, "AI_INFERRED", false, undefined, null, null, "", "", [], [],
    ])).digest("hex");
    assert.notEqual(request.fingerprint, rawDigest);
    service.close(); service = new MemoryService({ dbPath });
    assert.deepEqual(service.upsert({ content: b, request_id: "same" }), first);
    assert.equal(service.stats().commits, 1);
    assert.throws(() => service.upsert({ content: "Different retained prose " + b, request_id: "same" }), /different input/);
    service.upsert({ content: b, request_id: "new-intent" });
    assert.equal(service.stats().commits, 2);
    const persisted = JSON.stringify([
      service.store.db.prepare("SELECT * FROM memory_nodes").all(),
      service.store.db.prepare("SELECT * FROM commit_ops").all(),
      service.store.db.prepare("SELECT * FROM memory_write_requests").all(),
    ]);
    assert.ok(!persisted.includes("alpha@example.invalid") && !persisted.includes("beta@example.invalid"));
  } finally { service.close(); rmSync(dir, { recursive: true, force: true }); }
});
