import assert from "node:assert/strict";
import { it } from "node:test";
import { createHash, randomBytes } from "node:crypto";
import { createRequire } from "node:module";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { MemoryService } from "../src/storage/service.js";
import { ERASED_WRITE_FINGERPRINT, eraseFacts } from "../src/storage/erase.js";
import { copyDatabase, inspectDatabase, inspectReceiptPrivacy } from "../src/storage/maintenance.js";
import { STORAGE_SCHEMA_VERSION } from "../src/storage/store.js";

const token = "private-synthetic-id-27";
const requestOne = "private-synthetic-request-1";
const requestTwo = "private-synthetic-request-2";
const textOne = "private synthetic short text 42";
const scope = "erased_write_receipt_fingerprints_only";
const bytesHash = (file: string) => createHash("sha256").update(readFileSync(file)).digest("hex");

function cli(args: string[], keyFile?: string) {
  const env = { ...process.env };
  // An unrelated user configuration must not contaminate a synthetic test.
  for (const name of Object.keys(env)) {
    if (name.startsWith("CORTEXDB_")) delete env[name];
  }
  if (keyFile) env.CORTEXDB_FILE_KEY_FILE = keyFile;
  return spawnSync(process.execPath, ["--import", "tsx", "src/cli-entry.ts", ...args],
    { encoding: "utf8", timeout: 30_000, env });
}

/** Compile a small mix of modern and legacy erased receipts without using private data. */
function seedLegacyReceiptFixture(service: MemoryService) {
  const first = service.upsert({ id: token, content: textOne, request_id: requestOne });
  service.upsert({ id: token, content: "second synthetic version", request_id: requestTwo });
  service.upsert({ id: "modern-erasure", content: "modern synthetic erase", request_id: "modern-key" });
  const keep = service.upsert({ id: "retained", content: "retained synthetic", request_id: "retained-key" });
  const requests = service.store.db.prepare("SELECT request_id, fingerprint FROM memory_write_requests WHERE request_id IN (?,?)")
    .all(requestOne, requestTwo) as { request_id: string; fingerprint: string }[];
  const result = eraseFacts(service.store.db, [{ id: token }, { id: "modern-erasure" }], { now: Date.now() });
  assert.equal(result.receipt_fingerprints_scrubbed, 3);
  // Reproduce only the retained-digest bug of older releases, without altering
  // the real tombstones / current facts / reservation invariants.
  for (const row of requests) {
    service.store.db.prepare("UPDATE memory_write_requests SET fingerprint=? WHERE request_id=?")
      .run(row.fingerprint, row.request_id);
  }
  return { first, keep, requests };
}

