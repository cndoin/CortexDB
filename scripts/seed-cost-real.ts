/**
 * The real cost breakdown of buildSeedVector at 1M, on the real corpus, with medians.
 *
 * WHY. A synthetic replica of the inner loop (scripts/probe-cost.ts) costs 21.09 ms for 32,667 candidates x 43 terms, at 11.4 ns per
 * probe. The real buildSeedVector is ~78 ms per query by the query profile. 57 ms is therefore NOT the probe, and a faster lookup
 * layout cannot recover it -- which that same script confirmed from the other direction: precomputed integer keys and a linear
 * scan measured 0.37x, i.e. 2.7x SLOWER.
 *
 * So the cost is somewhere else in the function. The candidates it could be:
 *   1. `corpus.nodes.get(id)`            one Map probe per candidate
 *   2. `seedWeight(node, config)`        a function call, decay arithmetic
 *   3. `corpus.vectors.get(id)`          another Map probe
 *   4. the 43-term cosine walk           what probe-cost.ts modelled
 *   5. the sort and slice                ordering 32,667 scored entries
 *   6. allocation + GC                   objects pushed per candidate
 *
 * This measures all six on the real data rather than a replica, using medians because at 1M a mean reports the GC pause.
 *
 * Usage: npx tsx scripts/seed-cost-real.ts [facts]
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { MemoryService } from "../src/storage/service.js";
import { buildSeedVector, seedWeight } from "../src/engine/tc-synppr.js";

const NOW = Date.parse("2026-12-01T00:00:00.000Z");
const FACTS = Number(process.argv[2] ?? 1_000_000);

const dir = mkdtempSync(join(tmpdir(), `seedcost-${FACTS}-`));
const service = new MemoryService({ dbPath: join(dir, "s.db") });

const median = (samples: number[]): number => samples.slice().sort((a, b) => a - b)[Math.floor(samples.length / 2)]!;
const med = (label: string, fn: () => unknown, runs = 15): void => {
  const samples: number[] = [];
  for (let i = 0; i < runs; i++) {
    const started = performance.now();
    fn();
    samples.push(performance.now() - started);
  }
  console.log(`  ${label.padEnd(52)} ${median(samples).toFixed(2)} ms`);
};

try {
  service.refresh(NOW);
  service.bulkLoad(
    Array.from({ length: FACTS }, (_, i) => ({
      id: `fact_${i}`,
      content: `the billing timeout for service ${i} is ${i % 97} milliseconds and the retry policy is exponential`,
      source: "USER_STATED" as const,
      is_guardrail: false,
      session_id: `s${i % 7}`,
      topic: "ops",
      valid_from: "2025-01-01T00:00:00.000Z",
    })) as never,
  );
  const links = [];
  for (let i = 0; i < FACTS; i += 3) {
    links.push({ from: `fact_${i}`, to: `fact_${(i * 7 + 13) % FACTS}`, kind: "CAUSED_BY" as const });
  }
  service.bulkLink(links as never);
  service.indexed;
  for (let i = 0; i < 15; i++) service.query(`billing timeout service ${i}`, { topK: 10, now: NOW });

  const corpus = service.indexed as any;
  const config = { ...(service as any).config, now: NOW };
  const query = `the billing timeout for service ${Math.floor(FACTS / 3)}`;

  // Recover the exact candidate set and query terms the implementation uses, without timing anything yet.
  const cutoff = corpus.nodes.size * 0.05;
  const { weigh, buildTermCounts } = await import("../src/engine/text.js");
  const queryVector = weigh(buildTermCounts(query), corpus.idf);
  const queryTerms: [string, number][] = [...queryVector.terms.entries()];
  const candidateIds = new Set<string>();
  for (const [term] of queryTerms) {
    const posting = corpus.inverted ?? new Map<string, string[]>();
    const p = posting.get(term);
    if (!p || p.length > cutoff) continue;
    for (const id of p) candidateIds.add(id);
  }
  const ids = [...candidateIds];
  const nodes: any[] = [];
  const vectors: any[] = [];
  for (const id of ids) {
    const node = corpus.nodes.get(id);
    if (node) nodes.push(node);
    const vector = corpus.vectors.get(id);
    if (vector) vectors.push(vector);
  }

  console.log(`\n${FACTS} facts: ${candidateIds.size} candidates, ${queryTerms.length} query terms, ${nodes.length} nodes, ${vectors.length} vectors`);
  const avgTerms = vectors.reduce((sum, v) => sum + v.terms.size, 0) / Math.max(1, vectors.length);
  console.log(`  mean node vector size ${avgTerms.toFixed(1)} terms`);

  med("buildSeedVector (the whole thing)", () => buildSeedVector(corpus, query, config));

  med("corpus.nodes.get per candidate", () => {
    let acc = 0;
    for (const id of ids) if (corpus.nodes.get(id)) acc++;
    return acc;
  });

  med("seedWeight per candidate", () => {
    let acc = 0;
    for (const node of nodes) acc += seedWeight(node, config);
    return acc;
  });

  med("corpus.vectors.get per candidate", () => {
    let acc = 0;
    for (const id of ids) if (corpus.vectors.get(id)) acc++;
    return acc;
  });

  const qNorm = queryVector.norm;
  med("the 43-term cosine walk only", () => {
    let acc = 0;
    for (const vector of vectors) {
      if (vector.norm === 0) continue;
      let dot = 0;
      for (let i = 0; i < queryTerms.length; i++) {
        const other = vector.terms.get(queryTerms[i]![0]);
        if (other !== undefined) dot += queryTerms[i]![1] * other;
      }
      acc += dot / (qNorm * vector.norm);
    }
    return acc;
  });

  med("score + push into an array (alloc)", () => {
    const out: { id: string; score: number }[] = [];
    for (let i = 0; i < vectors.length; i++) {
      const vector = vectors[i]!;
      let dot = 0;
      for (let k = 0; k < queryTerms.length; k++) {
        const other = vector.terms.get(queryTerms[k]![0]);
        if (other !== undefined) dot += queryTerms[k]![1] * other;
      }
      out.push({ id: ids[i]!, score: dot / (qNorm * vector.norm) });
    }
    return out.length;
  });

  med("sort + slice(24) over the scored set", () => {
    const scored = ids.map((id, i) => ({ id, score: 1 / (i + 1) }));
    scored.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
    return scored.slice(0, 24).length;
  });
} finally {
  service.close();
  rmSync(dir, { recursive: true, force: true });
}
