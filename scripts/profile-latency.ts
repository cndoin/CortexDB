/**
 * Where does the 24ms per query actually go?
 *
 * The CSR solve measures 0.75ms on a 5,000-node graph, but TC-SynPPR reports p50 = 23.78ms
 * end to end. A 30x gap needs explaining rather than being attributed vaguely to "overhead".
 */
import { generateCorpus } from "../src/benchmark/corpus.js";
import { MemoryService } from "../src/storage/service.js";
import {
  indexCorpus,
  buildSeedVector,
  buildTransitions,
  solve,
  retrieve,
} from "../src/engine/tc-synppr.js";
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
    source: (fact.is_guardrail ? "USER_STATED" : "AI_INFERRED") as "USER_STATED" | "AI_INFERRED",
    is_guardrail: fact.is_guardrail,
    session_id: fact.session,
    topic: fact.topic,
    valid_from: new Date(fact.at * 1000).toISOString(),
  };
});
service.bulkLoad(rows);

const embedder = await loadNeuralEmbedder({ cacheDir: "./models" });
const embedder2 = await loadNeuralEmbedder({ cacheDir: "./models" });
await service.useEmbedder(embedder);
void embedder2;

const clock = Math.max(...corpus.facts.map((fact) => fact.at));
const config = { ...DEFAULT_CONFIG, now: clock, topK: 10, trace: false };

// Rebuild an index WITH embeddings, mirroring the service.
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

// Build embeddings map keyed by node id.
const byNode = new Map<string, Float32Array>();
const texts = nodes.map((n) => n.content);
const vectors = await embedder.embed(texts);
for (let i = 0; i < nodes.length; i++) byNode.set(nodes[i].id, vectors[i]);

const withEmbeddings = indexCorpus(nodes, edges, byNode, embedder.model);
const sparse = indexCorpus(nodes, edges);

const queries = corpus.queries.filter((q) => q.kind !== "noise").slice(0, 80);
const sample = queries.map((q) => q.text);

function timeIt(label: string, fn: () => void): number {
  for (let i = 0; i < 3; i++) fn();
  const started = performance.now();
  for (let i = 0; i < 20; i++) fn();
  const ms = (performance.now() - started) / 20;
  console.log(`  ${label.padEnd(46)} ${ms.toFixed(3)} ms`);
  return ms;
}

console.log("per-query cost breakdown:");

const transitionPlan = buildTransitions(withEmbeddings, config);
const seed = buildSeedVector(withEmbeddings, sample[0], config);
const nodeIds = [...withEmbeddings.nodes.keys()];

timeIt("buildTransitions (rebuilt every query)", () => {
  buildTransitions(withEmbeddings, config);
});

timeIt("buildSeedVector, sparse", () => {
  buildSeedVector(sparse, sample[0], config);
});

const queryVectors: Float32Array[] = [];
for (const text of sample.slice(0, 5)) {
  queryVectors.push((await embedder.embed([text]))[0]);
}

timeIt("buildSeedVector, neural (encoding excluded)", () => {
  buildSeedVector(withEmbeddings, sample[0], config, queryVectors[0]);
});

timeIt("solve (CSR)", () => {
  solve(transitionPlan, seed, nodeIds, config);
});

let encodeMs = 0;
{
  const started = performance.now();
  const runs = 20;
  for (let i = 0; i < runs; i++) await embedder.embed([sample[i % sample.length]]);
  encodeMs = (performance.now() - started) / runs;
  console.log(`  ${"encode one query (ONNX forward pass)".padEnd(46)} ${encodeMs.toFixed(3)} ms`);
}

timeIt("full retrieve(), neural path", () => {
  retrieve(withEmbeddings, sample[0], { config, queryEmbedding: queryVectors[0] });
});

timeIt("full retrieve(), sparse path", () => {
  retrieve(sparse, sample[0], { config });
});
