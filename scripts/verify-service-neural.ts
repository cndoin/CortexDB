/**
 * Does MemoryService with an embedder attached match the benchmark's TC-SynPPR numbers?
 *
 * This is the gap the benchmark exposed: the service path scored 60.0% on guardrails while
 * the same engine driven directly scored 65.0%. If closing it works, the two agree.
 */
import { generateCorpus } from "../src/benchmark/corpus.js";
import { MemoryService } from "../src/storage/service.js";
import { loadNeuralEmbedder } from "../src/engine/embedder.js";
import { DEFAULT_CONFIG } from "../src/engine/types.js";

const corpus = generateCorpus({ noiseRecords: 5000 });
const service = new MemoryService({ dbPath: ":memory:" });

const indexById = new Map<number, string>();
const rows = corpus.facts.map((fact, i) => {
  const id = `mem_${String(i).padStart(6, "0")}`;
  indexById.set(i, id);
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

const chainMembers = new Map<string, { index: number; stage: number; id: string }[]>();
corpus.facts.forEach((fact, index) => {
  if (!fact.chain_id) return;
  const list = chainMembers.get(fact.chain_id) ?? [];
  list.push({ index, stage: fact.chain_stage, id: indexById.get(index)! });
  chainMembers.set(fact.chain_id, list);
});

const invalidations: { id: string; at: string }[] = [];
const linksToCreate: { from: string; to: string; kind: "REPLACED_BY" }[] = [];
for (const [, members] of chainMembers) {
  members.sort((a, b) => a.stage - b.stage);
  for (let i = 0; i + 1 < members.length; i++) {
    invalidations.push({
      id: members[i].id,
      at: new Date((corpus.facts[members[i].index].at + 1800) * 1000).toISOString(),
    });
    linksToCreate.push({ from: members[i].id, to: members[i + 1].id, kind: "REPLACED_BY" });
  }
}
service.bulkInvalidate(invalidations);

const allLinks = [
  ...linksToCreate,
  ...corpus.links
    .map((link) => {
      const from = indexById.get(link.from);
      const to = indexById.get(link.to);
      if (!from || !to) return null;
      return { from, to, kind: link.kind };
    })
    .filter((link): link is { from: string; to: string; kind: "REPLACED_BY" } => link !== null),
];
service.bulkLink(allLinks);

const clock = Math.max(...corpus.facts.map((fact) => fact.at));
void DEFAULT_CONFIG;

const queries = corpus.queries.filter((q) => q.kind === "guardrail");

async function measure(label: string, useNeural: boolean) {
  if (useNeural) {
    const embedder = await loadNeuralEmbedder({ cacheDir: "./models" });
    const stats = await service.useEmbedder(embedder);
    console.log(`  embedded: ${stats.computed} computed, ${stats.cached} cached`);
  }

  let hits = 0;
  for (const query of queries) {
    const result = useNeural
      ? await service.queryAsync(query.text, { topK: 10, now: clock })
      : service.query(query.text, { topK: 10, now: clock });

    const ids = result.ranked.map((entry) => entry.node.id);
    const relevant = new Set(query.relevant.map((i) => indexById.get(i)!));
    if (ids.slice(0, 10).some((id) => relevant.has(id))) hits++;
  }

  console.log(`${label}: ${hits}/${queries.length} = ${((hits / queries.length) * 100).toFixed(1)}%`);
  return hits;
}

console.log("guardrail recall through MemoryService:");
await measure("  sparse seed ", false);
await measure("  neural seed ", true);

console.log("");
console.log("benchmark reference (buildRetrievers + embeddings): 65.0%");
