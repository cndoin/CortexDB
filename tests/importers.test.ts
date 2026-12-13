import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { convertClaudeMem, convertGraphiti } from "../src/storage/importers.js";
import { MemoryService } from "../src/storage/service.js";

const OBSERVED = "2026-12-14T00:00:00.000Z";

describe("Graphiti / Zep migration converter", () => {
  it("preserves bi-temporal intervals, redacts secrets, and imports into MemoryService", () => {
    const payload = {
      facts: [
        {
          uuid: "g-1",
          fact: "Primary database was PostgreSQL 16.",
          group_id: "proj-a",
          valid_at: "2026-01-01T00:00:00Z",
          invalid_at: "2026-06-01T00:00:00Z",
          created_at: "2026-01-02T00:00:00Z",
        },
        {
          uuid: "g-2",
          fact: "Primary database is SQLite WAL; leaked token ghp_1234567890abcdefghijklmnopqrstuvwx1234",
          group_id: "proj-a",
          valid_at: "2026-06-01T00:00:00Z",
        },
      ],
    };
    const res = convertGraphiti(payload, { source: "zep_prod", observedAt: OBSERVED });
    assert.equal(res.document.nodes.length, 2);
    assert.equal(res.redacted, 1);
    assert.equal(res.document.nodes[0].valid_to, "2026-06-01T00:00:00.000Z");
    assert.equal(res.document.nodes[0].invalidated_at, "2026-06-01T00:00:00.000Z");
    assert.ok(!res.document.nodes[1].content.includes("ghp_1234567890"));

    const svc = new MemoryService({ dbPath: ":memory:" });
    try {
      const imported = svc.importStore(res.document);
      assert.deepEqual(imported, { inserted: 2, skipped: 0, edges: 0 });
    } finally {
      svc.close();
    }
  });

  it("enforces group scope isolation and rejects invalid intervals", () => {
    const mixed = [
      { uuid: "1", fact: "A", group_id: "g1" },
      { uuid: "2", fact: "B", group_id: "g2" },
    ];
    assert.throws(() => convertGraphiti(mixed, { source: "s", observedAt: OBSERVED }), /multiple group_id/);
    const filtered = convertGraphiti(mixed, { source: "s", group: "g1", observedAt: OBSERVED });
    assert.equal(filtered.document.nodes.length, 1);
    assert.equal(filtered.excluded, 1);

    assert.throws(
      () =>
        convertGraphiti(
          [{ uuid: "1", fact: "bad", valid_at: "2026-06-01T00:00:00Z", invalid_at: "2026-01-01T00:00:00Z" }],
          { source: "s", observedAt: OBSERVED },
        ),
      /earlier than valid_at/,
    );
  });
});

describe("Claude-Mem migration converter", () => {
  it("maps observation types to CortexDB memory types and isolates projects", () => {
    const payload = {
      observations: [
        { id: 101, title: "SQLite WAL", narrative: "Switched storage to WAL mode.", type: "decision", project: "cortex" },
        { id: 102, text: "Run migrations before restart.", type: "bugfix", project: "cortex" },
        { id: 103, text: "Never force-push main.", type: "rule", project: "cortex" },
        { id: 104, text: "Prefer concise output.", type: "preference", project: "cortex" },
      ],
    };
    const res = convertClaudeMem(payload, { source: "cm_export", observedAt: OBSERVED });
    assert.deepEqual(
      res.document.nodes.map((n) => n.memory_type),
      ["SEMANTIC", "PROCEDURAL", "CONSTRAINT", "PORTRAIT"],
    );

    const mixed = [
      { id: "1", text: "A", project: "p1" },
      { id: "2", text: "B", project: "p2" },
    ];
    assert.throws(() => convertClaudeMem(mixed, { source: "cm", observedAt: OBSERVED }), /multiple projects/);
    const scoped = convertClaudeMem(mixed, { source: "cm", project: "p2", observedAt: OBSERVED });
    assert.equal(scoped.document.nodes.length, 1);
    assert.equal(scoped.excluded, 1);
  });
});
