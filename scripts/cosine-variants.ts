/**
 * Can the per-candidate cosine be made cheaper WITHOUT changing any score, bit for bit?
 *
 * THE SITUATION. docs/decisions/no-cauchy-schwarz-prefilter.md established that the candidate loop cannot be narrowed by
 * bounding: the pruned query terms carry 0.12-0.85 of the query norm while the 24th-best score is 0.011-0.033, so every bound
 * sits above the threshold. The remaining avenue named there is to make `cosine` cheaper per candidate without changing the
 * answer. At 1M that is 44.67 ms across 32,667 candidates: each is a walk of the 43-term query over a 100-term node map.
 *
 * Three candidates, each measured for both speed AND exact equality of the return value:
 *
 *   A. SORTED ARRAY. Store each node's terms as a flat sorted array and binary-search it. Fewer pointer chases, better
 *      locality, but `Math.log`-free comparisons on strings cost more per step than a hash probe, and the sort order may
 *      reorder the accumulation.
 *
 *   B. REVERSED CONTAINER. Keep the sparse Map but store the QUERY as a precomputed array of [term, value] pairs, so the inner
 *      loop does not pay Map-iterator overhead per candidate. This is the cheapest change with the least semantic risk.
 *
 *   C. INTERSECTION BY POSTING. For each query term walk its posting list and accumulate -- rejected by the previous ADR
 *      because the pruned terms are skipped, so it cannot reproduce the exact score.
 *
 * B is the one that plausibly preserves the arithmetic exactly: same terms, same order, same multiplications. A and C both
 * risk reordering, which changes the last bits -- and this project has already been burned by treating a last-bit difference as
 * noise (see the retraction in DEVELOPMENT_STATUS.md).
 *
 * This measures B against the current implementation on real candidates, and reports the maximum absolute difference in the
 * raw dot product rather than only a pass/fail, so a subtle reordering shows up as a number.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { MemoryService } from "../src/storage/service.js";
import { buildTermCounts, cosine, weigh } from "../src/engine/text.js";

const NOW = Date.parse("2026-12-01T00:00:00.000Z");
const FACTS = Number(process.argv[2] ?? 200_000);

const dir = mkdtempSync(join(tmpdir(), `cosineopt-${FACTS}-`));
const service = new MemoryService({ dbPath: join(dir, "s.db") });

try {
  service.refresh(NOW);
  service.bulkLoad(
    Array.from({ length: FACTS }, (_, i) => ({
      id: `fact_${i}`,
      content: `the billing timeout for service ${i} is ${i % 97} milliseconds and the retry policy is exponential for cluster ${i % 53}`,
      source: "USER_STATED" as const,
      is_guardrail: false,
      session_id: `s${i % 7}`,
      topic: "ops",
      valid_from: "2025-01-01T00:00:00.000Z",
    })) as never,
  );
  for (let i = 0; i < 5; i++) service.query("billing timeout service 7", { topK: 10, now: NOW });

  const corpus: any = (service as any).indexed;
  const cutoff = corpus.nodes.size * 0.05;

  const queries = [
    `the billing timeout for service ${Math.floor(FACTS / 3)}`,
    `retry policy exponential cluster ${Math.floor(FACTS / 5)}`,
    `billing timeout service ${Math.floor(FACTS / 7)} milliseconds`,
  ];

  for (const query of queries) {
    const q = weigh(buildTermCounts(query), corpus.idf);
    const candidateIds = new Set<string>();
    for (const [term] of q.terms) {
      const posting = corpus.inverted.get(term);
      if (!posting || posting.length > cutoff) continue;
      for (const id of posting) candidateIds.add(id);
    }

    const ids = [...candidateIds];
    const vectors = ids.map((id) => corpus.vectors.get(id)).filter(Boolean);

    // --- current: cosine(queryWeights, nodeVector)
    const timeIt = (label: string, fn: () => number) => {
      for (let i = 0; i < 2; i++) fn();
      const started = performance.now();
      for (let i = 0; i < 5; i++) fn();
      return { label, ms: (performance.now() - started) / 5 };
    };

    let sink = 0;
    const current = timeIt("A. current cosine", () => {
      let sum = 0;
      for (const vector of vectors) sum += cosine(q, vector);
      sink += sum;
      return sum;
    });

    // --- B: precompute the query as a flat array; same terms, same order, same arithmetic
    const qTerms = [...q.terms.entries()];
    const qNorm = q.norm;
    const variantB = (vector: { terms: Map<string, number>; norm: number }): number => {
      if (qNorm === 0 || vector.norm === 0) return 0;
      let dot = 0;
      for (let i = 0; i < qTerms.length; i++) {
        const entry = qTerms[i]!;
        const other = vector.terms.get(entry[0]);
        if (other !== undefined) dot += entry[1] * other;
      }
      return Math.max(0, Math.min(1, dot / (qNorm * vector.norm)));
    };
    const flat = timeIt("B. query as flat array", () => {
      let sum = 0;
      for (const vector of vectors) sum += variantB(vector);
      return sum;
    });

    // --- C: cache the node terms as flat arrays once, then loop both as arrays
    const cached = vectors.map((v: any) => ({ entries: [...v.terms.entries()], norm: v.norm }));
    const variantC = (node: { entries: [string, number][]; norm: number }): number => {
      if (qNorm === 0 || node.norm === 0) return 0;
      let dot = 0;
      // Same order as the current implementation: iterate whichever side is smaller, which here is always the query.
      const nodeEntries = node.entries.length >= qTerms.length ? node.entries : null;
      if (nodeEntries === null) {
        for (const [term, value] of node.entries) {
          const other = q.terms.get(term);
          if (other !== undefined) dot += value * other;
        }
      } else {
        for (let i = 0; i < qTerms.length; i++) {
          const term = qTerms[i]![0];
          let other: number | undefined;
          for (let j = 0; j < nodeEntries.length; j++) if (nodeEntries[j]![0] === term) { other = nodeEntries[j]![1]; break; }
          if (other !== undefined) dot += qTerms[i]![1] * other;
        }
      }
      return Math.max(0, Math.min(1, dot / (qNorm * node.norm)));
    };
    const arrayed = timeIt("C. node terms as flat array (linear scan)", () => {
      let sum = 0;
      for (const node of cached) sum += variantC(node);
      return sum;
    });

    // exactness
    let maxB = 0;
    let maxC = 0;
    for (const vector of vectors) {
      const a = cosine(q, vector);
      maxB = Math.max(maxB, Math.abs(a - variantB(vector)));
    }
    for (let i = 0; i < cached.length; i++) maxC = Math.max(maxC, Math.abs(cosine(q, vectors[i]!) - variantC(cached[i]!)));

    console.log(`\n"${query.slice(0, 44)}"  candidates ${vectors.length}`);
    for (const r of [current, flat, arrayed]) console.log(`  ${r.label.padEnd(46)} ${r.ms.toFixed(2)} ms`);
    console.log(`  B max |diff| ${maxB.toExponential(3)}   C max |diff| ${maxC.toExponential(3)}`);
    void sink;
  }
} finally {
  service.close();
  rmSync(dir, { recursive: true, force: true });
}
