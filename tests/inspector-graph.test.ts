import assert from "node:assert/strict";
import { test } from "node:test";
import { MemoryService } from "../src/storage/service.js";
import { readGraphPage } from "../app/lib/graph-page.js";

test("Inspector graph uses bounded ordered pages, preserves temporal states and decrypts through its store", () => {
  const service = new MemoryService({
    dbPath: ":memory:",
    fullTextIndex: false,
    redactLedgerContent: true,
    encryptionKey: Buffer.alloc(32, 5),
  });
  try {
    const rows = Array.from({ length: 65 }, (_, i) => ({
      id: "qa-" + String(i).padStart(3, "0"),
      content: "Synthetic paged memory " + i,
      topic: "qa",
      valid_from: "2026-01-01T00:00:00.000Z",
    }));
    service.bulkLoad(rows);
    service.bulkLink(rows.slice(1, 46).map(row => ({ from: rows[0].id, to: row.id, kind: "CAUSED_BY" })));
    service.store.setArchived(rows[1].id, "2026-01-02T00:00:00.000Z");
    service.bulkInvalidate([{ id: rows[2].id, at: "2026-01-03T00:00:00.000Z" }]);
    const raw = service.store.db.prepare("SELECT content FROM memory_nodes WHERE id = ?").get(rows[0].id) as { content: string };
    assert.notEqual(raw.content, rows[0].content);
    const first = readGraphPage(service.store, null, null, 0);
    assert.ok(first && "nodes" in first && first.nodes);
    assert.equal(first.nodes.length, 50);
    assert.equal(first.nodes[0].content, rows[0].content);
    assert.equal(first.next, rows[49].id);
    const second = readGraphPage(service.store, null, String(first.next), 0);
    assert.ok(second && "nodes" in second && second.nodes);
    assert.equal(second.nodes.length, 15);
    assert.equal(second.next, null);
    assert.equal(new Set([...first.nodes, ...second.nodes].map(n => n.id)).size, 65);
    const a = readGraphPage(service.store, rows[0].id, null, 0);
    assert.ok(a && "edges" in a && a.edges);
    assert.equal(a.edges.length, 40);
    assert.equal(a.neighbours?.find(n => n.id === rows[1].id)?.archived, true);
    assert.equal(a.neighbours?.find(n => n.id === rows[1].id)?.invalidated, false);
    assert.equal(a.neighbours?.find(n => n.id === rows[2].id)?.invalidated, true);
    assert.equal(a.neighbours?.find(n => n.id === rows[2].id)?.archived, false);
    const b = readGraphPage(service.store, rows[0].id, null, Number(a.next));
    assert.ok(b && "edges" in b && b.edges);
    assert.equal(b.edges.length, 5);
    assert.equal(b.next, null);
    assert.equal(new Set([...a.edges, ...b.edges].map(e => e.id)).size, 45);
    assert.equal(readGraphPage(service.store, "missing", null, 0), null);
  } finally {
    service.close();
  }
});
