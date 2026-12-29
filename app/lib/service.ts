/**
 * One shared service instance for the web process.
 *
 * Next dev/production can evaluate a module more than once, and every extra instance opens
 * another SQLite handle against the same file. A global cache keyed on the resolved path is
 * the standard fix.
 */

import { resolve } from "node:path";
import { databasePath } from "@/src/storage/location";
import { ENCRYPTION_IMPLIED_OPTIONS, resolveEncryption } from "@/src/storage/encryption-policy";
import { MemoryService } from "@/src/storage/service";
import { embeddingStorage } from "@/src/storage/embedding-codec";

const globalForDb = globalThis as unknown as {
  __cortexService?: MemoryService;
};

export function inspectorReadOnly(): boolean {
  const value = process.env.CORTEXDB_READ_ONLY;
  return Boolean(value && value !== "0");
}

export function getService(): MemoryService {
  if (!globalForDb.__cortexService) {
    const demo = process.env.CORTEXDB_DEMO === "1" &&
      !process.env.CORTEXDB_PATH && process.env.CORTEXDB_NAMESPACE === undefined;
    const fallback = demo && process.env.CORTEXDB_DEMO_PATH
      ? resolve(process.env.CORTEXDB_DEMO_PATH)
      : resolve(process.cwd(), "data", demo ? "demo.db" : "cortexdb.db");
    const path = databasePath(fallback);
    const readonly = inspectorReadOnly();
    const encryption = resolveEncryption(path, {
      requested: process.env.CORTEXDB_ENCRYPT === "1",
      create: !readonly,
    });
    const service = new MemoryService({
      dbPath: path,
      readonly,
      ...(readonly ? { persistGraph: false } : {}),
      embeddingStorage: embeddingStorage(process.env),
      encryptionKey: encryption.key,
      ...(encryption.seal ? ENCRYPTION_IMPLIED_OPTIONS : {}),
    });

    if (demo && !readonly) {
      service.store.db.transaction(() => {
        const { nodes, commits } = service.stats();
        if (nodes === 0 && commits === 0) seedDemo(service);
      }).immediate();
    }

    globalForDb.__cortexService = service;
  }

  return globalForDb.__cortexService;
}

function seedDemo(service: MemoryService): void {
  const now = Date.now();
  const hour = 3600_000;

  const rows = [
    { id: "mem_incident_1", content: "Checkout latency spikes correlate with peak traffic.", at: now - 30 * hour },
    { id: "mem_incident_2", content: "The regression traces to the ledger writer holding a lock too long.", at: now - 29 * hour },
    { id: "mem_incident_3", content: "Resolved by rolling out the idempotency key.", at: now - 28 * hour },

    { id: "mem_old_bucket", content: "Compliance records are written to the events bucket under prefix /events/.", at: now - 40 * hour },
    { id: "mem_new_stream", content: "Compliance records are written to the audit stream under prefix /audit/.", at: now - 6 * hour },

    { id: "mem_timeout_1", content: "The billing timeout is set to thirty seconds.", at: now - 50 * hour },
    { id: "mem_timeout_2", content: "The billing timeout is set to five minutes after revision 1.", at: now - 40 * hour },
    { id: "mem_timeout_3", content: "The billing timeout is set to two hundred after revision 2.", at: now - 20 * hour },
    { id: "mem_timeout_4", content: "The billing timeout is set to ninety seconds after revision 3.", at: now - 4 * hour },

    { id: "mem_guard_migration", content: "Never run a schema migration without taking a verified backup first.", at: now - 100 * hour },
    { id: "mem_guard_friday", content: "Never deploy on a Friday without a written rollback plan.", at: now - 100 * hour },

    { id: "mem_noise_1", content: "In an unrelated observation, the reporting job reported sixty requests per minute.", at: now - 10 * hour },
    { id: "mem_noise_2", content: "The search shard rebalancer ran on schedule without incident.", at: now - 9 * hour },
    { id: "mem_noise_3", content: "The mobile client build uses the shared design tokens.", at: now - 8 * hour },
  ];

  service.bulkLoad(
    rows.map((row) => ({
      id: row.id,
      content: row.content,
      source: row.id.startsWith("mem_guard") ? ("USER_STATED" as const) : ("AI_INFERRED" as const),
      is_guardrail: row.id.startsWith("mem_guard"),
      valid_from: new Date(row.at).toISOString(),
      topic: row.id.split("_")[1] ?? "",
    }))
  );

  // The three-hour incident chain.
  service.bulkLink([
    { from: "mem_incident_1", to: "mem_incident_2", kind: "CAUSED_BY" },
    { from: "mem_incident_2", to: "mem_incident_3", kind: "CAUSED_BY" },
  ]);

  // The vocabulary migration: the old fact is dead, and REPLACED_BY carries queries from
  // the old words to the new ones.
  service.bulkInvalidate([{ id: "mem_old_bucket", at: new Date(now - 6 * hour).toISOString() }]);
  service.bulkLink([{ from: "mem_old_bucket", to: "mem_new_stream", kind: "REPLACED_BY" }]);

  // The overwrite chain.
  service.bulkInvalidate([
    { id: "mem_timeout_1", at: new Date(now - 40 * hour).toISOString() },
    { id: "mem_timeout_2", at: new Date(now - 20 * hour).toISOString() },
    { id: "mem_timeout_3", at: new Date(now - 4 * hour).toISOString() },
  ]);
  service.bulkLink([
    { from: "mem_timeout_1", to: "mem_timeout_2", kind: "REPLACED_BY" },
    { from: "mem_timeout_2", to: "mem_timeout_3", kind: "REPLACED_BY" },
    { from: "mem_timeout_3", to: "mem_timeout_4", kind: "REPLACED_BY" },
  ]);

  // A guardrail constrains the migration.
  service.bulkLink([
    { from: "mem_guard_migration", to: "mem_timeout_4", kind: "CONSTRAINED_BY" },
    { from: "mem_guard_migration", to: "mem_new_stream", kind: "CONSTRAINED_BY" },
  ]);

  // The incident chain is the multi-hop demonstration: a query naming only the SYMPTOM
  // ("checkout latency") must reach the resolution three hops away, which never mentions
  // latency at all. Without these links the demo graph is too sparse for the walk to show
  // anything and every query returns a single node.
  service.bulkLink([
    { from: "mem_incident_1", to: "mem_guard_friday", kind: "CONSTRAINED_BY" },
  ]);

  // Cross-topic support edges. These are what make the graph walk visible in the demo: a
  // query can enter at one fact and reach a related one that shares no vocabulary with it.
  service.bulkLink([
    { from: "mem_timeout_4", to: "mem_incident_1", kind: "SUPPORTS" },
    { from: "mem_new_stream", to: "mem_guard_migration", kind: "CONSTRAINED_BY" },
    { from: "mem_incident_3", to: "mem_timeout_4", kind: "SUPPORTS" },
  ]);
}
