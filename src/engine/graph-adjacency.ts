import type { MemoryEdge } from "./types.js";

type Csr = { offsets: Uint32Array; entries: Uint32Array };
export type PackedAdjacency = { out: Csr; incoming: Csr };
export type EdgeLookup = { get(id: string): MemoryEdge[] | undefined };

export function buildPackedAdjacency(nodeIds: readonly string[], edges: readonly MemoryEdge[]): PackedAdjacency {
  const positions = new Map(nodeIds.map((id, index) => [id, index]));
  const out = new Uint32Array(nodeIds.length + 1);
  const incoming = new Uint32Array(nodeIds.length + 1);
  for (const edge of edges) {
    const from = positions.get(edge.from_id);
    const to = positions.get(edge.to_id);
    if (from === undefined || to === undefined) continue;
    out[from + 1]++;
    incoming[to + 1]++;
  }
  for (let i = 1; i < out.length; i++) {
    out[i] += out[i - 1];
    incoming[i] += incoming[i - 1];
  }

  const outEdges = new Uint32Array(out[nodeIds.length]);
  const inEdges = new Uint32Array(incoming[nodeIds.length]);
  const nextOut = out.slice(0, -1);
  const nextIn = incoming.slice(0, -1);
  for (const [index, edge] of edges.entries()) {
    const from = positions.get(edge.from_id);
    const to = positions.get(edge.to_id);
    if (from === undefined || to === undefined) continue;
    outEdges[nextOut[from]++] = index;
    inEdges[nextIn[to]++] = index;
  }
  return { out: { offsets: out, entries: outEdges }, incoming: { offsets: incoming, entries: inEdges } };
}

/** Remap surviving rows, keeping the edge order of a fresh build. */
export function remapPackedAdjacency(
  previousIds: readonly string[], nodeIds: readonly string[], previous: PackedAdjacency,
  edges: readonly MemoryEdge[], first: number,
): PackedAdjacency {
  const oldRows = new Map(previousIds.map((id, row) => [id, row]));
  const live = new Set(nodeIds);
  const removed = previousIds.some((id) => !live.has(id));
  // Edges with a previously missing endpoint were absent from both CSR arrays.
  // Reinsert them at their original ordinal when the endpoint becomes visible.
  const restored = new Map<string, number[]>();
  const restoredIncoming = new Map<string, number[]>();
  if (previous.out.entries.length < first) {
    for (let i = 0; i < first; i++) {
      const { from_id, to_id } = edges[i];
      if (oldRows.has(from_id) && oldRows.has(to_id)) continue;
      if (!live.has(from_id) || !live.has(to_id)) continue;
      if (!restored.has(from_id)) restored.set(from_id, []);
      if (!restoredIncoming.has(to_id)) restoredIncoming.set(to_id, []);
      restored.get(from_id)!.push(i);
      restoredIncoming.get(to_id)!.push(i);
    }
  }
  function remap(before: Csr, additions: Map<string, number[]>, opposite: "from_id" | "to_id"): Csr {
    const offsets = new Uint32Array(nodeIds.length + 1);
    const entries = new Uint32Array(first);
    let used = 0;
    for (let row = 0; row < nodeIds.length; row++) {
      const id = nodeIds[row];
      const old = oldRows.get(id);
      if (old !== undefined) {
        const start = before.offsets[old];
        const end = before.offsets[old + 1];
        if (start !== end && !removed) {
          entries.set(before.entries.subarray(start, end), used);
          used += end - start;
        } else {
          for (let j = start; j < end; j++) {
            const ordinal = before.entries[j];
            if (live.has(edges[ordinal][opposite])) entries[used++] = ordinal;
          }
        }
      }
      const extra = additions.get(id);
      if (extra) {
        entries.set(extra, used);
        used += extra.length;
        entries.subarray(offsets[row], used).sort();
      }
      offsets[row + 1] = used;
    }
    return { offsets, entries: entries.subarray(0, used) };
  }
  const mapped = {
    out: remap(previous.out, restored, "to_id"),
    incoming: remap(previous.incoming, restoredIncoming, "from_id"),
  };
  return first === edges.length ? mapped : appendPackedAdjacency(nodeIds, mapped, edges, first);
}

/** Append only new edge ordinals to an already indexed node order. */
export function appendPackedAdjacency(
  nodeIds: readonly string[], previous: PackedAdjacency, edges: readonly MemoryEdge[], first: number,
): PackedAdjacency {
  const positions = new Map(nodeIds.map((id, index) => [id, index]));
  const addedOut = new Map<number, number[]>();
  const addedIn = new Map<number, number[]>();
  function append(rows: Map<number, number[]>, row: number, index: number) {
    const entries = rows.get(row);
    if (entries) entries.push(index);
    else rows.set(row, [index]);
  }
  for (let index = first; index < edges.length; index++) {
    const edge = edges[index];
    const from = positions.get(edge.from_id);
    const to = positions.get(edge.to_id);
    if (from === undefined || to === undefined) continue;
    append(addedOut, from, index);
    append(addedIn, to, index);
  }
  function extend(before: Csr, rows: Map<number, number[]>): Csr {
    if (!rows.size) return before;
    const offsets = new Uint32Array(before.offsets.length);
    const added = [...rows.values()].reduce((sum, list) => sum + list.length, 0);
    const entries = new Uint32Array(before.entries.length + added);
    for (let row = 0; row < offsets.length - 1; row++) {
      const previous = before.entries.subarray(before.offsets[row], before.offsets[row + 1]);
      const extra = rows.get(row);
      entries.set(previous, offsets[row]);
      if (extra) entries.set(extra, offsets[row] + previous.length);
      offsets[row + 1] = offsets[row] + previous.length + (extra?.length ?? 0);
    }
    return { offsets, entries };
  }
  return { out: extend(previous.out, addedOut), incoming: extend(previous.incoming, addedIn) };
}

export function packedLookups(
  nodeIds: Iterable<string>, edges: readonly MemoryEdge[], adjacency: PackedAdjacency,
): { outEdges: EdgeLookup; inEdges: EdgeLookup } {
  const rows = new Map(Array.from(nodeIds, (id, index) => [id, index]));
  const lookup = ({ offsets, entries }: Csr): EdgeLookup => ({
    get(id) {
      const row = rows.get(id);
      if (row === undefined || offsets[row] === offsets[row + 1]) return undefined;
      const list: MemoryEdge[] = [];
      for (let index = offsets[row]; index < offsets[row + 1]; index++) list.push(edges[entries[index]]);
      return list;
    },
  });
  return { outEdges: lookup(adjacency.out), inEdges: lookup(adjacency.incoming) };
}
