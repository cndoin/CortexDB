/**
 * Erasure versus invalidation (module 18).
 *
 * The distinction is the whole point, and it is easy to get subtly wrong in a way that looks correct:
 *
 *   INVALIDATION  a fact stopped being true. Keep the row, keep the audit, keep `asOf` able to return it.
 *                 This is correct and must stay correct.
 *
 *   ERASURE       a person asked us not to keep it. Remove every copy.
 *
 * The tests below exist because "delete the row" is the obvious implementation and it leaves the text in
 * at least four other places. Each test names the copy it is checking, so a future change that reintroduces
 * one fails with a specific message instead of silently.
 */

import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import { MemoryService } from "../src/storage/service.js";
import { eraseFacts, readErasedIds } from "../src/storage/erase.js";

const NOW = Date.parse("2026-06-01T12:00:00.000Z");
// A token with NO recognisable credential shape, on purpose.
//
// This test used `AKIAIOSFODNN7EXAMPLE`, an AWS access key id. Once write-time redaction landed, that literal was
// replaced with `[redacted:aws-access-key]` before storage -- so it was never in the database, and the assertion
// "the text survives until erased" could not hold. The engine was right; the fixture was testing the wrong thing.
//
// Erasure and redaction are different guarantees and this file tests erasure. A shapeless token is the honest
// fixture: redaction does not claim to catch it (that limit is pinned in tests/redact.test.ts), so it reaches the
// store and the erase path has something real to destroy.
const SECRET = "the production key is zq7-x9k2-m4p8-w3n6-v5t1";

let dir: string;
let service: MemoryService;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "cortexdb-erase-"));
  service = new MemoryService({ dbPath: join(dir, "e.db") });
  service.refresh(NOW);
});

afterEach(() => {
  service.close();
  rmSync(dir, { recursive: true, force: true });
});

/** Every place the text could still be, checked as one assertion so a partial erase is reported as such. */
function survivingCopies(db: typeof service.store.db, needle: string): string[] {
  const found: string[] = [];

  const node = db
    .prepare("SELECT COUNT(*) AS n FROM memory_nodes WHERE content LIKE ?")
    .get(`%${needle}%`) as { n: number };
  if (node.n > 0) found.push(`memory_nodes (${node.n} row(s))`);

  const fts = db
    .prepare("SELECT COUNT(*) AS n FROM memory_fts WHERE content LIKE ?")
    .get(`%${needle}%`) as { n: number };
  if (fts.n > 0) found.push(`memory_fts (${fts.n} row(s))`);

  const ledger = db
    .prepare(
      `SELECT COUNT(*) AS n FROM commit_ops
        WHERE (before_json LIKE ? OR after_json LIKE ?)`,
    )
    .get(`%${needle}%`, `%${needle}%`) as { n: number };
  if (ledger.n > 0) found.push(`commit_ops (${ledger.n} row(s))`);

  return found;
}

