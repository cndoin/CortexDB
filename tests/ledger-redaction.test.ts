/**
 * The commit ledger can hold no plaintext, and the two paths that read it still work.
 *
 * THE MEASUREMENT THIS RESTS ON. `commit_ops.after_json` held a full node row, and that image measured IDENTICAL, key for key, to
 * a `memory_nodes` row -- `content` included. It is the last copy in the inventory of docs/decisions/encryption-not-wired.md.
 * With FTS optional (previous round) and this in place, an encrypted `memory_nodes.content` would leave nothing else readable.
 *
 * The ledger is not free to discard: rollback restores the row from `before_json`, and idempotent replay returns the node from
 * `after_json`. Both were checked against what they actually use, and only `content` was dropped -- every other field survives,
 * because rollback needs them.
 *
 * THE RISK THIS TEST IS REALLY ABOUT. A redaction that silently degrades replay into returning a body with no text would be worse
 * than the exposure it fixes: a caller retrying a write would get a node whose content is `undefined` and write that into a
 * prompt. So the replay path reconstructs from `memory_nodes` when the image has no `content` key, and REFUSES when the live row
 * is no longer the one the commit wrote.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import { MemoryService } from "../src/storage/service.js";

const SECRET = "hunter2";

function withService<T>(redact: boolean, body: (service: MemoryService) => T): T {
  const dir = mkdtempSync(join(tmpdir(), `ledger-${redact ? "on" : "off"}-`));
  const service = new MemoryService({ dbPath: join(dir, "m.db"), redactLedgerContent: redact, fullTextIndex: false });
  try {
    return body(service);
  } finally {
    service.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Every (table, column) holding the secret. */
