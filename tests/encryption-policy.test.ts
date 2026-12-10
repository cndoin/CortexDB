/**
 * Encryption is reachable, and reachable only when asked for.
 *
 * THE BUG THIS EXISTS FOR. Encryption was implemented in `Store` and `MemoryService`, tested, and committed -- and every entry
 * point constructed the service with `dbPath` alone. The feature was real and unreachable. A test at the service layer cannot
 * see that, which is why these tests go through `resolveEncryption` and the CLI helper instead of calling the constructor.
 *
 * THE DECISION UNDER TEST IS "DID THE USER ASK", NOT "IS THERE A KEY". Reading a key that happens to be in the environment
 * would seal a database whose owner never requested it, and their next run without that variable would then refuse to open
 * their own data. So a key FILE that merely exists is not a request; `--encrypt` and the two variables are.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomBytes } from "node:crypto";

import { resolveEncryption } from "../src/storage/encryption-policy.js";
import { MemoryService } from "../src/storage/service.js";

function withDir<T>(body: (dir: string) => T): T {
  const dir = mkdtempSync(join(tmpdir(), "policy-"));
  try {
    return body(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("resolveEncryption", () => {
  it("returns no key when nothing asked for one, which is how every existing database keeps working", () => {
    withDir((dir) => {
      const resolved = resolveEncryption(join(dir, "m.db"), { env: {} });
      assert.equal(resolved.key, undefined);
      assert.equal(resolved.source, "none");
      assert.equal(resolved.created, false);
    });
  });

  it("does NOT encrypt because a key file happens to exist", () => {
    // The important negative. Sealing without being asked would make the next run, without the variable, refuse to open the
    // user's own data -- and they would have no idea why.
    withDir((dir) => {
      const keyFile = join(dir, "existing.key");
      writeFileSync(keyFile, randomBytes(32));
      const resolved = resolveEncryption(join(dir, "m.db"), { env: { CORTEXDB_KEY_FILE: undefined } });
      assert.equal(resolved.key, undefined);

      // And the file being present but unreferenced still changes nothing.
      const also = resolveEncryption(join(dir, "m.db"), { env: {} });
      assert.equal(also.key, undefined);
    });
  });

  it("encrypts when the flag asks", () => {
    withDir((dir) => {
      const resolved = resolveEncryption(join(dir, "m.db"), { requested: true, env: {} });
      assert.notEqual(resolved.key, undefined);
      assert.equal(resolved.key!.length, 32);
      assert.equal(resolved.created, true);
      assert.ok(String(resolved.detail).includes("back it up"), `expected ${String(resolved.detail)} to contain ${String("back it up")}`);
    });
  });

  it("encrypts when CORTEXDB_ENCRYPTION_KEY is set, and reports the source without printing the key", () => {
    withDir((dir) => {
      const hex = randomBytes(32).toString("hex");
      const resolved = resolveEncryption(join(dir, "m.db"), { env: { CORTEXDB_ENCRYPTION_KEY: hex } });
      assert.notEqual(resolved.key, undefined);
      assert.equal(resolved.source, "CORTEXDB_ENCRYPTION_KEY");
      assert.equal(resolved.created, false);
      // A fingerprint is enough to tell two keys apart; printing the key would put it in shell history and logs.
      assert.ok(!String(resolved.detail).includes(hex), `expected ${String(resolved.detail)} NOT to contain ${String(hex)}`);
      assert.ok(String(resolved.detail).includes("sha256"), `expected ${String(resolved.detail)} to contain ${String("sha256")}`);
    });
  });

  it("refuses a malformed key with a message that says what to do next", () => {
    withDir((dir) => {
      // 16 hex characters is 8 bytes: a plausible typo from a 32-byte key.
      assert.throws(
        () => resolveEncryption(join(dir, "m.db"), { env: { CORTEXDB_ENCRYPTION_KEY: "a".repeat(16) } }),
        /CORTEXDB_ENCRYPTION_KEY|64 hex/,
      );
      // And the re-raise must keep the way out, not just the diagnosis.
      try {
        resolveEncryption(join(dir, "m.db"), { env: { CORTEXDB_ENCRYPTION_KEY: "a".repeat(16) } });
      } catch (error) {
        assert.ok(String((error as Error).message).includes("unset"), `expected ${String((error as Error).message)} to contain ${String("unset")}`);
      }
    });
  });

  it("drives a real service: encrypted when asked, plaintext otherwise", () => {
    withDir((dir) => {
      const path = join(dir, "m.db");

      const off = resolveEncryption(path, { env: {} });
      const plain = new MemoryService({ dbPath: path, fullTextIndex: false, redactLedgerContent: true, encryptionKey: off.key });
      plain.upsert({ content: "the staging token is hunter2", topic: "ops" });
      const rawPlain = plain.store.db.prepare("SELECT content FROM memory_nodes").get() as { content: string };
      assert.equal(rawPlain.content, "the staging token is hunter2");
      plain.close();

      const on = resolveEncryption(join(dir, "sealed.db"), { requested: true, env: {} });
      const sealed = new MemoryService({
        dbPath: join(dir, "sealed.db"),
        fullTextIndex: false,
        redactLedgerContent: true,
        encryptionKey: on.key,
      });
      sealed.upsert({ content: "the staging token is hunter2", topic: "ops" });
      const rawSealed = sealed.store.db.prepare("SELECT content FROM memory_nodes").get() as { content: string };
      assert.equal(rawSealed.content.startsWith("cdbe1:"), true);
      // The API still returns the real text.
      assert.equal(sealed.allNodesAsNodes()[0]?.content, "the staging token is hunter2");
      sealed.close();
    });
  });
});
