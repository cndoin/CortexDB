import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { MemoryService } from "../src/storage/service.js";
import { linkCorpusEdges } from "../src/benchmark/run-benchmark.js";
import { generateCorpus } from "../src/benchmark/corpus.js";

describe("benchmark graph edge accounting", () => {
  it("reports distinct persisted edges and duplicate attempts on real SQLite", () => {
    const service = new MemoryService({ dbPath: ":memory:" });
    try {
      service.bulkLoad([
        { id: "old", content: "The setting was blue" },
        { id: "new", content: "The setting is green" },
      ]);
      const edge = { from: "old", to: "new", kind: "REPLACED_BY" as const };
      assert.deepEqual(linkCorpusEdges(service, [edge, edge]), {
        edges: 1, edge_insert_attempts: 2, edge_unique_keys: 1, edge_duplicate_attempts: 1, edge_inserted: 1,
      });
      assert.deepEqual(linkCorpusEdges(service, [edge, edge]), {
        edges: 1, edge_insert_attempts: 2, edge_unique_keys: 1, edge_duplicate_attempts: 1, edge_inserted: 0,
      });
    } finally {
      service.close();
    }
  });

  it("counts the fixed corpus's actual graph, not repeated chain links", () => {
    // Light fixture: builds corpus and SQLite edges only, no full retrieval run.
    const corpus = generateCorpus({ noiseRecords: 0 });
    const service = new MemoryService({ dbPath: ":memory:" });
    try {
      const id = (index: number) => `mem_${index}`;
      service.bulkLoad(corpus.facts.map((fact, index) => ({
        id: id(index), content: fact.content, valid_from: new Date(fact.at * 1000).toISOString(),
      })));
      const chains = new Map<string, { index: number; stage: number }[]>();
      for (const [index, fact] of corpus.facts.entries()) {
        if (!fact.chain_id) continue;
        const chain = chains.get(fact.chain_id) ?? [];
        chain.push({ index, stage: fact.chain_stage });
        chains.set(fact.chain_id, chain);
      }
      const automatic = [...chains.values()].flatMap((chain) => {
        chain.sort((a, b) => a.stage - b.stage);
        return chain.slice(0, -1).map((entry, index) => ({
          from: id(entry.index), to: id(chain[index + 1].index), kind: "REPLACED_BY" as const,
        }));
      });
      const links = [...automatic, ...corpus.links.map((link) => ({
        from: id(link.from), to: id(link.to), kind: link.kind,
      }))];
      assert.deepEqual(linkCorpusEdges(service, links), {
        edges: 1300, edge_insert_attempts: 1950, edge_unique_keys: 1300, edge_duplicate_attempts: 650, edge_inserted: 1300,
      });
    } finally {
      service.close();
    }
  });
});
