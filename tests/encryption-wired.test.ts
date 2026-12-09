/**
 * Encryption actually reached the database, and nothing else did.
 *
 * WHAT DETERMINED THIS DESIGN. An exhaustive scan showed that with `fullTextIndex:false` and `redactLedgerContent:true` the
 * text exists in exactly one column, `memory_nodes.content`. So there is one write point (`upsertNode`) and two read points
 * (`getNode`, `allNodes`), and encrypting there covers the whole file. The tests below check that claim from the outside: a raw
 * SQL query, bypassing every service abstraction, must not find the plaintext.
 *
 * THE FAILURE THIS IS REALLY GUARDING. An engine that reads ciphertext as text does not crash -- it ranks rubbish and returns it
 * as memory. So the tests assert the ranking is identical with and without encryption, and that opening an encrypted file
 * without a key refuses rather than serving it.
 *
 * AND THE FALSE ASSURANCE. `encryptionCoverage()` must report `complete: false` when the FTS index or the ledger images are still
 * present, because a caller who set only `encryptionKey` would have an encrypted primary column and readable copies beside it.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomBytes } from "node:crypto";

import { MemoryService } from "../src/storage/service.js";
import { loadOrCreateKey } from "../src/storage/encryption.js";

const NOW = Date.parse("2026-12-01T00:00:00.000Z");
const SECRET = "hunter2";
const KEY = randomBytes(32);

const ROWS = [
  { id: "f1", content: `the staging token is ${SECRET}`, topic: "ops", session_id: "s1" },
  { id: "f2", content: "the billing timeout is 28571 milliseconds", topic: "ops", session_id: "s1" },
  { id: "f3", content: "the region is Osaka", topic: "infra", session_id: "s2" },
];

function withService<T>(
  options: { encrypt: boolean; fts?: boolean; redact?: boolean },
  body: (service: MemoryService) => T,
): T {
  const dir = mkdtempSync(join(tmpdir(), `enc-${options.encrypt ? "on" : "off"}-`));
  const service = new MemoryService({
    dbPath: join(dir, "m.db"),
    fullTextIndex: options.fts ?? false,
    redactLedgerContent: options.redact ?? true,
    encryptionKey: options.encrypt ? KEY : undefined,
  });
  try {
    return body(service);
  } finally {
    service.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Raw SQL, bypassing every service and store abstraction. */
function scanRaw(service: MemoryService, needle: string): string[] {
  const db = service.store.db;
  const tables = (
    db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as {
      name: string;
    }[]
  ).map((row) => row.name);
  const found: string[] = [];
  for (const table of tables) {
    const columns = db.prepare(`PRAGMA table_info(${JSON.stringify(table)})`).all() as { name: string }[];
    for (const column of columns) {
      const hit = db
        .prepare(`SELECT COUNT(*) AS n FROM ${JSON.stringify(table)} WHERE ${JSON.stringify(column.name)} LIKE ?`)
        .get(`%${needle}%`) as { n: number };
      if (hit.n > 0) found.push(`${table}.${column.name}`);
    }
  }
  return found.sort();
}

