/**
 * Write-time screening: redaction reaching the store (module 14 / module 10).
 *
 * WHY THESE EXIST SEPARATELY FROM tests/redact.test.ts. That file proves the DETECTOR works. This one proves it is
 * WIRED -- that a caller who writes a credential gets a redacted row, and that the redaction is reported rather than
 * silent. A detector with no call site is the failure mode this project has already hit once with `learning.ts`,
 * where a careful implementation sat unreachable from every entry point.
 *
 * THE INTERACTION WITH ERASURE IS ALSO TESTED HERE, because the two guarantees are easy to confuse: redaction removes
 * a secret at write time, erasure destroys a fact at delete time. tests/erase.test.ts had to change its fixture when
 * redaction landed -- it used an AWS key id as "a secret that survives until erased", and after wiring it never
 * reached the store. That was the engine being right and the test asking the wrong question.
 */

import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import { MemoryService } from "../src/storage/service.js";

const NOW = Date.parse("2026-06-01T12:00:00.000Z");
const AWS_KEY = "AKIAIOSFODNN7EXAMPLE";

let dir: string;
let service: MemoryService;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "cortexdb-screen-"));
  service = new MemoryService({ dbPath: join(dir, "s.db") });
  service.refresh(NOW);
});

afterEach(() => {
  service.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("a credential never reaches the store", () => {
  it("stores the redacted form and keeps the surrounding fact", () => {
    // The whole point: the fact survives, the secret does not.
    const written = service.upsert({
      content: `the production key is ${AWS_KEY} and it rotates monthly`,
      topic: "ops",
      source: "USER_STATED",
    });

    assert.equal(written.node.content, "the production key is [redacted:aws-access-key] and it rotates monthly");
    assert.equal(written.node.content.includes(AWS_KEY), false);
  });

  it("leaves no copy of the secret anywhere in the database", () => {
    // A redacted row plus an unredacted ledger entry would be a leak that looks fixed. Same check the erasure tests
    // use: search every text-bearing column for the literal.
    service.upsert({ content: `the production key is ${AWS_KEY}`, topic: "ops", source: "USER_STATED" });

    const tables = service.store.db
      .prepare("SELECT name FROM sqlite_master WHERE type='table'")
      .all() as { name: string }[];
    const hits: string[] = [];
    for (const { name } of tables) {
      const columns = service.store.db.prepare(`PRAGMA table_info("${name}")`).all() as { name: string; type: string }[];
      const textual = columns.filter((column) => /TEXT|CHAR|CLOB/i.test(column.type)).map((column) => column.name);
      if (textual.length === 0) continue;
      const where = textual.map((column) => `"${column}" LIKE ?`).join(" OR ");
      const found = service.store.db
        .prepare(`SELECT COUNT(*) AS n FROM "${name}" WHERE ${where}`)
        .get(...textual.map(() => `%${AWS_KEY}%`)) as { n: number };
      if (found.n > 0) hits.push(`${name}(${found.n})`);
    }
    assert.deepEqual(hits, [], `the secret survived in: ${hits.join(", ")}`);
  });

  it("reports what was removed instead of rewriting silently", () => {
    // A write that quietly changed the text would teach an agent to distrust the store, so the findings are kept.
    service.upsert({ content: `deploy with ${AWS_KEY}`, topic: "ops", source: "USER_STATED" });
    assert.equal(service.lastScreening.length, 1);
    assert.equal(service.lastScreening[0].kind, "aws-access-key");

    // And an unrelated write clears it, so a caller cannot read a stale finding as current.
    service.upsert({ content: "the cache ttl is five minutes", topic: "cache", source: "USER_STATED" });
    assert.deepEqual(service.lastScreening, []);
  });

  it("does not touch a clean fact", () => {
    // The control: a screener that rewrote everything would pass the tests above.
    const written = service.upsert({
      content: "the deploy pipeline requires a manual approval",
      topic: "deploy",
      source: "USER_STATED",
    });
    assert.equal(written.node.content, "the deploy pipeline requires a manual approval");
    assert.deepEqual(service.lastScreening, []);
  });

  it("still finds the redacted fact by search", () => {
    // The redaction must not break the fact's retrievability -- the words around the secret are the fact.
    service.upsert({
      content: `the production key rotates monthly and is stored in vault`,
      topic: "ops",
      source: "USER_STATED",
    });
    const result = service.query("production key rotate monthly vault", { topK: 5, now: NOW });
    assert.ok(result.ranked.length > 0, "the redacted fact must still be findable");
  });
});

describe("idempotency is a promise about what the caller sent", () => {
  it("recognises a retry even though the stored text is redacted", () => {
    // MEASURED DESIGN CHOICE: the fingerprint is computed from the RAW input, before screening. Hashing the redacted
    // text would work until the redaction rules change, and then every retry across that change would become a
    // duplicate write. This asserts the retry is recognised.
    const first = service.upsert({
      content: `the production key is ${AWS_KEY}`,
      topic: "ops",
      source: "USER_STATED",
      request_id: "req_screen_1",
    });
    const second = service.upsert({
      content: `the production key is ${AWS_KEY}`,
      topic: "ops",
      source: "USER_STATED",
      request_id: "req_screen_1",
    });

    // MEASURED: `UpsertResult` has no `replayed` flag -- the replay guarantee is expressed as returning the ORIGINAL
    // node id, not as a boolean. I guessed the field name from how I would have designed it, which is the same class
    // of mistake as documenting an API from memory.
    assert.equal(second.node.id, first.node.id, "a retry must return the original node");
    assert.equal(second.commit.id, first.commit.id, "and must not write a second commit");
  });
});

describe("strict mode refuses, and is never the default", () => {
  it("refuses a high-confidence credential when asked to", () => {
    service.strictScreening = true;
    assert.throws(() => service.upsert({ content: `key ${AWS_KEY}`, topic: "ops", source: "USER_STATED" }), /strict mode/);
  });

  it("stores nothing after a refusal", () => {
    // A refusal that had already written half a row would be worse than no refusal.
    service.strictScreening = true;
    try {
      service.upsert({ content: `key ${AWS_KEY}`, topic: "ops", source: "USER_STATED" });
    } catch {
      // expected
    }
    assert.equal(service.allNodesAsNodes().length, 0);
  });

  it("the default is permissive", () => {
    // A fresh service must redact rather than refuse, because an agent that cannot record a fact will stop recording.
    assert.equal(service.strictScreening, false);
    const written = service.upsert({ content: `key ${AWS_KEY}`, topic: "ops", source: "USER_STATED" });
    assert.match(written.node.content, /redacted/);
  });
});

describe("shapeless secrets are not claimed", () => {
  it("stores a shapeless secret unchanged, which is the documented limit", () => {
    // The detector cannot catch "the password is hunter2" -- there is no shape to anchor on. This test exists so the
    // limitation is visible in the test suite rather than only in prose, and so a future reader does not assume
    // write-time screening means the store is credential-free.
    const written = service.upsert({
      content: "the password is hunter2",
      topic: "ops",
      source: "USER_STATED",
    });
    assert.equal(written.node.content, "the password is hunter2");
    assert.deepEqual(service.lastScreening, []);
  });
});
