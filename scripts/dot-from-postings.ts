/**
 * Can the per-candidate cosine be replaced by accumulation along the inverted postings, BIT-IDENTICALLY?
 *
 * WHY THIS QUESTION. Measured at 1M on profile-scale's own corpus: buildSeedVector is 96 ms of a 133 ms query, and inside
 * it `cosine` is 44.67 ms across 32,667 candidates while nodes.get is 3.93 ms and vectors.get is 4.08 ms. Two earlier rounds
 * optimised those two lookups; this measurement says the lookups were never the cost. Each cosine iterates the query's 42
 * terms and does a Map.get in the node's 100-term map, so the real work is 1.37 million string hash lookups.
 *
 * The alternative iterates the inverted index instead: for each query term, walk its posting list and add the product to an
 * accumulator per node. No per-candidate lookups at all.
 *
 * BIT-IDENTITY IS THE QUESTION, NOT SPEED. cosine() iterates the SMALLER map and accumulates in that map's order. The query
 * here has 42 terms and nodes have 100, so `small` is the query and the accumulation order is the query's term order. The
 * posting-driven loop visits query terms in the same order and adds to the same nodes, so for every node the partial sums
 * line up in the same sequence. That is an argument; this checks it against all 32,667 candidates.
 *
 * The argument breaks when a node has FEWER terms than the query -- then cosine iterates the node's map and the order differs.
 * So the check also counts nodes in that case, because a silent difference there would be exactly the kind of defect that
 * shows up as "the benchmark moved by 0.01 and nobody knows why".
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { MemoryService } from "../src/storage/service.js";
import { buildTermCounts, cosine, weigh } from "../src/engine/text.js";

const NOW = Date.parse("2026-12-01T00:00:00.000Z");
const FACTS = Number(process.argv[2] ?? 1_000_000);
const text = (i: number) => `the billing timeout for service ${i} is ${i % 97} milliseconds and the retry policy is exponential`;

const dir = mkdtempSync(join(tmpdir(), `dot-${FACTS}-`));
const service = new MemoryService({ dbPath: join(dir, "s.db") });

try {
  service.refresh(NOW);
  const facts = Array.from({ length: FACTS }, (_, i) => ({
    id: `fact_${i}`,
    content: text(i),
    source: "USER_STATED" as const,
    is_guardrail: false,
    session_id: `s${i % 7}`,
    topic: "ops",
    valid_from: "2025-01-01T00:00:00.000Z",
  }));
  service.bulkLoad(facts as never);
  const links = [];
  for (let i = 0; i < FACTS; i += 3) {
    links.push({ from: `fact_${i}`, to: `fact_${(i * 7 + 13) % FACTS}`, kind: "CAUSED_BY" as const });
  }
  service.bulkLink(links as never);

  const query = `the billing timeout for service ${Math.floor(FACTS / 3)}`;
  for (let i = 0; i < 5; i++) service.query(query, { topK: 10, now: NOW });

  const corpus: any = (service as any).indexed;
  const queryWeights = weigh(buildTermCounts(query), corpus.idf);
  const cutoff = corpus.nodes.size * 0.05;

  // The exact candidate set buildSeedVector iterates.
  const candidateIds = new Set<string>();
  for (const term of queryWeights.terms.keys()) {
    const posting = corpus.inverted.get(term);
    if (!posting || posting.length > cutoff) continue;
    for (const id of posting) candidateIds.add(id);
  }

  // --- path A: the current implementation's dot product, per candidate
  const startedA = performance.now();
  const viaCosine = new Map<string, number>();
  for (const id of candidateIds) {
    const vector = corpus.vectors.get(id);
    if (!vector) continue;
    viaCosine.set(id, cosine(queryWeights, vector));
  }
  const msA = performance.now() - startedA;

  // --- path B: accumulate along the postings, seeding every touched node at 0 so unlosable zeros are explicit
  const startedB = performance.now();
  const dots = new Map<string, number>();
  for (const [term, queryValue] of queryWeights.terms) {
    const posting = corpus.inverted.get(term);
    if (!posting || posting.length > cutoff) continue;
    for (const id of posting) {
      const vector = corpus.vectors.get(id);
      if (!vector) continue;
      const nodeValue = vector.terms.get(term);
      if (nodeValue === undefined) continue;
      dots.set(id, (dots.get(id) ?? 0) + queryValue * nodeValue);
    }
  }
  const msB = performance.now() - startedB;

  // --- compare, and count the case where the ordering argument does not hold
  let compared = 0;
  let differing = 0;
  let nodeSmallerThanQuery = 0;
  let differingWhereNodeSmaller = 0;
  for (const id of candidateIds) {
    const vector = corpus.vectors.get(id);
    if (!vector) continue;
    const a = viaCosine.get(id);
    if (a === undefined) continue;
    compared++;
    const qn = queryWeights.terms.size;
    const nn = vector.terms.size;
    const nodeSmaller = nn < qn;
    if (nodeSmaller) nodeSmallerThanQuery++;

    // cosine() applies the norms and clamps; reproduce that around the raw dot.
    const rawA = a === 0 ? 0 : a;
    // Recompute the dot only, not the normalised value, to compare like with like.
    let dotA = 0;
    const [small, large] = qn <= nn ? [queryWeights.terms, vector.terms] : [vector.terms, queryWeights.terms];
    for (const [term, value] of small) {
      const other = large.get(term);
      if (other !== undefined) dotA += value * other;
    }
    const dotB = dots.get(id) ?? 0;
    if (dotA !== dotB) {
      differing++;
      if (nodeSmaller) differingWhereNodeSmaller++;
      if (differing <= 3) console.log(`  DIFF ${id}: cosine-order ${dotA} vs posting-order ${dotB}`);
    }
    // And the normalised value cosine() returns.
    const normalised = vector.norm === 0 || queryWeights.norm === 0 ? 0 : dotB / (queryWeights.norm * vector.norm);
    const clamped = Math.max(0, Math.min(1, normalised));
    if (clamped !== a && differing <= 3) console.log(`  NORMALISED DIFF ${id}: ${a} vs ${clamped}`);
    void rawA;
  }

  console.log(`\ncandidates ${candidateIds.size}, compared ${compared}`);
  console.log(`  dot differs in ${differing} (${((differing / compared) * 100).toFixed(4)}%)`);
  console.log(`  nodes with fewer terms than the query: ${nodeSmallerThanQuery}, differing among them: ${differingWhereNodeSmaller}`);
  console.log(`  path A (per-candidate cosine) ${msA.toFixed(2)} ms`);
  console.log(`  path B (posting accumulation) ${msB.toFixed(2)} ms`);
  console.log(`  speedup ${(msA / msB).toFixed(2)}x`);
} finally {
  service.close();
  rmSync(dir, { recursive: true, force: true });
}
