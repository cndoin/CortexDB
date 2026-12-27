import type { Store } from "@/src/storage/store";

const NODE_PAGE_SIZE = 50;
const EDGE_PAGE_SIZE = 40;

function nodeSummary(row: Record<string, unknown>) {
  return {
    id: String(row.id),
    content: String(row.content ?? ""),
    topic: String(row.topic ?? ""),
    archived: row.archived_at != null,
    invalidated: row.invalidated_at != null,
  };
}

/** A snapshot of the requested graph page. Only IDs and edges are selected directly;
 * the Store resolves memory content with its configured encryption policy.
 */
export function readGraphPage(store: Store, focus: string | null, after: string | null, edgeAfter: number) {
  return store.db.transaction(() => {
    if (focus === null) {
      const rows = (after
        ? store.db.prepare("SELECT id FROM memory_nodes WHERE id > ? ORDER BY id LIMIT ?").all(after, NODE_PAGE_SIZE + 1)
        : store.db.prepare("SELECT id FROM memory_nodes ORDER BY id LIMIT ?").all(NODE_PAGE_SIZE + 1)) as { id: string }[];
      const page = rows.slice(0, NODE_PAGE_SIZE);
      const nodes = page.map(({ id }) => nodeSummary(store.getNode(id)!));
      return { nodes, next: rows.length > NODE_PAGE_SIZE ? page.at(-1)!.id : null };
    }
    const center = store.getNode(focus);
    if (!center) return null;
    const rows = store.db.prepare(
      "SELECT id, from_id, to_id, kind FROM memory_edges WHERE id > ? AND (from_id = ? OR to_id = ?) ORDER BY id LIMIT ?",
    ).all(edgeAfter, focus, focus, EDGE_PAGE_SIZE + 1) as { id: number; from_id: string; to_id: string; kind: string }[];
    const edges = rows.slice(0, EDGE_PAGE_SIZE);
    const ids = [...new Set(edges.map(edge => edge.from_id === focus ? edge.to_id : edge.from_id))].filter(id => id !== focus);
    const neighbours = ids.map(id => nodeSummary(store.getNode(id)!));
    return {
      center: nodeSummary(center),
      neighbours,
      edges,
      next: rows.length > EDGE_PAGE_SIZE ? edges.at(-1)!.id : null,
    };
  })();
}
