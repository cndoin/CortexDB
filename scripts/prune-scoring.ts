/**
 * Would scoring a candidate with only the KEPT (non-pruned) query terms change the answer?
 *
 * THE MEASUREMENT THAT PROMPTED THIS. At 1M facts, buildSeedVector costs 96 ms of a 133 ms query, and `cosine` inside it is
 * 44.67 ms: 32,667 candidates x 43 query terms of Map lookups. But 37 of those 43 terms are pruned out of the CANDIDATE
 * selection for being too common to discriminate (df 300,000 of 300,000), and those 37 terms contribute only 1.2% of the
 * dot product. So 86% of the lookups produce almost none of the signal.
 *
 * The candidate set is chosen by the kept terms; the scoring then uses all of them. Skipping the pruned terms at scoring time
 * would make the two consistent and cut the work by ~7x. The question is not whether the dot changes -- it changes by 1.2% --
 * but whether the ANSWER changes, which is what the seed's top-24 cut and the graph walk actually depend on.
 *
 * This compares, for a real corpus, the seed set and the final ranking under both scorings. If they agree on the kept seed
 * ids, the optimisation is behaviourally free and worth making; if not, it is a quality trade and must be reported as one.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { MemoryService } from "../src/storage/service.js";
import { buildTermCounts, cosine, weigh } from "../src/engine/text.js";

const NOW = Date.parse("2026-12-01T00:00:00.000Z");
const FACTS = Number(process.argv[2] ?? 200_000);
const SEED_CANDIDATE_LIMIT = 24;

const dir = mkdtempSync(join(tmpdir(), `prunetest-${FACTS}-`));
const service = new MemoryService({ dbPath: join(dir, "s.db") });

try {
  service.refresh(NOW);
  const facts = Array.from({ length: FACTS }, (_, i) => ({
    id: `fact_${i}`,
    content: `the billing timeout for service ${i} is ${i % 97} milliseconds and the retry policy is exponential for cluster ${i % 53}`,
    source: "USER_STATED" as const,
    is_guardrail: false,
    session_id: `s${i % 7}`,
    topic: "ops",
    valid_from: "2025-01-01T00:00:00.000Z",
  }));
  service.bulkLoad(facts as never);
  for (let i = 0; i < 5; i++) service.query("billing timeout service 7", { topK: 10, now: NOW });

  const corpus: any = (service as any).indexed;
  const cutoff = corpus.nodes.size * 0.05;

  const queries = [
    `the billing timeout for service ${Math.floor(FACTS / 3)}`,
    `retry policy exponential cluster ${Math.floor(FACTS / 5)}`,
    `billing timeout service ${Math.floor(FACTS / 7)} milliseconds`,
    `which service has timeout ${Math.floor(FACTS / 11)}`,
    `cluster ${Math.floor(FACTS / 13)} retry`,
  ];

  let identicalSeeds = 0;
  let totalCompared = 0;

  for (const query of queries) {
    const queryWeights = weigh(buildTermCounts(query), corpus.idf);

    // Candidate set: exactly what buildSeedVector derives.
    const candidateIds = new Set<string>();
    for (const term of queryWeights.terms.keys()) {
      const posting = corpus.inverted.get(term);
      if (!posting || posting.length > cutoff) continue;
      for (const id of posting) candidateIds.add(id);
    }

    // --- scoring A: all query terms (current behaviour)
    const scoreA: { id: string; score: number }[] = [];
    for (const id of candidateIds) {
      const node = corpus.nodes.get(id);
      const vector = corpus.vectors.get(id);
      if (!node || !vector) continue;
      const similarity = cosine(queryWeights, vector);
      if (similarity <= 0) continue;
      scoreA.push({ id, score: similarity });
    }

    // --- scoring B: only the terms that survived pruning
    const kept = new Map<string, number>();
    for (const [term, value] of queryWeights.terms) {
      const posting = corpus.inverted.get(term);
      if (!posting || posting.length > cutoff) continue;
      kept.set(term, value);
    }
    const keptWeights = { terms: kept, norm: queryWeights.norm };

    const scoreB: { id: string; score: number }[] = [];
    for (const id of candidateIds) {
      const node = corpus.nodes.get(id);
      const vector = corpus.vectors.get(id);
      if (!node || !vector) continue;
      const similarity = cosine(keptWeights, vector);
      if (similarity <= 0) continue;
      scoreB.push({ id, score: similarity });
    }

    const top = (rows: { id: string; score: number }[]) =>
      rows
        .slice()
        .sort((a, b) => (b.score !== a.score ? b.score - a.score : a.id.localeCompare(b.id)))
        .slice(0, SEED_CANDIDATE_LIMIT)
        .map((r) => r.id);

    const a = top(scoreA);
    const b = top(scoreB);
    totalCompared++;
    const same = a.length === b.length && a.every((id, i) => id === b[i]);
    if (same) identicalSeeds++;
    else {
      const setA = new Set(a);
      const setB = new Set(b);
      const onlyA = a.filter((id) => !setB.has(id));
      const onlyB = b.filter((id) => !setA.has(id));
      console.log(`  DIFF for "${query.slice(0, 44)}": onlyA=${onlyA.length} onlyB=${onlyB.length}`);
      if (onlyA.length) console.log(`    onlyA ${onlyA.slice(0, 3).join(",")}`);
      if (onlyB.length) console.log(`    onlyB ${onlyB.slice(0, 3).join(",")}`);
    }
  }

  console.log(`\nidentical top-${SEED_CANDIDATE_LIMIT} seeds: ${identicalSeeds}/${totalCompared}`);

  // Timing on the largest candidate set.
  const query = queries[0]!;
  const queryWeights = weigh(buildTermCounts(query), corpus.idf);
  const candidateIds = new Set<string>();
  for (const term of queryWeights.terms.keys()) {
    const posting = corpus.inverted.get(term);
    if (!posting || posting.length > cutoff) continue;
    for (const id of posting) candidateIds.add(id);
  }
  const kept = new Map<string, number>();
  for (const [term, value] of queryWeights.terms) {
    const posting = corpus.inverted.get(term);
    if (!posting || posting.length > cutoff) continue;
    kept.set(term, value);
  }
  const keptWeights = { terms: kept, norm: queryWeights.norm };

  const timeIt = (label: string, fn: () => unknown) => {
    for (let i = 0; i < 2; i++) fn();
    const started = performance.now();
    for (let i = 0; i < 5; i++) fn();
    console.log(`  ${label.padEnd(42)} ${((performance.now() - started) / 5).toFixed(2)} ms`);
  };
  console.log(`\ncandidates ${candidateIds.size}, query terms ${queryWeights.terms.size}, kept ${kept.size}`);
  timeIt("cosine with all terms", () => {
    let s = 0;
    for (const id of candidateIds) { const v = corpus.vectors.get(id); if (v) s += cosine(queryWeights, v); }
    return s;
  });
  timeIt("cosine with kept terms only", () => {
    let s = 0;
    for (const id of candidateIds) { const v = corpus.vectors.get(id); if (v) s += cosine(keptWeights, v); }
    return s;
  });
} finally {
  service.close();
  rmSync(dir, { recursive: true, force: true });
}
