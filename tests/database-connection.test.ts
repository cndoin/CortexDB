import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import {
  databaseFileKey, isPlainDatabaseFile, openDatabase, rekeyDatabaseCopy, requireEncryptedDatabase,
} from "../src/storage/database-connection.js";

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "cortex-file-key-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, "database.sqlite");
}

test("invalid file keys fail before opening or creating a database", (t) => {
  const path = fixture(t);
  assert.equal(databaseFileKey({}), null);
  assert.throws(() => databaseFileKey({ CORTEXDB_FILE_KEY_FILE: " " }), /local key file/);
  assert.throws(() => openDatabase(path, {}, randomBytes(31)), /32 raw/);
  assert.throws(() => rekeyDatabaseCopy(path, null, randomBytes(33)), /32 raw/);
  assert.equal(existsSync(path), false);
  assert.throws(() => openDatabase(":memory:", {}, randomBytes(32)), /on-disk/);
  for (const length of [0, 31, 33]) {
    writeFileSync(path, randomBytes(length));
    assert.throws(() => databaseFileKey({ CORTEXDB_FILE_KEY_FILE: path }), /32 raw/);
  }
  const key = randomBytes(32);
  writeFileSync(path, key);
  assert.deepEqual(databaseFileKey({ CORTEXDB_FILE_KEY_FILE: path }), key);
});

test("file encryption requires explicit migration and rejects partial headers", (t) => {
  const path = fixture(t);
  requireEncryptedDatabase(path, true);
  writeFileSync(path, "");
  requireEncryptedDatabase(path, true);
  assert.throws(() => requireEncryptedDatabase(path), /Incomplete/);
  assert.throws(() => isPlainDatabaseFile(tmpdir()), /regular/);
  const db = openDatabase(path, {}, null);
  db.exec("CREATE TABLE example (message TEXT)");
  db.close();
  assert.equal(isPlainDatabaseFile(path), true);
  assert.throws(() => openDatabase(path, {}, randomBytes(32)), /db-file-encrypt/);
});

test("whole-file migration and rotation preserve records and retire the old key", (t) => {
  try {
    createRequire(import.meta.url).resolve("better-sqlite3-multiple-ciphers");
  } catch {
    t.skip("Optional SQLite Multiple Ciphers driver is absent");
    return;
  }
  const path = fixture(t);
  const a = randomBytes(32);
  const b = randomBytes(32);
  const db = openDatabase(path, {}, null);
  db.exec("CREATE TABLE notes (body TEXT); INSERT INTO notes VALUES ('local-only-fixture')");
  db.close();
  rekeyDatabaseCopy(path, null, a);
  assert.equal(isPlainDatabaseFile(path), false);
  assert.equal(readFileSync(path).includes("local-only-fixture"), false);
  rekeyDatabaseCopy(path, a, b);
  assert.throws(() => openDatabase(path, { readonly: true }, a), /encrypted database/);
  const restored = openDatabase(path, { readonly: true }, b);
  try {
    assert.deepEqual(restored.prepare("SELECT * FROM notes").all(), [{ body: "local-only-fixture" }]);
    assert.equal(restored.pragma("integrity_check", { simple: true }), "ok");
  } finally {
    restored.close();
  }
});