describe("encryption at rest, end to end", () => {
  it("puts ciphertext in the column and nothing anywhere else", () => {
    withService({ encrypt: true }, (service) => {
      for (const row of ROWS) service.upsert(row);

      // Raw SQL must not find the text. This is the whole claim.
      assert.deepEqual(
        scanRaw(service, SECRET),
        [],
        "the plaintext is still readable through raw SQL. Encrypting `memory_nodes.content` covers the file only when the FTS " +
          "index and the ledger images are also off, which this fixture sets -- so a hit means the write point was not covered.",
      );

      // And the stored value really is a sealed value, not an empty string that trivially passes the scan above.
      const raw = service.store.db.prepare("SELECT content FROM memory_nodes WHERE id = ?").get("f1") as { content: string };
      assert.ok(raw.content.startsWith("cdbe1:"), `stored value is not ciphertext: ${raw.content.slice(0, 30)}`);
      assert.ok(raw.content.length > SECRET.length * 2, "ciphertext is implausibly short, so the scan may have passed vacuously");
    });
  });

  it("returns the real text through the API, so the engine never sees ciphertext", () => {
    withService({ encrypt: true }, (service) => {
      const written = service.upsert(ROWS[0]!);
      assert.equal(written.node.content, ROWS[0]!.content, "upsert returned ciphertext");

      const read = service.allNodesAsNodes().find((node) => node.id === "f1");
      assert.equal(read?.content, ROWS[0]!.content, "allNodesAsNodes returned ciphertext");

      const history = service.history("f1");
      assert.ok(history.versions.length > 0, "history returned nothing");
    });
  });

  it("ranks identically with and without encryption", () => {
    // The failure mode an encrypted store can hide: decrypting wrongly does not crash, it ranks rubbish. Comparing the ordered
    // ids against a plaintext build of the same rows is what catches it.
    const plain = withService({ encrypt: false }, (service) => {
      for (const row of ROWS) service.upsert(row);
      return ["the staging token", "billing timeout", "the region"].map((q) =>
        service.query(q, { topK: 3, now: NOW }).ranked.map((entry) => entry.node.id),
      );
    });
    const sealed = withService({ encrypt: true }, (service) => {
      for (const row of ROWS) service.upsert(row);
      return ["the staging token", "billing timeout", "the region"].map((q) =>
        service.query(q, { topK: 3, now: NOW }).ranked.map((entry) => entry.node.id),
      );
    });
    assert.deepEqual(sealed, plain, "the encrypted store ranked differently, so decryption is not transparent to the ranking");
  });

  it("REFUSES to open an encrypted database without a key", () => {
    // Reading ciphertext as text would return garbage as memory. Refusing is the only honest answer, and it has to happen at
    // open time rather than per query, because the corpus is built once.
    const dir = mkdtempSync(join(tmpdir(), "nokey-"));
    const path = join(dir, "m.db");
    try {
      const sealed = new MemoryService({ dbPath: path, fullTextIndex: false, redactLedgerContent: true, encryptionKey: KEY });
      sealed.upsert(ROWS[0]!);
      sealed.close();

      assert.throws(
        () => new MemoryService({ dbPath: path, fullTextIndex: false, redactLedgerContent: true }),
        (error: unknown) => {
          const message = (error as Error).message;
          return message.includes("no key was supplied") || message.includes("encrypted fact");
        },
        "an encrypted database opened without a key, so its ciphertext would be ranked as memory",
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("accepts a plaintext database opened WITH a key, because a mixed file still reads", () => {
    // Migration is the normal case: some rows sealed, some not. Decryption returns an unprefixed value unchanged.
    withService({ encrypt: false }, (service) => {
      service.upsert(ROWS[0]!);
    });
    const dir = mkdtempSync(join(tmpdir(), "mixed-"));
    const path = join(dir, "m.db");
    try {
      const plain = new MemoryService({ dbPath: path, fullTextIndex: false, redactLedgerContent: true });
      plain.upsert(ROWS[0]!);
      plain.close();

      // Now reopen the same file with a key and write one more row: the old row is plaintext, the new one sealed.
      const mixed = new MemoryService({ dbPath: path, fullTextIndex: false, redactLedgerContent: true, encryptionKey: KEY });
      mixed.upsert(ROWS[1]!);
      const nodes = mixed.allNodesAsNodes();
      assert.equal(nodes.find((n) => n.id === "f1")?.content, ROWS[0]!.content, "the pre-existing plaintext row did not read back");
      assert.equal(nodes.find((n) => n.id === "f2")?.content, ROWS[1]!.content, "the newly sealed row did not read back");
      mixed.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reports INCOMPLETE coverage when other copies are still present", () => {
    // The false assurance this exists to prevent: a caller sets only the key, and the FTS index keeps a readable copy.
    withService({ encrypt: true, fts: true, redact: false }, (service) => {
      service.upsert(ROWS[0]!);
      const coverage = service.encryptionCoverage();

      assert.equal(coverage.encrypted, true, "a key was supplied but the report says otherwise");
      assert.equal(
        coverage.complete,
        false,
        "coverage claimed complete while the FTS index and unredacted ledger images are present. This is exactly the false " +
          "assurance the encryption ADR is about.",
      );
      assert.ok(coverage.uncovered.includes("memory_fts.content"), `uncovered list is ${coverage.uncovered.join(", ")}`);
      assert.ok(coverage.uncovered.includes("commit_ops.after_json"), `uncovered list is ${coverage.uncovered.join(", ")}`);
    });
  });

  it("reports COMPLETE coverage when both other copies are off", () => {
    withService({ encrypt: true, fts: false, redact: true }, (service) => {
      service.upsert(ROWS[0]!);
      const coverage = service.encryptionCoverage();
      assert.equal(coverage.complete, true, `uncovered: ${coverage.uncovered.join(", ") || "none"} -- expected none`);
      assert.deepEqual(coverage.uncovered, []);
      // At least one copy must be reported, otherwise "complete" would be true for an empty database for the wrong reason.
      assert.ok(coverage.copies.some((copy) => copy.rows > 0), "no copies were counted, so completeness was vacuous");
    });
  });

  it("survives a reopen, which is what a key is for", () => {
    const dir = mkdtempSync(join(tmpdir(), "reopen-"));
    const path = join(dir, "m.db");
    const keyFile = join(dir, "k.key");
    const env = { CORTEXDB_KEY_FILE: keyFile } as Record<string, string | undefined>;
    try {
      const first = loadOrCreateKey(path, env);
      const a = new MemoryService({ dbPath: path, fullTextIndex: false, redactLedgerContent: true, encryptionKey: first.key });
      a.upsert(ROWS[0]!);
      a.close();

      // A second process: same key file, same database.
      const second = loadOrCreateKey(path, env);
      assert.ok(second.key.equals(first.key), "the key file did not round-trip");
      const b = new MemoryService({ dbPath: path, fullTextIndex: false, redactLedgerContent: true, encryptionKey: second.key });
      assert.equal(b.allNodesAsNodes().find((n) => n.id === "f1")?.content, ROWS[0]!.content, "the reopened database did not decrypt");
      b.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
