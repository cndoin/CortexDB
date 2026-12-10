/**
 * The commit ledger's pre-write text is sealed, and undo still restores the exact value.
 *
 * WHAT THIS CORRECTS. An earlier round kept `before_json.content` readable and called that "the price of undo", with a comment in
 * `MemoryService.ledgerImageBefore` saying the text could not be removed. That was true only while no key existed. Once a key
 * exists, the honest choice is neither "keep plaintext" nor "lose undo" — it is to seal the field and decrypt it on the way back.
 *
 * So the tests below assert three things that must all hold at once, because each pair of them has a way to be satisfied by
 * breaking the third:
 *
 *   - the pre-write text is NOT readable in the database file  (the reason to seal it)
 *   - rollback still restores the exact previous value          (the reason not to just drop it)
 *   - the after-image path still works unchanged                (so sealing before-images did not break the other direction)
 *
 * MEASURED BEFORE THIS WAS WRITTEN, and the numbers are the point: with an update from "the region is Osaka" to "the region is
 * Kyoto", BOTH strings were absent from the raw file, `before_json.content` carried the `cdbe1:` prefix, and rollback returned
 * `undone: 1` with the row holding "the region is Osaka" again.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomBytes } from "node:crypto";

import { MemoryService } from "../src/storage/service.js";
import { isEncrypted } from "../src/storage/encryption.js";

const NOW = Date.parse("2026-12-01T00:00:00.000Z");
const KEY = randomBytes(32);

function build(dir: string): { path: string; service: MemoryService } {
  const path = join(dir, "m.db");
  const service = new MemoryService({
    dbPath: path,
    encryptionKey: KEY,
    fullTextIndex: false,
    redactLedgerContent: true,
  });
  service.refresh(NOW);
  return { path, service };
}

describe("the ledger's pre-write image", () => {
  it("holds ciphertext rather than the previous text", () => {
    const dir = mkdtempSync(join(tmpdir(), "hist-seal-"));
    try {
      const { path, service } = build(dir);
      const created = service.upsert({ content: "the region is Osaka", topic: "infra" });
      service.upsert({ id: created.node.id, content: "the region is Kyoto", topic: "infra" });

      // The structural claim.
      const image = service.store.db
        .prepare("SELECT before_json FROM commit_ops WHERE op = 'update'")
        .get() as { before_json: string };
      const parsed = JSON.parse(image.before_json) as { content: string };
      assert.ok(
        isEncrypted(parsed.content),
        `before_json.content is not sealed: ${String(parsed.content).slice(0, 40)}. The pre-write text of every fact was ` +
          `readable here, which is the last plaintext copy the encryption work set out to remove.`,
      );

      // And the whole-file claim, which is what a user actually cares about: neither string appears in the bytes.
      const raw = readFileSync(path).toString("latin1");
      assert.equal(raw.includes("Osaka"), false, "the PRE-write text is still readable in the database file");
      assert.equal(raw.includes("Kyoto"), false, "the current text is readable in the database file");
      service.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("still lets rollback restore the exact previous value", () => {
    // The reason the text cannot simply be dropped: an undo that reports success while leaving the newer value in place is worse
    // than one that refuses. Sealing keeps both properties.
    const dir = mkdtempSync(join(tmpdir(), "hist-undo-"));
    try {
      const { service } = build(dir);
      const created = service.upsert({ content: "the region is Osaka", topic: "infra" });
      const updated = service.upsert({ id: created.node.id, content: "the region is Kyoto", topic: "infra" });

      const result = service.rollback(updated.commit.id);
      assert.ok(result.undone > 0, "rollback reported no work");

      const restored = service.store.getNode(created.node.id) as unknown as { content: string } | undefined;
      assert.equal(
        restored?.content,
        "the region is Osaka",
        `rollback restored "${String(restored?.content)}". A sealed before-image must be DECRYPTED on the way back in; writing ` +
          `it verbatim would put ciphertext in memory_nodes and the next read would decrypt it twice.`,
      );
      service.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("leaves the after-image path alone, so replay still works", () => {
    // Sealing before-images must not disturb the other direction, which reconstructs from the live row because after-images are
    // redacted. If this failed, the fix for one copy would have broken the other.
    const dir = mkdtempSync(join(tmpdir(), "hist-after-"));
    try {
      const { service } = build(dir);
      const first = service.upsert({ request_id: "r1", content: "the staging token is hunter2", topic: "ops" });
      const replay = service.upsert({ request_id: "r1", content: "the staging token is hunter2", topic: "ops" });

      assert.equal(replay.node.id, first.node.id, "replay returned a different node");
      assert.equal(
        replay.node.content,
        "the staging token is hunter2",
        "replay returned no content, so the after-image reconstruction broke when before-images were sealed",
      );
      service.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("changes nothing when no key is configured", () => {
    // The default path must stay byte-identical in behaviour: a plaintext database keeps readable ledger images, because there is
    // no key to seal them with and pretending otherwise would need a second encryption story.
    const dir = mkdtempSync(join(tmpdir(), "hist-nokey-"));
    try {
      const path = join(dir, "m.db");
      const service = new MemoryService({ dbPath: path, fullTextIndex: false, redactLedgerContent: true });
      service.refresh(NOW);
      const created = service.upsert({ content: "the region is Osaka", topic: "infra" });
      service.upsert({ id: created.node.id, content: "the region is Kyoto", topic: "infra" });

      const image = service.store.db
        .prepare("SELECT before_json FROM commit_ops WHERE op = 'update'")
        .get() as { before_json: string };
      const parsed = JSON.parse(image.before_json) as { content: string };
      assert.equal(parsed.content, "the region is Osaka", "a keyless database had its ledger image altered");
      service.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
