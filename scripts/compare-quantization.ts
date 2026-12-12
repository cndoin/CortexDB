import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { cosineSimilarity, embeddingDtype, loadNeuralEmbedder, MULTILINGUAL_EMBEDDING_MODEL } from "../src/engine/embedder.js";

type Query = { id: string; query: string; documents: { text: string; score: number }[] };

async function main() {
  const [input, modelRoot, precision, output] = process.argv.slice(2);
  if (!input || !modelRoot || !precision || !output) {
    throw new Error("Expected queries.json model-directory q8|q4 results.json");
  }
  const data = readFileSync(input);
  const queries: Query[] = JSON.parse(data.toString("utf8"));
  if (!Array.isArray(queries) || !queries.length) throw new Error("Expected a non-empty list of queries");
  const model = await loadNeuralEmbedder({
    model: MULTILINGUAL_EMBEDDING_MODEL, dtype: embeddingDtype(precision),
    localModelDir: resolve(modelRoot), allowRemote: false, device: "cpu",
  });
  const trials: {
    id: string; candidates: number; relevant: number; elapsed_ms: number;
    reciprocal_rank: number; recall_at_10: number; hit_at_1: number;
  }[] = [];
  for (const { id, query, documents } of queries) {
    const relevant = documents.filter((doc) => doc.score === 1).length;
    if (!relevant || documents.some((doc) => doc.score !== 0 && doc.score !== 1)) {
      throw new Error(`Expected binary relevance with at least one positive for ${id}`);
    }
    const start = performance.now();
    const [target, ...vectors] = await model.embed([query, ...documents.map((doc) => doc.text)]);
    if (!target || vectors.length !== documents.length) throw new Error(`Incomplete embedding batch for ${id}`);
    const ranked = vectors.map((vector, index) => ({ index, similarity: cosineSimilarity(target, vector) }))
      .sort((a, b) => b.similarity - a.similarity || a.index - b.index);
    const elapsed = performance.now() - start;
    const labels = ranked.map(({ index }) => documents[index].score);
    const first = labels.indexOf(1);
    trials.push({
      id, candidates: documents.length, relevant, elapsed_ms: elapsed,
      reciprocal_rank: 1 / (first + 1),
      recall_at_10: labels.slice(0, 10).filter(Boolean).length / relevant,
      hit_at_1: labels[0],
    });
    if (trials.length % 32 === 0) console.error(model.model, trials.length, queries.length);
  }
  const average = (key: "reciprocal_rank" | "recall_at_10" | "hit_at_1") =>
    trials.reduce((sum, trial) => sum + trial[key], 0) / trials.length;
  const summary = {
    model: model.model, input_sha256: createHash("sha256").update(data).digest("hex"),
    queries: trials.length, mrr: average("reciprocal_rank"), hit_at_1: average("hit_at_1"),
    recall_at_10: average("recall_at_10"),
    p95_ms: trials.map((trial) => trial.elapsed_ms).sort((a, b) => a - b)[Math.ceil(trials.length * 0.95) - 1],
  };
  writeFileSync(output, JSON.stringify({ summary, trials }, null, 2));
  console.log(summary);
}

await main();
