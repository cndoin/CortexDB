import { MemoryService } from "../src/storage/service.js";
import { buildSeedVector } from "../src/engine/tc-synppr.js";
import { DEFAULT_CONFIG } from "../src/engine/types.js";
import { buildTermCounts, weigh, cosine } from "../src/engine/text.js";

const service = new MemoryService({ dbPath: ":memory:" });
const now = Date.now();

service.bulkLoad([
  { id: "mem_incident_1", content: "Checkout latency spikes correlate with peak traffic." },
  { id: "mem_incident_2", content: "The regression traces to the ledger writer holding a lock too long." },
  { id: "mem_incident_3", content: "Resolved by rolling out the idempotency key." },
  { id: "mem_old_bucket", content: "Compliance records are written to the events bucket under prefix /events/." },
  { id: "mem_new_stream", content: "Compliance records are written to the audit stream under prefix /audit/." },
  { id: "mem_timeout_4", content: "The billing timeout is set to ninety seconds after revision 3." },
  { id: "mem_guard_migration", content: "Never run a schema migration without taking a verified backup first.", source: "USER_STATED" },
  { id: "mem_noise_1", content: "In an unrelated observation, the reporting job reported sixty requests per minute." },
]);

service.refresh(now);
const corpus = service.indexed;
const config = { ...DEFAULT_CONFIG, now };

const query = "Where does the events bucket store things?";
const qv = weigh(buildTermCounts(query), corpus.idf);

console.log("raw similarities:");
const rows: { id: string; sim: number }[] = [];
for (const node of corpus.nodes.values()) {
  const v = corpus.vectors.get(node.id);
  const sim = v ? cosine(qv, v) : 0;
  rows.push({ id: node.id, sim });
}
rows.sort((a, b) => b.sim - a.sim);
for (const row of rows) {
  console.log(`  ${row.id.padEnd(22)} ${row.sim.toFixed(6)}`);
}

const best = rows[0].sim;
console.log(`\nbest=${best.toFixed(6)}`);
console.log(`relative floor (0.15*best) = ${(best * 0.15).toFixed(6)}`);
console.log(`absolute floor           = 0.02`);
console.log(`effective floor          = ${Math.max(0.02, best * 0.15).toFixed(6)}`);
console.log(`survivors: ${rows.filter((r) => r.sim >= Math.max(0.02, best * 0.15)).length}`);

const seed = buildSeedVector(corpus, query, config);
console.log(`\nseed vector: ${seed.size} entries`);
for (const [id, v] of seed) console.log(`  ${id} ${v.toFixed(6)}`);

service.close();
