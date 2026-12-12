import { createHash } from "node:crypto";
import type Database from "better-sqlite3";
import { appendPackedAdjacency, buildPackedAdjacency, remapPackedAdjacency, type PackedAdjacency } from "../engine/graph-adjacency.js";
import type { MemoryEdge } from "../engine/types.js";

const FORMAT = 3;
const HEADER_BYTES = 12;
type SnapshotStatus = "loaded" | "rebuilt" | "extended" | "remapped" | "reused" | "memory-only";

function fingerprint(ids: readonly string[], edges: readonly MemoryEdge[], prefixLength?: number) {
  const hash = createHash("sha256");
  hash.update(`graph-csr-${FORMAT}:${ids.length}\n`);
  // JSON framing preserves arbitrary IDs and edge order. Edge weights belong to
  // the current corpus and do not change which row or position an edge occupies.
  for (const id of ids) hash.update(JSON.stringify(id) + "\n");
  const edgeHash = createHash("sha256");
  let prefix: string | undefined;
  for (const [index, edge] of edges.entries()) {
    if (index === prefixLength) prefix = edgeHash.copy().digest("hex");
    edgeHash.update(JSON.stringify([edge.from_id, edge.to_id]) + "\n");
  }
  const topology = edgeHash.digest("hex");
  if (prefixLength === edges.length) prefix = topology;
  return { key: hash.update(topology).digest("hex"), prefix, topology };
}

function encode(graph: PackedAdjacency): Buffer {
  const arrays = [graph.out.offsets, graph.out.entries, graph.incoming.offsets, graph.incoming.entries];
  const data = Buffer.allocUnsafe(HEADER_BYTES + 4 * arrays.reduce((sum, array) => sum + array.length, 0));
  data.writeUInt32LE(FORMAT, 0);
  data.writeUInt32LE(graph.out.offsets.length - 1, 4);
  data.writeUInt32LE(graph.out.entries.length, 8);
  let offset = HEADER_BYTES;
  for (const array of arrays) {
    for (const value of array) {
      data.writeUInt32LE(value, offset);
      offset += 4;
    }
  }
  return data;
}

function decode(data: Buffer, nodeCount: number, edgeCount: number): PackedAdjacency | undefined {
  if (data.length < HEADER_BYTES || data.readUInt32LE(0) !== FORMAT || data.readUInt32LE(4) !== nodeCount) return;
  const used = data.readUInt32LE(8);
  if (used > edgeCount || data.length !== HEADER_BYTES + 8 * (nodeCount + 1 + used)) return;
  let offset = HEADER_BYTES;
  const read = (length: number) => {
    const result = new Uint32Array(length);
    for (let i = 0; i < length; i++, offset += 4) result[i] = data.readUInt32LE(offset);
    return result;
  };
  const out = { offsets: read(nodeCount + 1), entries: read(used) };
  const incoming = { offsets: read(nodeCount + 1), entries: read(used) };
  for (const { offsets, entries } of [out, incoming]) {
    if (offsets[0] !== 0 || offsets[nodeCount] !== used) return;
    for (let i = 0; i < nodeCount; i++) if (offsets[i] > offsets[i + 1]) return;
    for (const entry of entries) if (entry >= edgeCount) return;
  }
  return { out, incoming };
}

export class GraphSnapshot {
  private last?: { fingerprint: string; ids: string[]; topology: string; edgeCount: number; adjacency: PackedAdjacency };
  status?: SnapshotStatus;

  constructor(private readonly db: Database.Database) {}

  get(ids: readonly string[], edges: readonly MemoryEdge[], revision: number): PackedAdjacency {
    const { key, prefix, topology } = fingerprint(ids, edges, this.last?.edgeCount);
    if (this.last?.fingerprint === key) {
      this.status = "reused";
      return this.last.adjacency;
    }

    try {
      if (this.db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'graph_snapshot' AND type = 'table'").get()) {
        const raw = this.db.prepare("SELECT payload, checksum FROM graph_snapshot WHERE slot = 1 AND fingerprint = ?")
          .get(key) as { payload: Buffer; checksum: string } | undefined;
        if (raw && createHash("sha256").update(raw.payload).digest("hex") === raw.checksum) {
          const adjacency = decode(raw.payload, ids.length, edges.length);
          if (adjacency) {
            this.last = { fingerprint: key, ids: [...ids], topology, edgeCount: edges.length, adjacency };
            this.status = "loaded";
            return adjacency;
          }
        }
      }
    } catch {
      // Caches are derived. The current corpus remains the source of truth.
    }

    const previous = this.last;
    let update: SnapshotStatus;
    let adjacency: PackedAdjacency;
    if (previous && previous.topology === prefix) {
      if (previous.ids.length === ids.length && ids.every((id, i) => id === previous.ids[i])) {
        update = "extended";
        adjacency = appendPackedAdjacency(ids, previous.adjacency, edges, previous.edgeCount);
      } else {
        update = "remapped";
        adjacency = remapPackedAdjacency(previous.ids, ids, previous.adjacency, edges, previous.edgeCount);
      }
    } else {
      update = "rebuilt";
      adjacency = buildPackedAdjacency(ids, edges);
    }
    this.last = { fingerprint: key, ids: [...ids], topology, edgeCount: edges.length, adjacency };
    this.status = "memory-only";
    if (!this.db.readonly) {
      try {
        const persisted = this.db.transaction(() => {
          if (this.db.pragma("data_version", { simple: true }) !== revision) return false;
          this.db.exec(`CREATE TABLE IF NOT EXISTS graph_snapshot (
            slot INTEGER PRIMARY KEY CHECK (slot = 1),
            fingerprint TEXT NOT NULL,
            payload BLOB NOT NULL,
            checksum TEXT NOT NULL
          )`);
          const payload = encode(adjacency);
          const checksum = createHash("sha256").update(payload).digest("hex");
          this.db.prepare(`INSERT INTO graph_snapshot (slot, fingerprint, payload, checksum)
            VALUES (1, ?, ?, ?) ON CONFLICT(slot) DO UPDATE SET
              fingerprint = excluded.fingerprint, payload = excluded.payload, checksum = excluded.checksum`)
            .run(key, payload, checksum);
          return true;
        }).immediate();
        if (persisted) this.status = update;
      } catch {
        // A readonly filesystem or a competing writer may make persistence unavailable.
      }
    }
    return adjacency;
  }
}
