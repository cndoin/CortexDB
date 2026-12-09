/**
 * Inside buildSeedVector's candidate loop at 1M: which of the four operations costs what?
 *
 * The loop does, per candidate: nodes.get, seedWeight (two Date.parse and an exp), vectors.get, and one cosine over the
 * node's 34 terms. Two earlier rounds assumed the Map lookups were the cost and optimised those; the measurements moved
 * nothing, so the assumption is unverified. This measures each part on the SAME candidate set the real query produces.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { MemoryService } from "../src/storage/service.js";
import { seedWeight } from "../src/engine/tc-synppr.js";
import { buildTermCounts, cosine, weigh } from "../src/engine/text.js";

const NOW = Date.parse("2026-12-01T00:00:00.000Z");
const FACTS = Number(process.argv[2] ?? 1_000_000);
const text = (i: number) => `the billing timeout for service ${i} is ${i % 97} milliseconds and the retry policy is exponential`;

const dir = mkdtempSync(join(tmpdir(), `inside-${FACTS}-`));
const service = new MemoryService({ dbPath: join(dir, "s.db") });

function time(label: string, fn: () => unknown, runs = 6): void {
  for (let i = 0; i < 2; i++) fn();
  const started = performance.now();
  for (let i = 0; i < runs; i++) fn();
  console.log(`  ${label.padEnd(52)} ${((performance.now() - started) / runs).toFixed(2)} ms`);
}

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
  const config: any = { ...(service as any).config, now: NOW };
  const queryWeights = weigh(buildTermCounts(query), corpus.idf);

  // Exactly the candidate set the real function iterates.
  const cutoff = corpus.nodes.size * 0.05;
  const candidateIds = new Set<string>();
  for (const term of queryWeights.terms.keys()) {
    const posting = corpus.inverted.get(term);
    if (!posting || posting.length > cutoff) continue;
    for (const id of posting) candidateIds.add(id);
  }
  const ids = [...candidateIds];
  console.log(`\n${ids.length} candidates, query has ${queryWeights.terms.size} terms\n`);

  time("nodes.get x N", () => {
    let sum = 0;
    for (const id of ids) if (corpus.nodes.get(id)) sum++;
    return sum;
  });

  time("vectors.get x N", () => {
    let sum = 0;
    for (const id of ids) if (corpus.vectors.get(id)) sum++;
    return sum;
  });

  const nodes = ids.map((id) => corpus.nodes.get(id)).filter(Boolean);
  time("seedWeight x N", () => {
    let sum = 0;
    for (const node of nodes) sum += seedWeight(node, config);
    return sum;
  });

  const vectors = ids.map((id) => corpus.vectors.get(id)).filter(Boolean);
  time("cosine x N", () => {
    let sum = 0;
    for (const vector of vectors) sum += cosine(queryWeights, vector);
    return sum;
  });

  time("nodes.get + vectors.get + seedWeight + cosine", () => {
    let sum = 0;
    for (const id of ids) {
      const node = corpus.nodes.get(id);
      if (!node) continue;
      const weight = seedWeight(node, config);
      if (weight === 0) continue;
      const vector = corpus.vectors.get(id);
      if (!vector) continue;
      sum += cosine(queryWeights, vector) * weight;
    }
    return sum;
  });

  const sample = vectors[0]!;
  console.log(`\n  node vector terms ${sample.terms.size}, query vector terms ${queryWeights.terms.size}`);
} finally {
  service.close();
  rmSync(dir, { recursive: true, force: true });
}
