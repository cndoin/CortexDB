import { cosineSimilarity, embeddingKey, LOCAL_EMBEDDING_MODELS, unpackVector, type LocalEmbeddingModel } from "../engine/embedder.js";
import { canSupersede, typeOf } from "../engine/memory-types.js";
import { isCurrentlyTrue, toMillis } from "../engine/temporal.js";
import type { MemoryService } from "./service.js";

const maxMemories = 500;
const maxPairs = 50;
const minimumSimilarity = 0.9;

export function previewSemanticDuplicates(service: MemoryService, model: LocalEmbeddingModel, now: number) {
  const { dtype, dimensions } = LOCAL_EMBEDDING_MODELS[model];
  const cacheModel = `${model}@${dtype}`;
  const keyFor = (text: string) => embeddingKey(`${cacheModel}:${dimensions}`, text);
  const capture = service.store.db.transaction(() => {
    const archived = new Set(service.store.db.prepare(
      "SELECT id FROM memory_nodes WHERE archived_at IS NOT NULL",
    ).pluck().all() as string[]);
    const live = service.allNodesAsNodes().filter((node) =>
      !node.session_id?.startsWith("scoped-task:") && !node.is_guardrail && !archived.has(node.id) && canSupersede(node, node).allowed &&
      isCurrentlyTrue(node, now) && (toMillis(node.recorded_at) ?? Infinity) <= now,
    );
    const nodes = live.sort((a, b) => b.recorded_at.localeCompare(a.recorded_at) || a.id.localeCompare(b.id)).slice(0, maxMemories);
    const rows = service.store.loadEmbeddings([...new Set(nodes.map((node) => keyFor(node.content)))]);
    return { nodes, rows, omittedMemories: live.length - nodes.length };
  });
  const { nodes, rows, omittedMemories } = capture();
  const groups = new Map<string, { id: string; normalizedText: string; vector: Float32Array }[]>();
  let cached = 0;
  for (const node of nodes) {
    const buffer = rows.get(keyFor(node.content));
    if (!buffer || buffer.length !== dimensions * Float32Array.BYTES_PER_ELEMENT) continue;
    cached++;
    const key = JSON.stringify([node.topic, node.session_id, typeOf(node)]);
    const group = groups.get(key) ?? [];
    group.push({ id: node.id, normalizedText: node.content.normalize("NFC").trim().replace(/\s+/g, " "), vector: unpackVector(buffer) });
    groups.set(key, group);
  }

  const pairs: { ids: [string, string]; similarity: number }[] = [];
  for (const group of groups.values()) {
    for (let left = 0; left < group.length; left++) {
      for (let right = left + 1; right < group.length; right++) {
        const a = group[left];
        const b = group[right];
        if (a.normalizedText === b.normalizedText) continue;
        const similarity = cosineSimilarity(a.vector, b.vector);
        if (similarity >= minimumSimilarity) pairs.push({ ids: [a.id, b.id], similarity });
      }
    }
  }
  pairs.sort((a, b) => b.similarity - a.similarity || a.ids[0].localeCompare(b.ids[0]) || a.ids[1].localeCompare(b.ids[1]));
  return {
    model: cacheModel, similarity_threshold: minimumSimilarity, scanned: nodes.length,
    cached, missing_cache: nodes.length - cached, outside_sample: omittedMemories,
    pair_count: pairs.length, pairs: pairs.slice(0, maxPairs),
  };
}
