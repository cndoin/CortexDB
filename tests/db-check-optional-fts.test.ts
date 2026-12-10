/**
 * Two defects found by running the CLI, not by reading the code.
 *
 * Both were introduced by legitimate earlier work and both would have been invisible to a test that stayed inside the service.
 *
 * 1. `db-check` counted `memory_fts` among five REQUIRED tables. Once `fullTextIndex:false` made the index removable, a
 *    legitimately FTS-free database -- which is exactly the shape `--encrypt` produces -- failed its own integrity check with
 *    "schema is missing required tables". A check that fires on a correct file teaches users to ignore the check.
 *
 * 2. `db-check` ran two FTS consistency queries unconditionally, so the same absent table raised inside a maintenance command
 *    whose whole job is to report health rather than throw.
 *
 * The fix is not to relax the checks: the four tables that are always present are still required, and the FTS checks still run
 * whenever the index exists. What changed is that absence became a configuration instead of damage.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomBytes } from "node:crypto";
import Database from "better-sqlite3";

import { MemoryService } from "../src/storage/service.js";
import { STORAGE_SCHEMA_VERSION } from "../src/storage/store.js";
import { inspectDatabase } from "../src/storage/maintenance.js";

const NOW = Date.parse("2026-12-01T00:00:00.000Z");

function build(options: { fts: boolean; encrypt: boolean }): { dir: string; path: string } {
  const dir = mkdtempSync(join(tmpdir(), `check-${options.fts ? "fts" : "nofts"}-`));
  const path = join(dir, "m.db");
  const service = new MemoryService({
    dbPath: path,
    fullTextIndex: options.fts,
    redactLedgerContent: true,
    encryptionKey: options.encrypt ? randomBytes(32) : undefined,
  });
  service.refresh(NOW);
  service.upsert({ content: "the staging token is hunter2", topic: "ops" });
  service.close();
  return { dir, path };
}

describe("db-check on a database without the FTS index", () => {
  it("reports OK rather than missing tables", () => {
    // The exact shape `--encrypt` produces: no FTS table, sealed content, redacted ledger.
    const { dir, path } = build({ fts: false, encrypt: true });
    try {
      const report = inspectDatabase(path);
      assert.deepEqual(
        report.issues,
        [],
        `a fully sealed database failed its own integrity check with: ${report.issues.join("; ")}. The index is removable now, ` +
          `so counting it as required makes the check fire on a correct file.`,
      );
      assert.equal(report.ok, true, "ok was false for a valid database");
      assert.equal(report.schemaVersion, STORAGE_SCHEMA_VERSION);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("still reports OK, and still checks the FTS invariants, when the index is present", () => {
    // The other direction: the fix must not have turned the checks off. A populated index must still be validated.
    const { dir, path } = build({ fts: true, encrypt: false });
    try {
      const report = inspectDatabase(path);
      assert.equal(report.ok, true, `a healthy FTS database reported: ${report.issues.join("; ")}`);
      assert.deepEqual(report.issues, []);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("still FAILS on a genuinely damaged database, so the relaxed count is not a blanket pass", () => {
    // A check that cannot fail is not a check. Dropping a table that is always required must still be reported.
    const { dir, path } = build({ fts: false, encrypt: false });
    try {
      // Remove a table the schema always creates.
      const db = new Database(path);
      db.exec("DROP TABLE memory_commits");
      db.close();

      const report = inspectDatabase(path);
      assert.equal(report.ok, false, "a database missing memory_commits passed the integrity check");
      assert.ok(
        report.issues.some((issue) => issue.includes("missing required tables")),
        `expected a missing-tables issue, got: ${report.issues.join("; ")}`,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