it("counts legacy erased receipt digests and distinct affected IDs without exposing or altering them", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cortex-privacy-audit-"));
  const source = join(dir, "private-source.db"), backup = join(dir, "private-backup.db");
  const service = new MemoryService({ dbPath: source });
  let requests: { request_id: string; fingerprint: string }[];
  try {
    ({ requests } = seedLegacyReceiptFixture(service));
    await copyDatabase(source, backup);
  } finally { service.close(); }
  try {
    // The immutable backup in DELETE journal mode is an ideal offline audit.
    // Logical database bytes must not change, even when opening read-only.
    const oldBackupHash = bytesHash(backup);
    const oldSourceHash = bytesHash(source);
    assert.equal(inspectDatabase(backup).ok, true);
    assert.equal(inspectDatabase(backup).receiptPrivacy, undefined); // ordinary db-check shape unchanged
    chmodSync(backup, 0o400);
    const expected = {
      scope, status: "review_required", schemaVersion: STORAGE_SCHEMA_VERSION,
      legacyDigestReceipts: 2, legacyAffectedIds: 1, scrubbedReceipts: 1,
      unexpectedFingerprintReceipts: 0, reason: "known_legacy_digest_shape",
    };
    assert.deepEqual(inspectReceiptPrivacy(backup), expected);
    assert.deepEqual(inspectReceiptPrivacy(source), expected);
    const checked = cli(["db-privacy-check", "--db", backup]);
    assert.equal(checked.status, 2, checked.stderr || checked.stdout);
    assert.deepEqual(JSON.parse(checked.stdout), expected);
    for (const value of [token, requestOne, requestTwo, textOne, ...requests.map(r => r.fingerprint), backup, dir]) {
      assert.ok(!(checked.stdout + checked.stderr).includes(value), "audit exposed a private fixture value or path");
    }
    assert.equal(bytesHash(backup), oldBackupHash);
    assert.equal(bytesHash(source), oldSourceHash);
    chmodSync(backup, 0o600);

    // Only an explicit confirmed action on the known ID changes a live file.
    const reopened = new MemoryService({ dbPath: source });
    try {
      assert.equal(eraseFacts(reopened.store.db, [{ id: token }], { now: Date.now() }).receipt_fingerprints_scrubbed, 2);
      assert.equal(reopened.store.getNode("retained")?.content, "retained synthetic");
      assert.throws(() => reopened.upsert({ id: token, content: textOne, request_id: requestOne }), /privacy-erased/);
    } finally { reopened.close(); }
    const clean = cli(["db-privacy-check", "--db", source]);
    assert.equal(clean.status, 0, clean.stderr || clean.stdout);
    assert.deepEqual(JSON.parse(clean.stdout), {
      scope, status: "no_legacy_digests_detected", schemaVersion: STORAGE_SCHEMA_VERSION,
      legacyDigestReceipts: 0, legacyAffectedIds: 0, scrubbedReceipts: 3,
      unexpectedFingerprintReceipts: 0, reason: "no_known_legacy_digest_shape",
    });
    assert.deepEqual(inspectReceiptPrivacy(backup), expected);
    assert.equal(bytesHash(backup), oldBackupHash);
  } finally {
    if (existsSync(backup)) chmodSync(backup, 0o600);
    rmSync(dir, { recursive: true, force: true });
  }
});

it("reports anomalous fingerprint shape as unavailable instead of a clean audit or unsafe scrub range", () => {
  const dir = mkdtempSync(join(tmpdir(), "cortex-privacy-anomaly-"));
  const source = join(dir, "source.db");
  const service = new MemoryService({ dbPath: source });
  try {
    seedLegacyReceiptFixture(service);
    // A sentinel attached to a live write is not proven erasure. A malformed
    // value on an old tombstone is not a verified legacy SHA-256 shape.
    service.store.db.prepare("UPDATE memory_write_requests SET fingerprint=? WHERE request_id=?")
      .run(ERASED_WRITE_FINGERPRINT, "retained-key");
    service.store.db.prepare("UPDATE memory_write_requests SET fingerprint=? WHERE request_id=?")
      .run("malformed-synthetic-digest", requestOne);
    const expected = {
      scope, status: "unavailable", schemaVersion: STORAGE_SCHEMA_VERSION,
      legacyDigestReceipts: null, legacyAffectedIds: null, scrubbedReceipts: null,
      unexpectedFingerprintReceipts: 2, reason: "unrecognized_fingerprint_shape",
    };
    assert.deepEqual(inspectReceiptPrivacy(source), expected);
    const structure = inspectDatabase(source);
    assert.equal(structure.ok, false);
    assert.match(structure.issues.join("; "), /receipt fingerprint is invalid/);
    const checked = cli(["db-privacy-check", "--db", source]);
    assert.equal(checked.status, 1, checked.stderr || checked.stdout);
    assert.deepEqual(JSON.parse(checked.stdout), expected);
    assert.ok(!checked.stdout.includes("malformed-synthetic-digest"));
  } finally { service.close(); rmSync(dir, { recursive: true, force: true }); }
});