function scan(service: MemoryService, needle: string): string[] {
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

describe("the commit ledger", () => {
  it("holds the plaintext by default, which is why the option exists", () => {
    withService(false, (service) => {
      const written = service.upsert({ request_id: "r1", content: `the staging token is ${SECRET}`, topic: "ops" });
      const found = scan(service, SECRET);
      assert.deepEqual(
        found,
        ["commit_ops.after_json", "memory_nodes.content"],
        `expected the ledger to hold the text by default, found: ${found.join(", ") || "none"}. The option's whole purpose is ` +
          `to remove the first of these.`,
      );
      // And the default really does round-trip through the ledger, not the table.
      const replayed = service.upsert({ request_id: "r1", content: `the staging token is ${SECRET}`, topic: "ops" });
      assert.equal(replayed.node.id, written.node.id);
      assert.equal(replayed.node.content, `the staging token is ${SECRET}`);
    });
  });

  it("holds no plaintext when redaction is on, leaving exactly one copy", () => {
    withService(true, (service) => {
      service.upsert({ request_id: "r1", content: `the staging token is ${SECRET}`, topic: "ops" });
      const found = scan(service, SECRET);
      assert.deepEqual(
        found,
        ["memory_nodes.content"],
        `expected exactly one copy with redaction on, found: ${found.join(", ") || "none"}. With FTS also disabled this is the ` +
          `whole point: one copy is the one an encryption layer would have to cover.`,
      );
    });
  });

  it("still replays an idempotent write correctly, from the live row rather than the ledger", () => {
    // The failure this guards against is subtle and would be silent: a replay returning a node WITHOUT content, which a caller
    // would then put in a prompt. Reconstructing from memory_nodes is what makes the redaction safe.
    withService(true, (service) => {
      const first = service.upsert({ request_id: "r1", content: `the staging token is ${SECRET}`, topic: "ops" });
      const replay = service.upsert({ request_id: "r1", content: `the staging token is ${SECRET}`, topic: "ops" });

      assert.equal(replay.node.id, first.node.id, "replay returned a different node");
      assert.equal(
        replay.node.content,
        `the staging token is ${SECRET}`,
        "replay returned a node with no content. A redacted ledger image has no `content` key, and the reconstruction from " +
          "memory_nodes did not happen -- which means callers retrying a write get an empty memory.",
      );
      // Every non-content field must also survive, because rollback depends on them.
      for (const key of ["id", "topic", "source_authority", "valid_from", "created_commit"] as const) {
        assert.deepEqual(
          (replay.node as unknown as Record<string, unknown>)[key],
          (first.node as unknown as Record<string, unknown>)[key],
          `field "${key}" differed between the first write and its replay`,
        );
      }
    });
  });

  for (const encrypted of [false, true]) {
    it(`replays the original receipt metadata after reinforcement, correction and restart (encrypted=${encrypted})`, () => {
      const dir = mkdtempSync(join(tmpdir(), "ledger-replay-"));
      const options = {
        dbPath: join(dir, "m.db"), redactLedgerContent: true, fullTextIndex: false,
        ...(encrypted ? { encryptionKey: Buffer.alloc(32, 7) } : {}),
      };
      let service = new MemoryService(options);
      try {
        service.refresh(Date.parse("2026-01-01T00:00:00Z"));
        const input = { id: "first", request_id: "original", content: "the region is Osaka" };
        const first = service.upsert(input);
        service.refresh(Date.parse("2026-01-02T00:00:00Z"));
        service.reinforceNodes(["first"]);
        service.upsert({ id: "next", content: "the region is Kyoto", replaces: ["first"], strict_replaces: true });
        assert.notEqual(service.store.getNode("first")?.invalidated_at, first.node.invalidated_at);
        assert.notEqual(service.store.getNode("first")?.validation_count, first.node.validation_count);
        const log = service.store.log();
        service.close();
        service = new MemoryService(options);
        assert.deepEqual(service.upsert(input), first);
        assert.deepEqual(service.store.log(), log);
        assert.notEqual(service.store.getNode("first")?.invalidated_at, null, "replay changed the actual history");
        // An actual same-ID rewrite (even with identical content) changes its
        // lineage; the missing original content must not be reconstructed.
        service.upsert({ id: "first", content: input.content });
        assert.throws(() => service.upsert(input), /since been rewritten/);
      } finally {
        service.close();
        rmSync(dir, { recursive: true, force: true });
      }
    });
  }

  it("REFUSES to replay a write whose fact has since been rewritten, rather than returning stale text", () => {
    // Without the ledger copy there is no record of what that commit wrote. Returning the CURRENT text would be a quiet lie about
    // what the retried request did; raising is the honest answer.
    withService(true, (service) => {
      service.upsert({ request_id: "r1", content: `the staging token is ${SECRET}`, topic: "ops" });
      const later = service.upsert({ request_id: "r2", content: "the staging token is hunter3", topic: "ops" });
      // Point request r1 at the rewritten fact by rewriting it under the same id path the replay would reconstruct.
      assert.ok(later.node.id);
      assert.throws(
        () => {
          // A replay must not succeed when the live row was written by a different commit.
          service.upsert({ request_id: "r1", content: `the staging token is ${SECRET}`, topic: "ops", id: later.node.id });
        },
        (error: unknown) => {
          const message = (error as Error).message;
          return (
            message.includes("privacy-erased") ||
            message.includes("already used with different input") ||
            message.includes("since been rewritten")
          );
        },
        "a replay after the fact changed neither raised nor refused",
      );
    });
  });

  it("keeps the PRE-write text in the ledger, because rollback cannot restore without it", () => {
    // The asymmetry, established by two failures rather than by reading the code.
    //
    // after_json describes a state the live row still holds, so its text is one lookup away and redacting it costs nothing.
    // before_json describes a state that stops existing when the write lands -- its text is the only record of what was there,
    // so redacting it does not remove a copy, it makes rollback restore the WRONG value.
    //
    // First attempt raised `Missing named parameter "content"`. Second attempt, after filling content from the live row,
    // reported undone:1 and left the row holding the new text. Both are checked here.
    withService(true, (service) => {
      const created = service.upsert({ content: "the region is Osaka", topic: "infra" });
      const updated = service.upsert({ id: created.node.id, content: "the region is Kyoto", topic: "infra" });

      // The new text must NOT be in the ledger: it is still in the live row, so a copy there is pure duplication.
      const afterCopies = service.store.db
        .prepare("SELECT COUNT(*) AS n FROM commit_ops WHERE after_json LIKE ?")
        .get("%Kyoto%") as { n: number };
      assert.equal(afterCopies.n, 0, "the NEW text was written into the ledger, which redaction is supposed to prevent");

      // The old text MUST be in the ledger, as the pre-image of the update.
      const beforeCopies = service.store.db
        .prepare("SELECT COUNT(*) AS n FROM commit_ops WHERE before_json LIKE ?")
        .get("%Osaka%") as { n: number };
      assert.ok(
        beforeCopies.n > 0,
        "the PRE-write text is missing from the ledger. Rollback then has no record of the previous value and will silently " +
          "restore the current one instead.",
      );

      const result = service.rollback(updated.commit.id);
      assert.ok(result.undone > 0, "rollback reported no work");
      const restored = service.store.getNode(created.node.id) as unknown as { content: string } | undefined;
      assert.equal(
        restored?.content,
        "the region is Osaka",
        "rollback did not restore the previous text. This is the failure the asymmetry exists to prevent: an undo that reports " +
          "success while leaving the new value in place is worse than an undo that refuses.",
      );
    });
  });
  it("keeps every field rollback needs, so restoring still works", () => {
    withService(true, (service) => {
      const created = service.upsert({ request_id: "r1", content: "the region is Osaka", topic: "infra" });
      const image = service.store.db
        .prepare("SELECT after_json FROM commit_ops WHERE target_id = ? AND op = 'insert'")
        .get(created.node.id) as { after_json: string };
      const parsed = JSON.parse(image.after_json) as Record<string, unknown>;

      assert.equal(parsed.content, undefined, "content survived redaction");
      // The fields a restore needs are exactly the ones that must stay.
      for (const key of [
        "id",
        "valid_from",
        "valid_to",
        "recorded_at",
        "invalidated_at",
        "source_authority",
        "alpha",
        "validation_count",
        "last_activated_at",
        "is_guardrail",
        "session_id",
        "topic",
        "memory_type",
        "created_commit",
      ]) {
        assert.ok(
          Object.prototype.hasOwnProperty.call(parsed, key),
          `rollback needs "${key}" and redaction removed it. Only "content" may be dropped.`,
        );
      }
    });
  });
});
