/**
 * Does the RRF guardrail fusion actually contribute, now that the seed path has changed?
 *
 * Reported honestly either way. If fusion does not move the number, the module is dead weight
 * and the README should say so rather than presenting it as a working feature.
 */
import { generateCorpus } from "../src/benchmark/corpus.js";
import { MemoryService } from "../src/storage/service.js";
import { loadNeuralEmbedder } from "../src/engine/embedder.js";

const corpus = generateCorpus({ noiseRecords: 5000 });
const service = new MemoryService({ dbPath: ":memory:" });

const indexById = new Map<number, string>();
const rows = corpus.facts.map((fact, i) => {
  const id = `mem_${String(i).padStart(6, "0")}`;
  indexById.set(i, id);
  return {
    id,
    content: fact.content,
    source: (fact.is_guardrail ? "USER_STATED" : "AI_INFERRED") as "USER_STATED" | "AI_INFERRED",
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

const embedder = await loadNeuralEmbedder({ cacheDir: "./models" });
await service.useEmbedder(embedder);

const clock = Math.max(...corpus.facts.map((fact) => fact.at));
const guardrailQueries = corpus.queries.filter((q) => q.kind === "guardrail");

// The service always fuses (fuseGuardrails defaults to true via retrieve). To compare, drive
// the engine directly through a locally built index.
const { indexCorpus, retrieve } = await import("../src/engine/tc-synppr.js");
const { DEFAULT_CONFIG } = await import("../src/engine/types.js");
const { embeddingKey } = await import("../src/engine/embedder.js");

const nodes = (service.store.allNodes(true) as Record<string, unknown>[]).map((row) => ({
  id: String(row.id),
  content: String(row.content),
  valid_from: String(row.valid_from),
  invalidated_at: row.invalidated_at === null ? null : String(row.invalidated_at),
  source_authority: String(row.source_authority) as never,
  alpha: Number(row.alpha),
  last_activated_at: String(row.last_activated_at),
  activation_count: Number(row.activation_count),
  is_guardrail: Number(row.is_guardrail) === 1,
  session_id: String(row.session_id),
  topic: String(row.topic),
  validation_count: Number(row.validation_count),
  created_commit: Number(row.created_commit),
}));

const edges = (service.store.allEdges() as Record<string, unknown>[]).map((row) => ({
  id: Number(row.id),
  from_id: String(row.from_id),
  to_id: String(row.to_id),
  kind: String(row.kind) as never,
  weight: Number(row.weight),
  coactivation_count: Number(row.coactivation_count),
}));

const vectors = await embedder.embed(nodes.map((n) => n.content));
const byNode = new Map<string, Float32Array>();
for (let i = 0; i < nodes.length; i++) byNode.set(nodes[i].id, vectors[i]);

const indices = indexCorpus(nodes, edges, byNode, embedder.model);
const config = { ...DEFAULT_CONFIG, now: clock, topK: 10, trace: false };

let on = 0;
let off = 0;
const queryVectors = await embedder.embed(guardrailQueries.map((q) => q.text));

for (let i = 0; i < guardrailQueries.length; i++) {
  const query = guardrailQueries[i];
  const qv = queryVectors[i];
  const relevant = new Set(query.relevant.map((idx) => indexById.get(idx)!));

  const withFusion = retrieve(indices, query.text, { config, queryEmbedding: qv, fuseGuardrails: true });
  const withoutFusion = retrieve(indices, query.text, { config, queryEmbedding: qv, fuseGuardrails: false });

  if (withFusion.ranked.slice(0, 10).some((e) => relevant.has(e.node.id))) on++;
  if (withoutFusion.ranked.slice(0, 10).some((e) => relevant.has(e.node.id))) off++;
}

console.log(`guardrail R@10, fusion OFF: ${off}/${guardrailQueries.length} = ${((off / guardrailQueries.length) * 100).toFixed(1)}%`);
console.log(`guardrail R@10, fusion ON:  ${on}/${guardrailQueries.length} = ${((on / guardrailQueries.length) * 100).toFixed(1)}%`);
console.log(`delta: ${on - off} queries`);

void embeddingKey;