describe("erasure", () => {
  it("removes the row, the search index and the ledger copy", async () => {
    const written = service.upsert({ content: SECRET });
    // The write alone puts the text in the ledger at least twice: `after_json` on the insert, and the
    // snapshot a later update would record. So the naive delete leaves it visible here.
    assert.ok(survivingCopies(service.store.db, "zq7-x9k2-m4p8-w3n6-v5t1").length > 0);

    const report = eraseFacts(service.store.db, [{ id: written.node.id }], { now: NOW });

    assert.equal(report.erased.length, 1);
    assert.deepEqual(report.not_found, []);
    assert.deepEqual(
      survivingCopies(service.store.db, "zq7-x9k2-m4p8-w3n6-v5t1"),
      [],
      "every copy inside this database must be gone",
    );
  });

  it("reports that a backup still contains the text rather than claiming success", async () => {
    // The claim that would be false: "the fact was erased". A backup file taken yesterday still has it, and
    // erasing a backup is a retention-policy action this function cannot perform.
    const written = service.upsert({ content: SECRET });
    const report = eraseFacts(service.store.db, [{ id: written.node.id }], { now: NOW });

    assert.ok(report.outside_database.length > 0);
    assert.ok(report.outside_database.some((entry) => entry.includes("backup")));
    assert.match(report.summary, /outside this database/);
  });

  it("distinguishes an id that was already gone from one that was wrong", async () => {
    const report = eraseFacts(service.store.db, [{ id: "mem_does_not_exist" }], { now: NOW });
    assert.equal(report.erased.length, 0);
    assert.deepEqual(report.not_found, ["mem_does_not_exist"]);
    assert.match(report.summary, /not found/);
  });

  it("leaves invalidation semantics alone", async () => {
    // The guard against overreach: erasure must not become the normal way to retire a fact. An invalidated
    // fact keeps its row and its history, which is what `asOf` depends on.
    const old = service.upsert({ content: "the billing timeout is thirty seconds" });
    service.upsert({ content: "the billing timeout is ninety seconds", replaces: [old.node.id] });

    const stored = service.store.getNode(old.node.id)!;
    assert.notEqual(stored.invalidated_at, null, "invalidated row must survive with its clocks closed");
    assert.equal(String(stored.content), "the billing timeout is thirty seconds");
  });

  it("keeps the commit chain intact, so rollback still knows something changed", async () => {
    const written = service.upsert({ content: SECRET });
    const commitsBefore = service.log(50).length;
    eraseFacts(service.store.db, [{ id: written.node.id }], { now: NOW });
    const commitsAfter = service.log(50).length;

    // The ledger entries are scrubbed, not deleted: the fact that a write happened is audit history, the text
    // of that write is what was erased.
    assert.equal(commitsAfter, commitsBefore);
    const ops = service.store.db
      .prepare("SELECT before_json, after_json FROM commit_ops WHERE target_id = ?")
      .all(written.node.id) as { before_json: string | null; after_json: string | null }[];
    assert.ok(ops.length > 0, "the ledger rows must still exist");
    for (const op of ops) {
      assert.equal(op.after_json === null ? null : op.after_json, '{"erased":true}');
    }
  });

  it("erases a superseded predecessor when asked, because it may hold the sensitive version", async () => {
    // The realistic shape: the secret was written, then corrected. Erasing only the current version leaves the
    // interesting text in the predecessor.
    const old = service.upsert({ content: SECRET });
    const current = service.upsert({ content: "the production key was rotated", replaces: [old.node.id] });

    const withoutChain = eraseFacts(service.store.db, [{ id: current.node.id }], { now: NOW });
    assert.equal(withoutChain.erased[0].versions_removed, 1);
    assert.ok(
      survivingCopies(service.store.db, "zq7-x9k2-m4p8-w3n6-v5t1").length > 0,
      "without include_chain the predecessor's text is expected to survive -- this is the documented default",
    );

    // Restore a clean store for the positive case.
    service.close();
    rmSync(dir, { recursive: true, force: true });
    service = new MemoryService({ dbPath: join(dir, "e.db") });
    service.refresh(NOW);

    const a = service.upsert({ content: SECRET });
    const b = service.upsert({ content: "the production key was rotated", replaces: [a.node.id] });
    const c = service.upsert({ content: "the production key now rotates automatically", replaces: [b.node.id] });
    const staleExport = service.exportStore();
    const withChain = eraseFacts(service.store.db, [{ id: c.node.id, include_chain: true }], { now: NOW });

    assert.equal(withChain.erased[0].versions_removed, 3);
    assert.deepEqual(readErasedIds(service.store.db), new Set([a.node.id, b.node.id, c.node.id]));
    assert.deepEqual(survivingCopies(service.store.db, "zq7-x9k2-m4p8-w3n6-v5t1"), []);
    assert.deepEqual(service.importStore(staleExport, { onCollision: "replace" }), { inserted: 0, skipped: 3, edges: 0 });
  });

  it("is atomic: a bad id in the batch does not leave a partial erase", async () => {
    const written = service.upsert({ content: SECRET });
    const report = eraseFacts(
      service.store.db,
      [{ id: written.node.id }, { id: "mem_missing" }],
      { now: NOW },
    );
    // The batch reports both outcomes, and the found one is fully erased.
    assert.equal(report.erased.length, 1);
    assert.deepEqual(report.not_found, ["mem_missing"]);
    assert.deepEqual(survivingCopies(service.store.db, "zq7-x9k2-m4p8-w3n6-v5t1"), []);
  });

  it("records a digest that proves the erasure without retaining the text", async () => {
    const written = service.upsert({ content: SECRET });
    const report = eraseFacts(service.store.db, [{ id: written.node.id }], { now: NOW });

    assert.match(report.audit_digest, /^sha256:[0-9a-f]{64}$/);
    // The digest must not be a hash of the content: that would be a hash of the thing asked to be forgotten,
    // and for a short string it is brute-forceable.
    const { createHash } = await import("node:crypto");
    const contentHash = createHash("sha256").update(SECRET).digest("hex");
    assert.ok(!report.audit_digest.includes(contentHash));
  });

  it("makes the fact unfindable by search afterwards", async () => {
    const written = service.upsert({ content: SECRET, topic: "security" });
    eraseFacts(service.store.db, [{ id: written.node.id }], { now: NOW });

    const trace = service.query("production key", { topK: 10, now: NOW });
    assert.equal(trace.ranked.some((entry) => entry.node.id === written.node.id), false);
  });

  it("reports nothing requested rather than pretending to have erased", async () => {
    const report = eraseFacts(service.store.db, [], { now: NOW });
    assert.equal(report.erased.length, 0);
    assert.deepEqual(report.requested, []);
  });
});

describe("erasure through the manage tool", () => {
  it("requires confirm, because it cannot be undone", async () => {
    const { HANDLERS } = await import("../src/mcp/handlers.js");
    const written = service.upsert({ content: SECRET });
    const ctx = { service, now: NOW };

    await assert.rejects(
      () => HANDLERS.memory_manage({ op: "erase", ids: [written.node.id] }, ctx),
      /confirm: true/,
    );
    // And nothing was removed by the refused call.
    assert.ok(service.store.getNode(written.node.id));
  });

  it("erases once confirmed", async () => {
    const { HANDLERS } = await import("../src/mcp/handlers.js");
    const written = service.upsert({ content: SECRET });
    const ctx = { service, now: NOW };

    const report = await HANDLERS.memory_manage(
      { op: "erase", ids: [written.node.id], confirm: true },
      ctx,
    );
    assert.equal((report.erased as unknown[]).length, 1);
    assert.equal(service.store.getNode(written.node.id), undefined);
  });
});
