/**
 * Diagnostic: why is TC-SynPPR's NDCG lower than Static-Graph-PPR on "update" queries,
 * despite identical recall and 100% migration recall?
 *
 * Hypothesis to test: the redirect that fixes migration is HURTING update queries, because
 * a chain of 4 stages gives the final node three dead predecessors, each of which redirects
 * its whole outgoing mass into it -- and those redirects are 1-unit transitions with no
 * notion of "the query did not actually go through me".
 */
import { MemoryService } from "../src/storage/service.js";
import { retrieve } from "../src/engine/tc-synppr.js";
import { DEFAULT_CONFIG } from "../src/engine/types.js";

const service = new MemoryService({ dbPath: ":memory:" });

// One overwrite chain, 4 stages, plus a competitor that is CURRENT and lexically similar.
const base = Date.parse("2026-01-01T00:00:00Z");
const day = 86400_000;

service.bulkLoad([
  { id: "s0", content: "The billing timeout is set to thirty seconds.", topic: "billing.timeout", valid_from: new Date(base).toISOString() },
  { id: "s1", content: "The billing timeout is set to five minutes after revision 1.", topic: "billing.timeout", valid_from: new Date(base + day).toISOString() },
  { id: "s2", content: "The billing timeout is set to two hundred after revision 2.", topic: "billing.timeout", valid_from: new Date(base + 2 * day).toISOString() },
  { id: "s3", content: "The billing timeout is set to ninety seconds after revision 3.", topic: "billing.timeout", valid_from: new Date(base + 3 * day).toISOString() },
  { id: "other", content: "The billing timeout for the admin console is set to fifteen seconds.", topic: "admin.timeout", valid_from: new Date(base + 3 * day).toISOString() },
]);

service.bulkInvalidate([
  { id: "s0", at: new Date(base + day).toISOString() },
  { id: "s1", at: new Date(base + 2 * day).toISOString() },
  { id: "s2", at: new Date(base + 3 * day).toISOString() },
]);

service.bulkLink([
  { from: "s0", to: "s1", kind: "REPLACED_BY" },
  { from: "s1", to: "s2", kind: "REPLACED_BY" },
  { from: "s2", to: "s3", kind: "REPLACED_BY" },
]);

const clock = base + 3 * day + 3600_000;
service.refresh(clock);

const config = { ...DEFAULT_CONFIG, now: clock };
const corpus = service.indexed;

const query = "What is the billing timeout set to?";
const trace = retrieve(corpus, query, { config });

console.log("query:", query);
console.log("\nseeds:");
for (const seed of trace.seeds.slice(0, 6)) {
  console.log(`  ${seed.id.padEnd(7)} seed=${seed.seedScore.toFixed(6)} activity=${seed.activity.toFixed(4)}`);
}

console.log("\nranked:");
for (const entry of trace.ranked) {
  console.log(
    `  ${entry.node.id.padEnd(7)} score=${entry.score.toFixed(6)} raw=${entry.rawScore.toFixed(6)} seed=${entry.seedScore.toFixed(6)} via=${entry.via}`
  );
}

const rankOfS3 = trace.ranked.findIndex((e) => e.node.id === "s3");
console.log(`\ns3 (the correct answer) is at position ${rankOfS3 + 1}`);
console.log(`s3 nDCG contribution: ${rankOfS3 === 0 ? 1 : 1 / Math.log2(rankOfS3 + 2)}`);

service.close();
