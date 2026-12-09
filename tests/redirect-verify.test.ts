/**
 * The redirect index's structural verification (module 04).
 *
 * WHY THIS DESERVES ITS OWN FILE. `redirect.test.ts` proves the walk works: chains resolve, path compression
 * holds, a cycle is refused at write time. What it cannot prove is that the index DETECTS damage it did not
 * cause -- a hand-edited database, a partially restored backup, a table and a graph that disagree.
 *
 * Those are the cases a user reaches after a bad restore, and the whole point of `verify()` is to answer them
 * with a specific complaint rather than a wrong value.
 */

import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import { MemoryService } from "../src/storage/service.js";

const NOW = Date.parse("2026-06-01T12:00:00.000Z");

let dir: string;
let service: MemoryService;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "cortexdb-redirect-verify-"));
  service = new MemoryService({ dbPath: join(dir, "r.db") });
  service.refresh(NOW);
});

afterEach(() => {
  service.close();
  rmSync(dir, { recursive: true, force: true });
});

/** Write a fact and its replacement, which is what creates a REPLACED_BY edge. */
function supersede(oldContent: string, newContent: string): { oldId: string; newId: string } {
  const first = service.upsert({ content: oldContent });
  const second = service.upsert({ content: newContent, replaces: [first.node.id] });
  return { oldId: first.node.id, newId: second.node.id };
}

describe("verify reports a healthy index as healthy", () => {
  it("passes on a chain it built itself", () => {
    // The control. A verifier that always complains is as useless as one that never does.
    supersede("the billing timeout is thirty seconds", "the billing timeout is ninety seconds");

    const report = service.redirects.verify();
    assert.equal(report.ok, true, `expected clean, got: ${report.issues.join("; ")}`);
    assert.deepEqual(report.issues, []);
    assert.ok(report.entries >= 1);
    assert.ok(report.max_chain >= 2);
  });

  it("reports a chain length that reflects the hops", () => {
    // Three versions of one fact: the chain must be three deep, and `max_chain` is what a UI shows.
    const a = service.upsert({ content: "the cache ttl is one minute" });
    const b = service.upsert({ content: "the cache ttl is five minutes", replaces: [a.node.id] });
    service.upsert({ content: "the cache ttl is one hour", replaces: [b.node.id] });

    const report = service.redirects.verify();
    assert.equal(report.ok, true);
    assert.equal(report.max_chain, 3);
  });
});

