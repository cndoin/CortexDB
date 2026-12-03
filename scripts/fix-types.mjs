// Fix the remaining type errors.
import { readFileSync, writeFileSync } from "node:fs";

// 1. retrievers.ts: MemoryEdgeLike has optional id; indexCorpus needs a concrete MemoryEdge.
let r = readFileSync("src/benchmark/retrievers.ts", "utf8");
r = r.replace(
  `    // Uniform weights: the whole point of this baseline.
    const uniform = edges.map((edge) => ({ ...edge, weight: 1.0, kind: edge.kind }));

    this.corpus = indexCorpus(nodes, uniform);`,
  `    // Uniform weights: the whole point of this baseline. Ids are assigned positionally
    // because these edges only ever live in memory for this retriever.
    const uniform: MemoryEdge[] = edges.map((edge, i) => ({
      id: edge.id ?? i,
      from_id: edge.from_id,
      to_id: edge.to_id,
      kind: edge.kind,
      weight: 1.0,
      coactivation_count: 0,
    }));

    this.corpus = indexCorpus(nodes, uniform);`
);
r = r.replace(
  `import {
  cosine,
  IdfTable,
  weigh,
  buildTermCounts,
} from "../engine/text.js";`,
  `import {
  cosine,
  IdfTable,
  weigh,
  buildTermCounts,
} from "../engine/text.js";
import type { MemoryEdge } from "../engine/types.js";`
);
writeFileSync("src/benchmark/retrievers.ts", r, "utf8");

// 2. run-benchmark.ts: indexById is keyed by number, entries are strings.
let b = readFileSync("src/benchmark/run-benchmark.ts", "utf8");
b = b.replace(
  "  const indexById = new Map<number, string>();",
  "  const indexById = new Map<number, string>();\n  const idToIndex = new Map<string, number>();"
);
b = b.replace(
  `    const id = \`mem_\${String(i).padStart(6, "0")}\`;
    indexById.set(i, id);`,
  `    const id = \`mem_\${String(i).padStart(6, "0")}\`;
    indexById.set(i, id);
    idToIndex.set(id, i);`
);
b = b.replace(
  `    relevant: query.relevant.map((i) => indexById.get(i)!).filter(Boolean),
    stale: query.stale.map((i) => indexById.get(i)!).filter(Boolean),`,
  `    relevant: query.relevant
      .map((i) => indexById.get(i))
      .filter((id): id is string => id !== undefined),
    stale: query.stale
      .map((i) => indexById.get(i))
      .filter((id): id is string => id !== undefined),`
);
writeFileSync("src/benchmark/run-benchmark.ts", b, "utf8");

// 3. service.ts: Record<string, unknown>[] to NodeRow[] needs an explicit unknown hop.
let s = readFileSync("src/storage/service.ts", "utf8");
s = s.replaceAll(
  "(this.store.allNodes() as NodeRow[])",
  "(this.store.allNodes() as unknown as NodeRow[])"
);
s = s.replaceAll(
  "(this.store.allNodes(false) as NodeRow[])",
  "(this.store.allNodes(false) as unknown as NodeRow[])"
);
s = s.replaceAll(
  "(this.store.allNodes(true) as NodeRow[])",
  "(this.store.allNodes(true) as unknown as NodeRow[])"
);
writeFileSync("src/storage/service.ts", s, "utf8");

console.log("patched types");
