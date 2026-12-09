/**
 * Can the pruned query terms' contribution be hoisted into a per-query CONSTANT?
 *
 * THE COST. A query-only profile at 1M puts `buildSeedVector` at 66.8% of the query (31,161 ms of 46,617 sampled). It computes
 * a 43-term cosine against 32,667 candidates: ~1.4M hash probes, and the pruned terms are most of the terms.
 *
 * THE IDEA. `dot = sum over all query terms i of q_i * v_i`. The cutoff splits the query terms into kept (K, small postings)
 * and pruned (P, huge postings). Walking postings is only affordable for K. BUT if a pruned term appears in EVERY node with the
 * SAME count, then its idf-weighted value `v_i` is IDENTICAL for every node, so `q_i * v_i` is one number for the whole query,
 * not a per-candidate cost:
 *
 *   dot(node) = C + sum over K of q_k * v_k(node),   C = sum over uniform-universal P of q_i * v_i
 *
 * This is NOT the rejected optimisation. The rejected one dropped the pruned terms entirely and changed 5 of 5 seed sets. This
 * one keeps them, as a constant they provably equal.
 *
 * THE CORRECTNESS CONDITION, which must be MEASURED not assumed: a term is "uniform-universal" only if it appears in every
 * node AND with the same weighted value in every node. If the corpus has any node where `billing` appears twice, the condition
 * fails for that term and it must stay in the per-candidate loop.
 *
 * This script answers: how many pruned terms are uniform-universal, and what share of the dot product do they carry? If the
 * share is small, the optimisation is worthless and should be abandoned here rather than built.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { MemoryService } from "../src/storage/service.js";
import { buildTermCounts, cosine, weigh } from "../src/engine/text.js";

const NOW = Date.parse("2026-12-01T00:00:00.000Z");
const FACTS = Number(process.argv[2] ?? 200_000);

const dir = mkdtempSync(join(tmpdir(), `uniform-${FACTS}-`));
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

  // For each term, learn the set of distinct weighted values across the nodes that contain it.
  // A term is uniform-universal iff it is in every node AND has exactly one distinct value.
  const uniform = new Map<string, number>();
  const inspected = new Set<string>();
  for (const [term, posting] of corpus.inverted) {
    if (posting.length <= cutoff) continue;
    inspected.add(term);
    if (posting.length !== corpus.nodes.size) continue;
    let first: number | undefined;
    let same = true;
    for (const id of posting) {
      const value = corpus.vectors.get(id)?.terms.get(term);
      if (first === undefined) first = value;
      else if (value !== first) { same = false; break; }
    }
    if (same && first !== undefined) uniform.set(term, first);
  }

  console.log(`\n${FACTS} facts: ${corpus.inverted.size} distinct terms`);
  console.log(`  pruned (df > ${cutoff}):        ${inspected.size}`);
  console.log(`  of those, uniform-universal:  ${uniform.size}`);

  const queries = [
    `the billing timeout for service ${Math.floor(FACTS / 3)}`,
    `retry policy exponential cluster ${Math.floor(FACTS / 5)}`,
    `billing timeout service ${Math.floor(FACTS / 7)} milliseconds`,
    `which service has timeout ${Math.floor(FACTS / 11)}`,
  ];

  for (const query of queries) {
    const q = weigh(buildTermCounts(query), corpus.idf);
    const kept = new Map<string, number>();
    const candidateIds = new Set<string>();
    for (const [term, value] of q.terms) {
      const posting = corpus.inverted.get(term);
      if (!posting || posting.length > cutoff) continue;
      kept.set(term, value);
      for (const id of posting) candidateIds.add(id);
    }

    // How much of the true dot product is the hoistable constant?
    let hoistedTotal = 0;
    let dotTotal = 0;
    let checkpoints = 0;
    for (const id of candidateIds) {
      const vector = corpus.vectors.get(id);
      if (!vector) continue;
      let dot = 0;
      let constant = 0;
      for (const [term, qv] of q.terms) {
        const vv = vector.terms.get(term);
        if (vv === undefined) continue;
        dot += qv * vv;
        if (uniform.has(term)) constant += qv * vv;
      }
      hoistedTotal += constant;
      dotTotal += dot;
      checkpoints++;
    }
    const share = dotTotal === 0 ? 0 : hoistedTotal / dotTotal;

    // And is the constant actually constant ACROSS candidates? That is the whole claim.
    const constants = new Set<number>();
    const sample = [...candidateIds].slice(0, 200);
    for (const id of sample) {
      const vector = corpus.vectors.get(id);
      if (!vector) continue;
      let constant = 0;
      for (const [term, qv] of q.terms) {
        if (!uniform.has(term)) continue;
        const vv = vector.terms.get(term);
        if (vv !== undefined) constant += qv * vv;
      }
      constants.add(constant);
    }

    console.log(`\n  "${query.slice(0, 40)}"  candidates ${checkpoints}`);
    console.log(`    hoistable share of dot:  ${(share * 100).toFixed(1)}%`);
    console.log(`    distinct constant values across candidates: ${constants.size} ${constants.size === 1 ? "(CONSTANT)" : "(NOT constant -- condition fails)"}`);
  }
} finally {
  service.close();
  rmSync(dir, { recursive: true, force: true });
}
