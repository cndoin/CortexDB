/**
 * Build a 1M corpus the same way scripts/profile-scale.ts does, then run a fixed number of queries.
 * Meaningful only under --cpu-prof: the point is the profile, not the timing printed here.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { MemoryService } from "../src/storage/service.js";

const NOW = Date.parse("2026-12-01T00:00:00.000Z");
const FACTS = Number(process.argv[2] ?? 1_000_000);
const QUERIES = Number(process.argv[3] ?? 60);

const dir = mkdtempSync(join(tmpdir(), `cpuprof-${FACTS}-`));
const service = new MemoryService({ dbPath: join(dir, "s.db") });

try {
  service.refresh(NOW);

  const facts = Array.from({ length: FACTS }, (_, i) => ({
    id: `fact_${i}`,
    content: `the billing timeout for service ${i} is ${i % 97} milliseconds and the retry policy is exponential`,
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

  // Warm-up: JIT, inverted index, corpus cache. Profiling cold measures compilation, not steady state.
  for (let i = 0; i < 5; i++) service.query(`billing timeout service ${i}`, { topK: 10, now: NOW });

  const started = performance.now();
  for (let i = 0; i < QUERIES; i++) {
    service.query(`the billing timeout for service ${(i * 37) % FACTS}`, { topK: 10, now: NOW });
  }
  const elapsed = performance.now() - started;
  console.log(`${FACTS} facts, ${QUERIES} queries: ${(elapsed / QUERIES).toFixed(2)} ms mean, rss ${Math.round(process.memoryUsage().rss / 1024 / 1024)} MB`);
} finally {
  service.close();
  rmSync(dir, { recursive: true, force: true });
}
