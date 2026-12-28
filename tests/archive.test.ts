/**
 * Archiving: the mechanism the retention report only ever recommended.
 *
 * WHAT WAS MISSING. `retention.ts` could decide `action: "archive"`, defined as "keeps it but hides it from search", and nothing
 * happened: there was no `archived_at` column, no method, and `readCorpusRows` read every row into the index. So the action was
 * a recommendation with nothing behind it.
 *
 * THE DESIGN MISTAKE THIS FILE ALSO RECORDS. The first version of `archive()` refused to archive a fact whose validity was still
 * open, copying that rule from `retention.ts`. But `evaluateRetention` already enforces it internally, so a policy can never
 * propose such an archive -- and duplicating it at the method made the feature useless:
 *
 *   - an EXPIRED fact is already absent from the ranking (the temporal filter removes it), so archiving it changed nothing;
 *   - a LIVE fact is the only case with an observable effect, and that was exactly what got refused.
 *
 * Measured: `archive(["live"])` returned `archived: 0, skipped: ["validity is still open"]` and the ranking did not change. A
 * feature that can only act where nothing changes is not a feature. The open-validity refusal was removed; the guardrail refusal
 * stayed, because hiding a safety rule from retrieval disables it.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import { MemoryService } from "../src/storage/service.js";
import { copyDatabase, inspectDatabase } from "../src/storage/maintenance.js";
import { parseExport } from "../src/storage/portability.js";

const NOW = Date.parse("2026-12-01T00:00:00.000Z");

function build(): { dir: string; service: MemoryService } {
  const dir = mkdtempSync(join(tmpdir(), "archive-"));
  const service = new MemoryService({ dbPath: join(dir, "m.db"), fullTextIndex: false });
  service.refresh(NOW);
  return { dir, service };
}

const ranked = (service: MemoryService, query: string): string[] =>
  service.query(query, { topK: 5, now: NOW }).ranked.map((entry) => entry.node.id);

describe("archiving a fact", () => {
  it("removes it from the ranking while keeping it readable", () => {
    // The observable effect, on a fact that is currently valid -- the only case where archiving can be observed at all.
    const { dir, service } = build();
    try {
      service.upsert({ id: "live", content: "the billing timeout is 28571 milliseconds", topic: "ops" });
      assert.deepEqual(ranked(service, "billing timeout"), ["live"], "the fact was not rankable before archiving");

      const result = service.archive(["live"]);
      assert.equal(result.archived, 1, `archived ${result.archived}; skipped: ${JSON.stringify(result.skipped)}`);
      assert.deepEqual(
        ranked(service, "billing timeout"),
        [],
        "the archived fact is still returned by the ranking, so archiving has no effect on search",
      );

      // Hidden from search is not gone: `getNode` and `history` must still work, or "archive" would be a soft delete.
      assert.equal(
        (service.store.getNode("live") as { content: string } | undefined)?.content,
        "the billing timeout is 28571 milliseconds",
        "the archived fact is no longer readable, which is erasure rather than archiving",
      );
      assert.ok(service.history("live").versions.length > 0, "history stopped working for an archived fact");
      service.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("REFUSES a guardrail, and the guardrail is still injected", () => {
    // The refusal that stayed. Hiding a safety rule from retrieval disables it, and a caller reaching for this method directly
    // must not be able to do what the policy layer is forbidden from proposing.
    const { dir, service } = build();
    try {
      service.upsert({ id: "rule", content: "never delete production data", topic: "ops", is_guardrail: true });
      const result = service.archive(["rule"]);

      assert.equal(result.archived, 0, "a guardrail was archived");
      assert.ok(
        result.skipped.some((entry) => entry.id === "rule" && entry.reason.includes("guardrail")),
        `the refusal did not name the guardrail: ${JSON.stringify(result.skipped)}`,
      );
      // And the consequence the refusal exists to prevent: the rule must still reach the ranking.
      assert.ok(
        ranked(service, "delete production").includes("rule"),
        "the guardrail stopped being injected after an archive attempt",
      );
      service.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("refuses an archived same-ID guardrail write without changing history or consuming the key", () => {
    const { dir, service } = build();
    try {
      service.upsert({ id: "rule", content: "ordinary memory" });
      service.archive(["rule"]);
      const before = service.store.getNode("rule");
      const history = service.store.log();
      const input = { id: "rule", content: "never delete production data", is_guardrail: true, request_id: "guardrail-archive" };
      assert.throws(() => service.upsert(input), /Restore the memory before converting/);
      assert.deepEqual(service.store.getNode("rule"), before);
      assert.deepEqual(service.store.log(), history);
      assert.equal(service.store.writeRequest(input.request_id), undefined);
      assert.deepEqual(ranked(service, "delete production"), []);
      assert.equal(service.archive(["rule"], { archived: false }).restored, 1);
      const receipt = service.upsert(input);
      assert.deepEqual(service.upsert(input), receipt);
      assert.equal(service.store.getNode("rule")?.archived_at, null);
      assert.equal(service.store.activeGuardrailRows().length, 1);
      assert.ok(ranked(service, "delete production").includes("rule"));
    } finally {
      service.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rolls back the entire bulk load if it would hide a new guardrail in the archive", () => {
    const { dir, service } = build();
    try {
      service.upsert({ id: "rule", content: "ordinary memory" });
      service.archive(["rule"]);
      const before = service.store.getNode("rule");
      const history = service.store.log();
      assert.throws(() => service.bulkLoad([
        { id: "new-unrelated", content: "must not survive a failed bulk load" },
        { id: "rule", content: "never delete production data", is_guardrail: true },
      ]), /Restore the memory before converting/);
      assert.deepEqual(service.store.getNode("rule"), before);
      assert.deepEqual(service.store.log(), history);
      assert.equal(service.store.getNode("new-unrelated"), undefined);
      assert.equal(service.store.hasAllocatedId("new-unrelated"), false);
      assert.equal(service.archive(["rule"], { archived: false }).restored, 1);
      assert.equal(service.bulkLoad([{ id: "rule", content: "never delete production data", is_guardrail: true, valid_from: new Date(NOW).toISOString() }]), 1);
      assert.ok(ranked(service, "delete production").includes("rule"));
    } finally {
      service.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rejects an archived guardrail in both the export parser and a directly constructed import", () => {
    const { dir, service } = build();
    try {
      service.upsert({ id: "rule", content: "ordinary memory" });
      service.archive(["rule"]);
      const document = service.exportStore();
      document.nodes[0].is_guardrail = true;
      assert.throws(() => parseExport(document), /invalid archive metadata/);
      const before = service.store.getNode("rule");
      assert.throws(() => service.importStore(document, { onCollision: "replace" }), /guardrail cannot be archived/i);
      assert.deepEqual(service.store.getNode("rule"), before);
    } finally {
      service.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("does not bless a historically archived guardrail as a healthy snapshot", async () => {
    const { dir, service } = build();
    try {
      const source = join(dir, "m.db"), destination = join(dir, "backup.db");
      service.upsert({ id: "rule", content: "never delete production data", is_guardrail: true });
      // Simulate a database produced by a previous version, before the same-ID
      // write refusal above. The file remains structurally valid to SQLite.
      service.store.setArchived("rule", new Date(NOW).toISOString());
      assert.equal(service.store.db.pragma("quick_check", { simple: true }), "ok");
      const inspect = inspectDatabase(source);
      assert.equal(inspect.ok, false);
      assert.ok(inspect.issues.includes("A guardrail is archived"));
      await assert.rejects(copyDatabase(source, destination), /integrity/i);
      assert.equal(existsSync(destination), false);
      assert.equal(service.archive(["rule"], { archived: false }).restored, 1);
      assert.equal(inspectDatabase(source).ok, true);
      await copyDatabase(source, destination);
      assert.equal(inspectDatabase(destination).ok, true);
    } finally {
      service.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("restores a fact to the ranking when un-archived", () => {
    // Without this the operation would be one-way, and a mistaken archive would be unrecoverable short of a rollback.
    const { dir, service } = build();
    try {
      service.upsert({ id: "live", content: "the region is Osaka", topic: "infra" });
      service.archive(["live"]);
      assert.deepEqual(ranked(service, "the region"), [], "archive did not take effect");

      const restored = service.archive(["live"], { archived: false });
      assert.equal(restored.restored, 1, `restored ${restored.restored}; skipped: ${JSON.stringify(restored.skipped)}`);
      assert.deepEqual(ranked(service, "the region"), ["live"], "the fact did not return to the ranking");
      service.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reports an idempotent call honestly instead of counting it", () => {
    // Archiving twice is not an error, but reporting `archived: 2` for one fact would make the return value useless as a check.
    const { dir, service } = build();
    try {
      service.upsert({ id: "live", content: "the region is Osaka", topic: "infra" });
      assert.equal(service.archive(["live"]).archived, 1);
      const again = service.archive(["live"]);
      assert.equal(again.archived, 0, "a second archive of the same fact was counted as work");
      assert.ok(again.skipped.some((entry) => entry.reason.includes("already archived")));

      // Restoring something that was never archived is also a no-op, reported the same way.
      const nothing = service.archive(["live"], { archived: false });
      assert.equal(nothing.restored, 1);
      const worse = service.archive(["live"], { archived: false });
      assert.equal(worse.restored, 0);
      assert.ok(worse.skipped.some((entry) => entry.reason.includes("not archived")));
      service.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reports an unknown id rather than silently ignoring it", () => {
    const { dir, service } = build();
    try {
      const result = service.archive(["nope"]);
      assert.equal(result.archived, 0);
      assert.ok(result.skipped.some((entry) => entry.id === "nope" && entry.reason.includes("no such fact")));
      service.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("leaves the retention POLICY's own refusals intact", () => {
    // The method no longer duplicates `isProtected`, so this checks the policy still applies it. If removing the duplicate had
    // also removed the original, a policy could propose archiving a live fact.
    const { dir, service } = build();
    try {
      service.upsert({ id: "live", content: "the region is Osaka", topic: "infra" });
      const report = service.planRetention(
        // `validEndedBeforeMs: 0` matches any fact whose validity has already closed; the policy has no way to name a live one.
        { rules: [{ match: { topic: "infra", validEndedBeforeMs: 0 }, action: "archive", reason: "test rule" }] },
        { now: NOW },
      );
      assert.equal(
        report.decisions.filter((entry) => entry.action === "archive").length,
        0,
        "a retention policy proposed archiving a fact whose validity is still open. That rule lives in retention.ts and must " +
          "stay there -- removing the duplicate from archive() must not have removed the original.",
      );
      service.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
