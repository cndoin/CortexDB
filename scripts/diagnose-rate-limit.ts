/**
 * Diagnostic: why does mem_000799 outrank mem_000015 for
 * "What is the billing rate limit set to?" inside the real benchmark corpus?
 *
 * Prints the seed scores and final ranks for exactly the nodes involved.
 */
import { MemoryService } from "../src/storage/service.js";
import { buildSeedVector, retrieve } from "../src/engine/tc-synppr.js";
import { DEFAULT_CONFIG } from "../src/engine/types.js";
import { generateCorpus } from "../src/benchmark/corpus.js";

const corpus = generateCorpus({ noiseRecords: 0 });
const service = new MemoryService({ dbPath: ":memory:" });

const ids: string[] = [];
const rows = corpus.facts.map((fact, i) => {
  const id = `mem_${String(i).padStart(6, "0")}`;
  ids.push(id);
  return {
    id,
    content: fact.content,
    source: (fact.is_guardrail ? "USER_STATED" : "AI_INFERRED") as
      | "USER_STATED"
      | "AI_INFERRED",
    is_guardrail: fact.is_guardrail,
    session_id: fact.session,
    topic: fact.topic,
    valid_from: new Date(fact.at * 1000).toISOString(),
  };
});

service.bulkLoad(rows);

// Invalidate chain stages and link them, exactly as the benchmark does.
const chainMembers = new Map<string, { index: number; stage: number; id: string }[]>();
corpus.facts.forEach((fact, index) => {
  if (!fact.chain_id) return;
  const list = chainMembers.get(fact.chain_id) ?? [];
  list.push({ index, stage: fact.chain_stage, id: ids[index] });
  chainMembers.set(fact.chain_id, list);
});

const invalidations: { id: string; at: string }[] = [];
const links: { from: string; to: string; kind: "REPLACED_BY" }[] = [];

for (const [, members] of chainMembers) {
  members.sort((a, b) => a.stage - b.stage);
  for (let i = 0; i + 1 < members.length; i++) {
    const current = members[i];
    const next = members[i + 1];
    invalidations.push({
      id: current.id,
      at: new Date((corpus.facts[current.index].at + 1800) * 1000).toISOString(),
    });
    links.push({ from: current.id, to: next.id, kind: "REPLACED_BY" });
  }
}

service.bulkInvalidate(invalidations);
service.bulkLink(links);

const endOfTimeline = Math.max(...corpus.facts.map((fact) => fact.at));
const clock = endOfTimeline * 1000;
service.refresh(clock);

const config = { ...DEFAULT_CONFIG, now: clock, topK: 10 };
const indexed = service.indexed;

const query = "What is the billing rate limit set to?";
const seed = buildSeedVector(indexed, query, config);

console.log(`query: ${query}\n`);
console.log("seed scores for the nodes involved:");
for (const id of ["mem_000015", "mem_000799", "mem_000407", "mem_000003"]) {
  const node = indexed.nodes.get(id);
  console.log(
    `  ${id}  seed=${(seed.get(id) ?? 0).toFixed(6)}  ` +
      `invalidated=${node?.invalidated_at !== null}  ` +
      `content="${node?.content.slice(0, 70)}"`
  );
}

const trace = retrieve(indexed, query, { config });
console.log("\nfull ranked top 10:");
for (let i = 0; i < trace.ranked.length; i++) {
  const entry = trace.ranked[i];
  console.log(
    `  ${i + 1}. ${entry.node.id}  score=${entry.score.toFixed(6)} seed=${entry.seedScore.toFixed(6)} via=${entry.via}`
  );
}

console.log("\nseeds the query actually landed on (top 8 of " + trace.seeds.length + "):");
for (const entry of trace.seeds.slice(0, 8)) {
  console.log(`  ${entry.id}  ${entry.seedScore.toFixed(6)}`);
}

console.log(`\nredirects fired: ${trace.redirects.length}`);
console.log(`iterations=${trace.iterations} converged=${trace.converged}`);

service.close();
