import { createHmac, randomUUID } from "node:crypto";
import type Database from "better-sqlite3";
import type { ExportDocument, ExportedEdge, ExportedNode } from "./portability.js";

type Choice = "local" | "remote";
type Conflict = { key: string; reason: string; choices: Choice[] };
const identitySql = "SELECT identity FROM sync_identity WHERE slot = 1";

export function syncIdentity(db: Database.Database): string | undefined {
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='sync_identity'").get()) return;
  return db.prepare(identitySql).pluck().get() as string | undefined;
}

export function ensureSyncIdentity(db: Database.Database): void {
  db.transaction(() => {
    db.exec(`CREATE TABLE IF NOT EXISTS sync_identity (
      slot INTEGER PRIMARY KEY CHECK (slot = 1),
      identity TEXT NOT NULL
    )`);
    db.prepare("INSERT INTO sync_identity (slot, identity) VALUES (1, ?) ON CONFLICT(slot) DO NOTHING").run(randomUUID());
    db.exec(`CREATE TABLE IF NOT EXISTS sync_revision (
      slot INTEGER PRIMARY KEY CHECK (slot = 1), revision INTEGER NOT NULL
    );
    INSERT OR IGNORE INTO sync_revision (slot, revision) VALUES (1, 0);`);
    for (const table of ["memory_nodes", "memory_edges"]) {
      for (const operation of ["INSERT", "UPDATE", "DELETE"]) {
        db.exec(`CREATE TRIGGER IF NOT EXISTS sync_${table}_${operation.toLowerCase()} AFTER ${operation} ON ${table}
          BEGIN UPDATE sync_revision SET revision = revision + 1 WHERE slot = 1; END;`);
      }
    }
  }).immediate();
}

export function readSyncRevision(db: Database.Database): number {
  return db.prepare("SELECT revision FROM sync_revision WHERE slot = 1").pluck().get() as number;
}

export function planSyncMerge(
  base: ExportDocument, local: ExportDocument, remote: ExportDocument,
  options: {
    identity: string;
    key: Buffer;
    choices: ReadonlyMap<string, Choice>;
    allocated: (id: string) => boolean;
    localErased?: ReadonlySet<string>;
    remoteErased?: ReadonlySet<string>;
  },
) {
  const conflicts: Conflict[] = [];
  const unresolved: string[] = [];
  const considered = new Set<string>();
  const nodes: ExportedNode[] = [];
  const edges: ExportedEdge[] = [];
  const selectedIds = new Set(local.nodes.map(({ id }) => id));
  const localErased = options.localErased ?? new Set<string>();
  const remoteErased = options.remoteErased ?? new Set<string>();
  const eraseIds = new Set<string>();
  const digest = createHmac("sha256", options.key).update("CortexDB merge v2\0").update(options.identity);

  function decide(key: string, reason: string, canTakeRemote: boolean): Choice | undefined {
    const choices: Choice[] = canTakeRemote ? ["local", "remote"] : ["local"];
    conflicts.push({ key, reason, choices });
    considered.add(key);
    const value = options.choices.get(key);
    if (!value || !choices.includes(value)) {
      unresolved.push(key);
      return;
    }
    return value;
  }

  for (const id of [...new Set([...localErased, ...remoteErased])].sort()) {
    const key = `erase:${id}`;
    digest.update(JSON.stringify([key, localErased.has(id), remoteErased.has(id), options.choices.get(key)]) + "\n");
    if (!remoteErased.has(id) || localErased.has(id)) continue;
    if (decide(key, "replica privacy erasure", true) === "remote") {
      eraseIds.add(id);
      selectedIds.delete(id);
    }
  }

  function compare<T>(
    prefix: string, ancestor: T[], ours: T[], theirs: T[], id: (value: T) => string,
    gate: (old: T | undefined, right: T) => { reason: string; canTakeRemote: boolean } | undefined,
    schedule: (value: T) => void,
    handled: (value: T) => boolean,
  ) {
    const a = new Map(ancestor.map((value) => [id(value), value]));
    const l = new Map(ours.map((value) => [id(value), value]));
    const r = new Map(theirs.map((value) => [id(value), value]));
    const keys = [...new Set([...a.keys(), ...l.keys(), ...r.keys()])].sort();
    for (const id of keys) {
      const start = a.get(id);
      const left = l.get(id);
      const right = r.get(id);
      const [baseText, localText, remoteText] = [start, left, right].map((value) => JSON.stringify(value));
      const key = prefix + id;
      digest.update(JSON.stringify([key, baseText, localText, remoteText, options.choices.get(key)]) + "\n");
      const value = left ?? right ?? start;
      if (value !== undefined && handled(value)) continue;
      if (localText === remoteText || baseText === remoteText) continue;
      if (right === undefined || (left === undefined && start !== undefined)) {
        decide(key, "deletion requires local review", false);
        continue;
      }
      const restriction = gate(left, right);
      if (restriction) {
        if (decide(key, restriction.reason, restriction.canTakeRemote) === "remote") schedule(right);
        continue;
      }
      if (baseText !== localText && decide(key, "both replicas changed", true) !== "remote") continue;
      schedule(right);
    }
  }

  compare("node:", base.nodes, local.nodes, remote.nodes, ({ id }) => id, (left, right) => {
    if (!left && options.allocated(right.id)) return { reason: "this ID was previously allocated locally", canTakeRemote: false };
    if (left?.is_guardrail || right.is_guardrail) return { reason: "project policy change", canTakeRemote: true };
  }, (node) => {
    nodes.push(node);
    selectedIds.add(node.id);
  }, ({ id }) => localErased.has(id) || remoteErased.has(id));

  const edgeId = ({ from, to, kind }: ExportedEdge) => JSON.stringify([from, to, kind]);
  compare("edge:", base.edges, local.edges, remote.edges, edgeId, (_left, right) => {
    if (!selectedIds.has(right.from) || !selectedIds.has(right.to)) {
      return { reason: "a relationship endpoint is missing from the merged corpus", canTakeRemote: false };
    }
  }, (edge) => edges.push(edge), ({ from, to }) =>
    localErased.has(from) || localErased.has(to) || remoteErased.has(from) || remoteErased.has(to));
  for (const key of options.choices.keys()) {
    if (!considered.has(key)) throw new Error("A resolution does not match a current conflict. Preview the merge again.");
  }

  return { nodes, edges, eraseIds: [...eraseIds], conflicts, unresolved, receipt: digest.digest("hex") };
}
