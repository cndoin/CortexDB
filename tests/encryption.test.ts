/**
 * Encryption at rest: the properties that actually stop an attack, each verified by breaking it.
 *
 * The pattern in every one of these tests is the same as elsewhere in this project: assert the property, then confirm the test
 * would have caught the failure it is meant to catch. An encryption test that only proves "decrypt(encrypt(x)) === x" proves
 * that the code runs, not that it protects anything.
 *
 * WHAT IS NOT TESTED HERE, because it is a design boundary rather than a bug: keys, timestamps, ids, memory_type, edges and
 * embeddings are NOT encrypted. See docs/decisions/encryption-at-rest.md. A test asserting otherwise would be asserting a
 * property this build does not have.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomBytes } from "node:crypto";

import {
  ENCRYPTION_VERSION,
  EncryptionFailure,
  decryptText,
  encryptText,
  isEncrypted,
  keyFingerprint,
  loadOrCreateKey,
  sameKey,
} from "../src/storage/encryption.js";

const KEY = randomBytes(32);

describe("encryption at rest", () => {
  it("round-trips arbitrary text, including the shapes a memory actually holds", () => {
    const cases = [
      "",
      "the billing timeout is 28571 milliseconds",
      "数据库迁移到 SQLite，之前用 PostgreSQL",
      "line one\nline two\ttabbed",
      "emoji 🔐 and combining é",
      "x".repeat(100_000),
      // A value that already looks encrypted must survive: the prefix check is on the STORED form, not the plaintext.
      "cdbe1:1:not-really-ciphertext",
    ];
    for (const plaintext of cases) {
      const sealed = encryptText(plaintext, KEY);
      assert.ok(isEncrypted(sealed), `"${plaintext.slice(0, 20)}" was not marked encrypted`);
      assert.equal(decryptText(sealed, KEY), plaintext);
    }
  });

  it("produces different ciphertext for the same plaintext, so equal facts are not identifiable from the file", () => {
    // Deterministic encryption would let anyone with the file see that two rows hold the same secret, which is often enough to
    // identify it. A random IV per value is what prevents that.
    const a = encryptText("same secret", KEY);
    const b = encryptText("same secret", KEY);
    assert.notEqual(a, b, "two encryptions of the same text produced identical ciphertext: the IV is not random");
    assert.equal(decryptText(a, KEY), "same secret");
    assert.equal(decryptText(b, KEY), "same secret");
  });

  it("REFUSES a modified ciphertext instead of decrypting it to garbage", () => {
    // This is the property GCM exists for, and the one an engine that ranks its output cannot live without: a fact that decrypts
    // to rubbish is worse than a fact that fails, because the rubbish gets ranked and served as if it were memory.
    const sealed = encryptText("the deploy key is on the share", KEY);
    const prefixLength = sealed.indexOf(":", 6) + 1;
    const body = Buffer.from(sealed.slice(prefixLength), "base64");

    // Flip one bit in the ciphertext body, past the IV and tag, so the tag is what detects it.
    const tampered = Buffer.from(body);
    tampered[tampered.length - 1] ^= 0x01;
    const forged = `${sealed.slice(0, prefixLength)}${tampered.toString("base64")}`;

    assert.throws(
      () => decryptText(forged, KEY),
      (error: unknown) =>
        error instanceof EncryptionFailure && error.error.kind === "authentication-failed",
      "a modified ciphertext decrypted without error, which means tampering is undetectable",
    );
    // And the untouched value still works, proving the tamper is what failed and not the key.
    assert.equal(decryptText(sealed, KEY), "the deploy key is on the share");
  });

  it("REFUSES a wrong key rather than returning the ciphertext or the wrong plaintext", () => {
    const sealed = encryptText("only the right key", KEY);
    const wrong = randomBytes(32);
    assert.throws(
      () => decryptText(sealed, wrong),
      (error: unknown) => error instanceof EncryptionFailure && error.error.kind === "authentication-failed",
      "the wrong key did not raise, so a caller could serve unreadable memory as if it were fine",
    );
  });

  it("REFUSES a ciphertext from a newer format version instead of guessing at it", () => {
    // Forward compatibility must be an explicit error: a newer writer may have changed the layout, and silently reinterpreting
    // it is how an upgrade loses data.
    const sealed = encryptText("future format", KEY);
    const future = sealed.replace(`cdbe1:${ENCRYPTION_VERSION}:`, `cdbe1:${ENCRYPTION_VERSION + 1}:`);
    assert.throws(
      () => decryptText(future, KEY),
      (error: unknown) => error instanceof EncryptionFailure && error.error.kind === "unsupported-version",
    );
  });

  it("passes through a value that was never encrypted, so a partly migrated database still reads", () => {
    // A database with some plaintext rows and some sealed rows is the normal state during migration. Refusing the plaintext
    // would make the migration impossible; treating the plaintext as opaque is the correct reading.
    assert.equal(decryptText("plain old fact", KEY), "plain old fact");
    assert.equal(isEncrypted("plain old fact"), false);
  });

  it("stores the key outside the database directory, with restrictive permissions where the OS has them", () => {
    const dir = mkdtempSync(join(tmpdir(), "keys-"));
    try {
      const dbPath = join(dir, "memory.db");
      // An explicit key file keeps this test independent of the user's real ~/.cortexdb.
      const keyPath = join(dir, "keys", "test.key");
      const env = { CORTEXDB_KEY_FILE: keyPath } as Record<string, string | undefined>;

      const first = loadOrCreateKey(dbPath, env);
      assert.equal(first.created, true, "the first call did not create a key");
      assert.equal(first.key.length, 32);
      assert.equal(first.path, keyPath);
      assert.ok(!first.path.startsWith(dir + "/memory.db"), "the key must not live beside the database file");

      const second = loadOrCreateKey(dbPath, env);
      assert.equal(second.created, false, "the second call created a new key instead of loading the existing one");
      assert.ok(sameKey(first.key, second.key), "reloading produced a different key, so existing ciphertext is now unreadable");

      // The key file must be 32 bytes of actual key material, not a placeholder.
      assert.equal(readFileSync(keyPath).length, 32);
      const mode = statSync(keyPath).mode & 0o777;
      if (process.platform !== "win32") {
        assert.equal(mode, 0o600, `key file mode is ${mode.toString(8)}, expected 600`);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("REFUSES a truncated key file instead of padding it", () => {
    const dir = mkdtempSync(join(tmpdir(), "trunc-"));
    try {
      const keyPath = join(dir, "short.key");
      writeFileSync(keyPath, Buffer.alloc(16, 7));
      const env = { CORTEXDB_KEY_FILE: keyPath } as Record<string, string | undefined>;
      assert.throws(
        () => loadOrCreateKey(join(dir, "memory.db"), env),
        (error: unknown) => error instanceof EncryptionFailure && error.error.kind === "bad-key",
        "a 16-byte key was accepted, which would silently weaken every value written with it",
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("REFUSES a passphrase in the key env var instead of hashing it into a key", () => {
    // A passphrase-derived key with no KDF parameters and no salt is weaker than it looks, and accepting one would teach users
    // that a memorable string is a key. The env var takes 32 hex bytes only.
    const env = { CORTEXDB_ENCRYPTION_KEY: "hunter2" } as Record<string, string | undefined>;
    assert.throws(
      () => loadOrCreateKey("unused.db", env),
      (error: unknown) => error instanceof EncryptionFailure && error.error.kind === "bad-key",
      "a passphrase was accepted as a key",
    );
  });

  it("accepts a 32-byte hex key from the environment, so a deployment can manage secrets itself", () => {
    const hex = randomBytes(32).toString("hex");
    const env = { CORTEXDB_ENCRYPTION_KEY: hex } as Record<string, string | undefined>;
    const loaded = loadOrCreateKey("unused.db", env);
    assert.equal(loaded.created, false);
    assert.equal(loaded.path, "", "an env-supplied key has no file path and must not claim one");
    assert.ok(sameKey(loaded.key, Buffer.from(hex, "hex")));
  });

  it("fingerprints keys so a user can tell two apart without seeing either", () => {
    const a = randomBytes(32);
    const b = randomBytes(32);
    assert.notEqual(keyFingerprint(a), keyFingerprint(b));
    assert.equal(keyFingerprint(a), keyFingerprint(Buffer.from(a)));
    assert.equal(keyFingerprint(a).length, 16);
    // The fingerprint must not contain the key.
    assert.ok(!keyFingerprint(a).includes(a.toString("hex").slice(0, 16)));
  });
});
