/**
 * Key rotation, including the ways it must refuse.
 *
 * WHY A ROTATION NEEDS THREE REFUSALS. It rewrites every row, so each failure ends with a file the user cannot open:
 *
 *   1. Wrong old key -> re-encrypting nothing is harmless, REPORTING SUCCESS is not: the user then believes their data is under
 *      the new key and may destroy the old one.
 *   2. Mixed keys -> a partial rewrite leaves half the facts under one key and half under another, and neither key alone opens
 *      the file. Verification has to happen on EVERY row before a single write.
 *   3. Same key twice -> rewrites the file and invalidates a backup the user just took, for no gain.
 *
 * The tests below check each refusal, and check that after a successful rotation the OLD key no longer reads the file. That last
 * one is the point of rotating: a rotation where both keys still work has not finished.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomBytes } from "node:crypto";

import Database from "better-sqlite3";

import { MemoryService } from "../src/storage/service.js";
import { decryptText, encryptText, isEncrypted, KEY_BYTES, keyFingerprint } from "../src/storage/encryption.js";
import { RotationFailure, rotateKey } from "../src/storage/rotation.js";
import { openDatabaseForRotation } from "../src/storage/rotation-cli.js";

const NOW = Date.parse("2026-12-01T00:00:00.000Z");

function build(dir: string, key: Buffer, rows: string[]): string {
  const path = join(dir, "m.db");
  const service = new MemoryService({
    dbPath: path,
    encryptionKey: key,
    fullTextIndex: false,
    redactLedgerContent: true,
  });
  service.refresh(NOW);
  for (const [index, content] of rows.entries()) {
    service.upsert({ id: `f${index}`, content, topic: "ops" });
  }
  service.close();
  return path;
}

function contents(path: string, key: Buffer): string[] {
  const db = new Database(path, { readonly: true });
  try {
    const rows = db.prepare("SELECT content FROM memory_nodes ORDER BY id").all() as { content: string }[];
    return rows.map((row) => decryptText(row.content, key));
  } finally {
    db.close();
  }
}

describe("rotateKey", () => {
  it("re-encrypts every row, and afterwards the OLD key no longer reads the file", () => {
    // The core claim. A rotation where both keys still work has not finished.
    const dir = mkdtempSync(join(tmpdir(), "rot-"));
    try {
      const oldKey = randomBytes(KEY_BYTES);
      const newKey = randomBytes(KEY_BYTES);
      const path = build(dir, oldKey, ["the region is Osaka", "the billing timeout is 28571"]);

      const db = new Database(path);
      try {
        const report = rotateKey(db, oldKey, newKey);
        assert.equal(report.reencrypted, 2, `reencrypted ${report.reencrypted} rows, expected 2`);
        assert.equal(report.sealed, 0, `sealed ${report.sealed} rows, but nothing was plaintext`);
        assert.notEqual(report.from, report.to, "from and to fingerprints are equal, so the keys were not different");
      } finally {
        db.close();
      }

      // The new key reads it.
      assert.deepEqual(contents(path, newKey).sort(), ["the billing timeout is 28571", "the region is Osaka"].sort());

      // The old key does NOT. This is what makes rotation worth doing.
      assert.throws(
        () => contents(path, oldKey),
        /authentication|unable to authenticate|data too short|bad decrypt/i,
        "the old key still decrypts the rotated database, so rotation did not actually happen",
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("REFUSES a wrong old key, and writes nothing", () => {
    // Failure mode 1. The dangerous part is not refusing -- it is refusing after a partial write.
    const dir = mkdtempSync(join(tmpdir(), "rot-wrong-"));
    try {
      const key = randomBytes(KEY_BYTES);
      const path = build(dir, key, ["the region is Osaka"]);

      const db = new Database(path);
      try {
        assert.throws(
          () => rotateKey(db, randomBytes(KEY_BYTES), randomBytes(KEY_BYTES)),
          (error: unknown) => error instanceof RotationFailure && error.kind === "wrong-old-key",
          "a wrong old key was accepted",
        );
      } finally {
        db.close();
      }

      // The original key still reads the file: nothing was rewritten.
      assert.deepEqual(contents(path, key), ["the region is Osaka"], "a refused rotation still modified the database");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('REFUSES a MIXED file rather than leaving half of it unreadable', () => {
    // Failure mode 2, which is the one that destroys data. Verified by writing one row under a second key by hand.
    const dir = mkdtempSync(join(tmpdir(), "rot-mixed-"));
    try {
      const keyA = randomBytes(KEY_BYTES);
      const keyB = randomBytes(KEY_BYTES);
      const path = build(dir, keyA, ["the region is Osaka", "the billing timeout is 28571"]);

      const db = new Database(path);
      try {
        // Seal one row under a different key, producing exactly the state rotation must refuse.
        db.prepare("UPDATE memory_nodes SET content = ? WHERE id = ?").run(encryptText("poisoned", keyB), "f1");

        assert.throws(
          () => rotateKey(db, keyA, randomBytes(KEY_BYTES)),
          (error: unknown) => {
            if (!(error instanceof RotationFailure)) return false;
            // `mixed-keys` rather than `wrong-old-key`, because SOME rows read fine -- and the distinction is what tells the
            // user whether they mistyped a key or are looking at a genuine multi-key file.
            return error.kind === "mixed-keys" && error.message.includes("f1");
          },
          "a file holding two keys was rotated, which would have made half of it unreadable",
        );
      } finally {
        db.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("REFUSES to rotate onto the same key", () => {
    // Failure mode 3: a no-op rewrite invalidates a fresh backup and changes no security property.
    const dir = mkdtempSync(join(tmpdir(), "rot-same-"));
    try {
      const key = randomBytes(KEY_BYTES);
      const path = build(dir, key, ["the region is Osaka"]);
      const db = new Database(path);
      try {
        assert.throws(
          () => rotateKey(db, key, Buffer.from(key)),
          (error: unknown) => error instanceof RotationFailure && error.kind === "no-rows",
          "rotating onto the same key was allowed",
        );
      } finally {
        db.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("SEALS plaintext rows instead of skipping them", () => {
    // A half-encrypted file is the state rotation exists to end. A plaintext row under rotation is sealed.
    const dir = mkdtempSync(join(tmpdir(), "rot-mixed-plain-"));
    try {
      const path = join(dir, "m.db");
      // One plaintext row, written with no key at all.
      const plain = new MemoryService({ dbPath: path, fullTextIndex: false, redactLedgerContent: true });
      plain.refresh(NOW);
      plain.upsert({ id: "p1", content: "the region is Osaka", topic: "ops" });
      plain.close();

      const newKey = randomBytes(KEY_BYTES);
      const db = new Database(path);
      try {
        // Old key is `undefined` in the strict sense here, but rotateKey requires one; a database with no ciphertext can be given
        // any old key and the count will show 0 re-encrypted, 1 sealed.
        const report = rotateKey(db, newKey, newKey);
        assert.fail("rotating onto the same key should have refused");
      } catch (error) {
        assert.ok(error instanceof RotationFailure, `expected a RotationFailure, got ${String(error)}`);
      } finally {
        db.close();
      }

      // And through the real path, with two different keys.
      const other = randomBytes(KEY_BYTES);
      const db2 = new Database(path);
      try {
        const report = rotateKey(db2, newKey, other);
        assert.equal(report.sealed, 1, `sealed ${report.sealed} rows, expected 1 (the plaintext one)`);
        assert.equal(report.reencrypted, 0, `reencrypted ${report.reencrypted} rows, expected 0`);
      } finally {
        db2.close();
      }
      assert.deepEqual(contents(path, other), ["the region is Osaka"], "the sealed plaintext row did not survive");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("openDatabaseForRotation", () => {
  it("refuses when the database is not encrypted, and says what to do instead", () => {
    // Rotating a plaintext database is a category error; the message names the command that actually helps.
    const dir = mkdtempSync(join(tmpdir(), "rot-none-"));
    try {
      const path = join(dir, "m.db");
      const plain = new MemoryService({ dbPath: path, fullTextIndex: false, redactLedgerContent: true });
      plain.upsert({ id: "p1", content: "the region is Osaka", topic: "ops" });
      plain.close();

      return openDatabaseForRotation(path, { env: {} }).then((outcome) => {
        assert.equal(outcome.ok, false, "a plaintext database reported a successful rotation");
        assert.ok(outcome.error?.includes("--encrypt"), `the error does not name the remedy: ${outcome.error}`);
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("dry run reports what would change and touches nothing", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rot-dry-"));
    try {
      const oldKey = randomBytes(KEY_BYTES);
      const path = build(dir, oldKey, ["the region is Osaka", "the billing timeout is 28571"]);
      const env = { CORTEXDB_ENCRYPTION_KEY: oldKey.toString("hex") };

      const outcome = await openDatabaseForRotation(path, { env, dryRun: true });
      assert.equal(outcome.ok, true, `dry run failed: ${outcome.error}`);
      assert.equal(outcome.dryRun, true);
      assert.equal(outcome.report?.reencrypted, 2, `dry run reported ${outcome.report?.reencrypted} of 2`);

      // Nothing changed: the old key still reads it, and no key file was written.
      assert.deepEqual(contents(path, oldKey).sort(), ["the billing timeout is 28571", "the region is Osaka"].sort());
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rotates for real, writes the new key beside the database, and the new key opens it", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rot-real-"));
    try {
      const oldKey = randomBytes(KEY_BYTES);
      const path = build(dir, oldKey, ["the region is Osaka"]);
      const env = { CORTEXDB_ENCRYPTION_KEY: oldKey.toString("hex") };

      const outcome = await openDatabaseForRotation(path, { env });
      assert.equal(outcome.ok, true, `rotation failed: ${outcome.error}`);
      assert.ok(outcome.newKeyFile, "no new key file was reported");
      assert.equal(outcome.report?.reencrypted, 1);

      // The reported file must exist and hold a usable key, or the user has a database and no way in.
      const written = (await import("node:fs")).readFileSync(outcome.newKeyFile!);
      assert.equal(written.length, KEY_BYTES, `the written key is ${written.length} bytes`);
      assert.deepEqual(contents(path, written), ["the region is Osaka"], "the reported new key does not open the database");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