describe("verify catches damage the write path would have refused", () => {
  it("reports a successor that points at a node that does not exist", () => {
    // The case a foreign key would normally prevent, but a hand-edited or partially restored database may not
    // have one. Without this check, resolving that chain returns an id nothing can load.
    const { oldId } = supersede("the deploy target is staging", "the deploy target is production");

    // Delete the target row directly, bypassing the service so the redirect stays behind.
    service.store.db.pragma("foreign_keys = OFF");
    service.store.db.prepare("DELETE FROM memory_nodes WHERE id IN (SELECT to_id FROM memory_redirects WHERE from_id = ?)").run(oldId);

    const report = service.redirects.verify();
    assert.equal(report.ok, false);
    assert.ok(
      report.issues.some((issue) => issue.includes("redirects to a node that does not exist")),
      `expected a missing-target issue, got: ${report.issues.join("; ")}`,
    );
  });

  it("cannot hold two successors for one node, because from_id is the primary key", () => {
    // MEASURED, and stronger than I assumed. `memory_redirects.from_id` is the PRIMARY KEY, so "a node with two
    // successors" is prevented by the schema rather than by the write path -- my test tried to insert a second
    // row and hit a UNIQUE violation. The `verify()` check for it is defensive code against a schema that
    // predates this one or a hand-edited file, and that is the honest description of it.
    const { oldId } = supersede("the region is Tokyo", "the region is Osaka");
    const extra = service.upsert({ content: "the region is Frankfurt" });

    assert.throws(
      () =>
        service.store.db
          .prepare(
            `INSERT INTO memory_redirects (from_id, to_id, effective_at, recorded_at)
             VALUES (?, ?, ?, ?)`,
          )
          .run(oldId, extra.node.id, "2026-06-01T00:00:00.000Z", "2026-06-01T00:00:00.000Z"),
      /UNIQUE constraint failed/,
    );
  });
  it("reports a cycle reachable from a node", () => {
    // A cycle makes every member unanswerable, and the walk reports it rather than looping. This asserts the
    // structural check finds the same thing without walking into it.
    const a = service.upsert({ content: "the config lives in the repo" });
    const b = service.upsert({ content: "the config lives in the environment", replaces: [a.node.id] });

    // Close the loop directly: b already redirects from a, so make a redirect from b.
    service.store.db.pragma("foreign_keys = OFF");
    service.store.db
      .prepare(
        `INSERT INTO memory_redirects (from_id, to_id, effective_at, recorded_at)
         VALUES (?, ?, ?, ?)`,
      )
      .run(b.node.id, a.node.id, "2026-06-01T00:00:00.000Z", "2026-06-01T00:00:00.000Z");
    // `reset()` rather than `invalidate()`: invalidate clears the RESOLUTION cache, not the loaded table
    // snapshot, so a row inserted underneath the index stays invisible until the snapshot is dropped. That
    // distinction is documented on `reset()` and is what a rollback path uses.
    service.redirects.reset();

    const report = service.redirects.verify();
    assert.equal(report.ok, false);
    assert.ok(
      report.issues.some((issue) => issue.includes("cycle reachable from")),
      `expected a cycle issue, got: ${report.issues.join("; ")}`,
    );
    // The cycle is also reported structurally, so a UI can draw it.
    assert.ok(report.cycles.length >= 1);
  });

  it("reports a table and a graph that disagree", () => {
    // A REPLACED_BY edge with no corresponding redirect row means the two sources of truth have drifted. The
    // consequence is subtle: the graph walk follows the replacement while `resolve` does not, so the same
    // question answers differently depending on which path ran.
    supersede("the ledger uses two replicas", "the ledger uses three replicas");

    // Remove the redirect row but leave the edge.
    service.store.db.prepare("DELETE FROM memory_redirects").run();
    // `reset()` rather than `invalidate()`: invalidate clears the RESOLUTION cache, not the loaded table
    // snapshot, so a row inserted underneath the index stays invisible until the snapshot is dropped. That
    // distinction is documented on `reset()` and is what a rollback path uses.
    service.redirects.reset();

    const report = service.redirects.verify();
    assert.equal(report.ok, false);
    assert.ok(
      report.issues.some((issue) => issue.includes("disagree") || issue.includes("REPLACED_BY")),
      `expected a disagreement issue, got: ${report.issues.join("; ")}`,
    );
  });
});

describe("a cycle is refused at write time, not only detected later", () => {
  it("refuses a redirect that would close a loop", () => {
    // The prevention, as opposed to the detection above. A store that only detects cycles after they exist has
    // already answered wrongly at least once.
    const a = service.upsert({ content: "the queue is SQS" });
    const b = service.upsert({ content: "the queue is Kafka", replaces: [a.node.id] });

    const result = service.redirects.add({
      from_id: b.node.id,
      to_id: a.node.id,
      effective_at: "2026-07-01T00:00:00.000Z",
      recorded_at: "2026-07-01T00:00:00.000Z",
    });

    assert.equal(result.created, false);
    assert.ok(result.cycle, "the refusal must report the cycle it would have created");
  });

  it("refuses a self-redirect", () => {
    const a = service.upsert({ content: "the timeout is ninety seconds" });
    const result = service.redirects.add({
      from_id: a.node.id,
      to_id: a.node.id,
      effective_at: "2026-07-01T00:00:00.000Z",
      recorded_at: "2026-07-01T00:00:00.000Z",
    });
    assert.equal(result.created, false);
  });

  it("does not create a duplicate redirect", () => {
    const { oldId, newId } = supersede("the port is 8080", "the port is 9090");
    const again = service.redirects.add({
      from_id: oldId,
      to_id: newId,
      effective_at: "2026-07-01T00:00:00.000Z",
      recorded_at: "2026-07-01T00:00:00.000Z",
    });
    assert.equal(again.created, false);
  });
});
