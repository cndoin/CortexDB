import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { convertMem0 } from "../src/storage/mem0-import.js";
import { MemoryService } from "../src/storage/service.js";

const OBSERVED = "2026-12-14T00:00:00.000Z";

describe("Mem0 export migration", () => {
  it("converts a Mem0 results payload into deterministic CortexDB nodes and imports into MemoryService", () => {
    const payload = {
      results: [
        {
          id: "m-1",
          memory: "Production primary database is SQLite WAL.",
          user_id: "alice",
          created_at: "2026-11-01T10:00:00Z",
          updated_at: "2026-12-01T12:30:00Z",
        },
        {
          id: "m-2",
          memory: "Prefer dark mode in the Inspector UI.",
          user_id: "alice",
        },
      ],
    };
    const first = convertMem0(payload, { source: "prod_export", observedAt: OBSERVED });
    const second = convertMem0(payload, { source: "prod_export", observedAt: OBSERVED });

    assert.equal(first.document.nodes.length, 2);
    assert.equal(first.redacted, 0);
    assert.equal(first.excluded, 0);
    assert.deepEqual(
      first.document.nodes.map((n) => n.id),
      second.document.nodes.map((n) => n.id),
      "IDs must be deterministic across repeated imports",
    );
    assert.equal(first.document.nodes[0].valid_from, "2026-12-01T12:30:00.000Z");
    assert.equal(first.document.nodes[1].valid_from, OBSERVED);
    assert.equal(first.document.nodes[0].topic, "mem0/prod_export");
    assert.equal(first.document.nodes[0].source_authority, "AI_INFERRED");

    const service = new MemoryService({ dbPath: ":memory:" });
    try {
      const imported = service.importStore(first.document);
      assert.deepEqual(imported, { inserted: 2, skipped: 0, edges: 0 });
      const hits = service.query("SQLite WAL", { topK: 5, now: Date.parse(OBSERVED) }).ranked;
      assert.ok(hits.some((h) => h.node.id === first.document.nodes[0].id));
    } finally {
      service.close();
    }
  });

  it("refuses mixed owner scopes unless --user selects one, and filters cleanly when selected", () => {
    const mixed = [
      { id: "1", memory: "Alice prefers tabs.", user_id: "alice" },
      { id: "2", memory: "Bob prefers spaces.", user_id: "bob" },
    ];
    assert.throws(
      () => convertMem0(mixed, { source: "team", observedAt: OBSERVED }),
      /multiple owner scopes/i,
    );

    const scoped = convertMem0(mixed, { source: "team", user: "alice", observedAt: OBSERVED });
    assert.equal(scoped.document.nodes.length, 1);
    assert.equal(scoped.excluded, 1);
    assert.match(scoped.document.nodes[0].content, /Alice/);

    assert.throws(
      () => convertMem0(mixed, { source: "team", user: "charlie", observedAt: OBSERVED }),
      /No exported memories match/,
    );
  });

  it("redacts credentials during Mem0 import and rejects malformed rows or duplicates", () => {
    const withSecret = [
      { id: "s-1", memory: "Deploy token is ghp_1234567890abcdefghijklmnopqrstuvwx1234" },
    ];
    const res = convertMem0(withSecret, { source: "secrets", observedAt: OBSERVED });
    assert.equal(res.redacted, 1);
    assert.ok(!res.document.nodes[0].content.includes("ghp_1234567890"));

    assert.throws(() => convertMem0([], { source: "BAD SOURCE!", observedAt: OBSERVED }), /--source/);
    assert.throws(() => convertMem0("not-an-array", { source: "ok", observedAt: OBSERVED }), /Expected a Mem0/);
    assert.throws(() => convertMem0([null], { source: "ok", observedAt: OBSERVED }), /Invalid Mem0 record/);
    assert.throws(() => convertMem0([{ id: "1", memory: "x", user_id: 42 }], { source: "ok", observedAt: OBSERVED }), /Invalid Mem0 user/);
    assert.throws(() => convertMem0([{ id: "", memory: "x" }], { source: "ok", observedAt: OBSERVED }), /ID and memory text/);
    assert.throws(
      () => convertMem0([{ id: "dup", memory: "a" }, { id: "dup", memory: "b" }], { source: "ok", observedAt: OBSERVED }),
      /Duplicate Mem0 ID/,
    );
    assert.throws(
      () => convertMem0([{ id: "t-1", memory: "a", created_at: "2026-12-14" }], { source: "ok", observedAt: OBSERVED }),
      /Invalid Mem0 timestamp/,
    );
  });
});
