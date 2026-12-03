/**
 * Diagnostic: why did TC-SynPPR collapse on the migration queries?
 *
 * This reproduces one migration query and prints the seed vector, the transition plan and
 * the final ranks, so the cause is observed rather than guessed.
 */
import { MemoryService } from "../src/storage/service.js";
import { activityWeight, buildSeedVector, buildTransitions, indexCorpus, retrieve } from "../src/engine/tc-synppr.js";
import { DEFAULT_CONFIG } from "../src/engine/types.js";

const service = new MemoryService({ dbPath: ":memory:" });

service.bulkLoad([
  { id: "old", content: "Compliance records are written to the events bucket under prefix /events/.", topic: "m" },
  { id: "new", content: "Compliance records are written to the audit stream under prefix /audit/.", topic: "m" },
  { id: "noise1", content: "In an unrelated observation, the reporting job reported sixty requests per minute for billing timeout.", topic: "n" },
  { id: "noise2", content: "Compliance records must be retained for seven years.", topic: "n" },
]);

service.bulkInvalidate([{ id: "old", at: new Date(Date.now() + 1000).toISOString() }]);
service.bulkLink([{ from: "old", to: "new", kind: "REPLACED_BY" }]);

// The clock is 30 days past the facts, which is what the benchmark does.
const clock = Date.now() + 30 * 86400_000;
service.refresh(clock);

const config = { ...DEFAULT_CONFIG, now: clock };
const corpus = service.indexed;

console.log("=== activity weights");
for (const node of corpus.nodes.values()) {
  console.log(
    `  ${node.id.padEnd(8)} invalidated=${node.invalidated_at !== null ? "yes" : "no "} ` +
      `activity=${activityWeight(node, config).toFixed(6)}`
  );
}

const query = "Where does the events bucket store things?";
const seed = buildSeedVector(corpus, query, config);
console.log("\n=== seed vector for:", query);
for (const [id, value] of [...seed.entries()].sort((a, b) => b[1] - a[1])) {
  console.log(`  ${id.padEnd(8)} ${value.toFixed(6)}`);
}

const plan = buildTransitions(corpus, config);
console.log("\n=== transitions");
for (const [id, list] of plan.transitions) {
  console.log(`  ${id.padEnd(8)} -> ${JSON.stringify(list)}`);
}
console.log("  redirects:", JSON.stringify([...plan.redirects]));
console.log("  dangling:", [...plan.dangling].join(", ") || "(none)");

const trace = retrieve(corpus, query, { config });
console.log("\n=== ranked");
for (const entry of trace.ranked) {
  console.log(
    `  ${entry.node.id.padEnd(8)} score=${entry.score.toFixed(6)} raw=${entry.rawScore.toFixed(6)} seed=${entry.seedScore.toFixed(6)} via=${entry.via}`
  );
}
console.log(`\niterations=${trace.iterations} converged=${trace.converged} residual=${trace.residual.toExponential(2)}`);

service.close();
