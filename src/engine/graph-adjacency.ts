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
