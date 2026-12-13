import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { embeddingDevice, loadNeuralEmbedder, MULTILINGUAL_EMBEDDING_MODEL } from "../src/engine/embedder.js";
import { MemoryService } from "../src/storage/service.js";

const [file, root, device, output, vectorFile] = process.argv.slice(2);
if (!file || !root || !device || !output) throw new Error("Supply T2 sample, model directory, device and output");
const data = readFileSync(file);
type Question = { id: string; query: string; documents: { text: string; score: number }[] };
const questions: Question[] = JSON.parse(data.toString("utf8"));
if (!questions.length) throw new Error("No queries");
const ids = new Map<string, string>();
for (const { documents } of questions) {
  if (!documents.some(d => d.score === 1)) throw new Error("Missing positive");
  for (const { text } of documents) if (!ids.has(text)) ids.set(text, "doc-" + ids.size);
}
const now = Date.parse("2026-06-01T00:00:00Z");
const at = new Date(now).toISOString();
const service = new MemoryService({ dbPath: ":memory:", config: { now, trace: false } });
try {
  service.bulkLoad([...ids].map(([content, id]) => ({ id, content, valid_from: at, recorded_at: at })));
  const model = await loadNeuralEmbedder({
    model: MULTILINGUAL_EMBEDDING_MODEL, dtype: "q8", device: embeddingDevice(device),
    localModelDir: resolve(root), allowRemote: false,
  });
  console.error("Indexing", ids.size, "documents");
  const vectors = new Map<string, Float32Array>();
  const indexing = performance.now();
  console.error(await service.useEmbedder(vectorFile ? {
    model: model.model, dimensions: model.dimensions, isNeural: model.isNeural,
    async embed(texts) {
      const batch = await model.embed(texts);
      texts.forEach((text, i) => vectors.set(text, batch[i]));
      return batch;
    },
  } : model));
  const index_ms = performance.now() - indexing;
  function values(text: string) {
    const vector = vectors.get(text);
    if (!vector) throw Error("Missing paired vector");
    return Array.from(vector);
  }
  const corpus = vectorFile ? [...ids.keys()].map(values) : [];
  vectors.clear();
  const trials: {
    mode: string; id: string; ms: number; rank: number; top: string[];
    positives: string[]; recall: number; paths?: unknown;
  }[] = [];
  for (const { query, documents, id } of questions) {
    const positives = new Set(documents.filter(doc => doc.score === 1).map(doc => ids.get(doc.text)!));
    const order = trials.length % 4 ? ["routed", "blended"] : ["blended", "routed"];
    for (const mode of order) {
      const start = performance.now();
      const result = mode === "routed" ? await service.executeRoute(query, { now, topK: 10 })
        : await service.queryAsync(query, { now, topK: 10, seedMode: "blended" });
      const ms = performance.now() - start;
      const top = result.ranked.map(row => row.node.id);
      const rank = 1 + top.findIndex(key => positives.has(key));
      trials.push({ mode, id, ms, rank, top, positives: [...positives],
        recall: top.filter(key => positives.has(key)).length / positives.size,
        paths: "execution" in result ? result.execution : undefined });
    }
    if (trials.length % 64 === 0) console.error(trials.length / 2);
  }
  const summary = ["blended", "routed"].map(mode => {
    const rows = trials.filter(t => t.mode === mode);
    const n = rows.length;
    return { mode, queries: n, known_recall_at_10: rows.reduce((s, t) => s + t.recall, 0) / n,
      mrr_at_10: rows.reduce((s, t) => s + (t.rank ? 1 / t.rank : 0), 0) / n,
      hit_at_1: rows.filter(t => t.rank === 1).length / n,
      empty: rows.filter(t => !t.top.length).length,
      p95_ms: rows.map(t => t.ms).sort((a, b) => a - b)[Math.ceil(n * 0.95) - 1] };
  });
  const sha256 = createHash("sha256").update(data).digest("hex");
  if (vectorFile) {
    const queries = questions.map(({ id, query }) => ({ id, vector: values(query) }));
    writeFileSync(vectorFile, JSON.stringify({ sha256, model: model.model, device, corpus, queries }),
      { flag: "wx", mode: 0o600 });
  }
  writeFileSync(output, JSON.stringify({ sha256, index_ms,
    model: model.model, device, documents: ids.size, summary, trials }, null, 2));
  console.log(summary);
} finally {
  service.close();
}