it("does not leak counts from structurally invalid, future or unreadable databases; legacy absence is not applicable", () => {
  const dir = mkdtempSync(join(tmpdir(), "cortex-privacy-invalid-"));
  const source = join(dir, "source.db");
  const service = new MemoryService({ dbPath: source });
  try {
    seedLegacyReceiptFixture(service);
    service.store.db.exec("DROP TABLE memory_write_requests");
    const invalid = inspectReceiptPrivacy(source);
    assert.equal(invalid.status, "unavailable");
    assert.equal(invalid.reason, "structural_integrity_failed");
    assert.equal(invalid.legacyDigestReceipts, null);
    service.store.db.pragma(`user_version = ${STORAGE_SCHEMA_VERSION + 1}`);
    assert.equal(inspectReceiptPrivacy(source).status, "unavailable");

    // A historical schema may legitimately have no idempotency ledger.
    service.store.db.pragma("user_version = 1");
    const legacy = inspectReceiptPrivacy(source);
    assert.equal(legacy.status, "not_applicable");
    assert.equal(legacy.legacyDigestReceipts, null);
    assert.equal(legacy.reason, "receipt_ledger_absent_in_legacy_schema");
    assert.equal(cli(["db-privacy-check", "--db", source]).status, 0);
  } finally { service.close(); }
  try {
    const missing = join(dir, "not-created.db");
    const unreadable = cli(["db-privacy-check", "--db", missing]);
    assert.equal(unreadable.status, 1);
    assert.equal(JSON.parse(unreadable.stdout).reason, "read_or_integrity_error");
    assert.equal(existsSync(missing), false);
    assert.ok(!unreadable.stdout.includes(missing));
    const malformed = join(dir, "malformed.db");
    writeFileSync(malformed, "private synthetic malformed fixture");
    const rejected = inspectReceiptPrivacy(malformed);
    assert.equal(rejected.status, "unavailable");
    assert.equal(rejected.schemaVersion, null);
    assert.equal(rejected.legacyDigestReceipts, null);
    assert.equal(cli(["db-privacy-check"]).status, 1);
    assert.equal(cli(["db-privacy-check", "--db", source, "--apply"]).status, 1);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

it("counts encrypted receipt fingerprints with the correct file key; wrong and absent keys are unavailable", async (t) => {
  try { createRequire(import.meta.url).resolve("better-sqlite3-multiple-ciphers"); }
  catch { t.skip("Optional SQLite Multiple Ciphers driver is absent"); return; }
  const dir = mkdtempSync(join(tmpdir(), "cortex-privacy-encrypted-"));
  const source = join(dir, "source.db"), backup = join(dir, "backup.db");
  const key = randomBytes(32), wrongKey = randomBytes(32);
  const keyPath = join(dir, "key"), wrongPath = join(dir, "wrong");
  writeFileSync(keyPath, key, { mode: 0o600 });
  writeFileSync(wrongPath, wrongKey, { mode: 0o600 });
  const service = new MemoryService({ dbPath: source, fileKey: key });
  try {
    seedLegacyReceiptFixture(service);
    await copyDatabase(source, backup, { sourceFileKey: key });
  } finally { service.close(); }
  try {
    const hash = bytesHash(backup);
    const correct = cli(["db-privacy-check", "--db", backup], keyPath);
    assert.equal(correct.status, 2, correct.stderr || correct.stdout);
    assert.equal(JSON.parse(correct.stdout).legacyDigestReceipts, 2);
    for (const keyFile of [wrongPath, undefined]) {
      const bad = cli(["db-privacy-check", "--db", backup], keyFile);
      assert.equal(bad.status, 1, bad.stderr || bad.stdout);
      assert.deepEqual(JSON.parse(bad.stdout), {
        scope, status: "unavailable", schemaVersion: null, legacyDigestReceipts: null, legacyAffectedIds: null,
        scrubbedReceipts: null, unexpectedFingerprintReceipts: null, reason: "read_or_integrity_error",
      });
      assert.ok(!bad.stdout.includes(backup));
    }
    assert.equal(bytesHash(backup), hash);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
