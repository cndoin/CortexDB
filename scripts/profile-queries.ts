/**
 * Profile ONLY the steady-state query loop, so the ingest and the first corpus build do not dominate the samples.
 *
 * WHY. `--cpu-prof` on the whole run produced a profile in which 89% of self time was `upsertNode`/`ensureEdge`/`buildTermCounts`
 * inside bulkLoad, and `solve` showed 0.4%. That is a true picture of the RUN and a useless picture of the QUERY. Two rounds
 * of optimisation were guided by numbers of that kind.
 *
 * The V8 inspector lets profiling be started and stopped around exactly the code of interest. This script builds the corpus,
 * warms up, THEN starts the profiler, runs the queries, and stops. Everything before is excluded by construction rather than
 * by reading a percentage and hoping.
 *
 * Usage: npx tsx scripts/profile-queries.ts [facts] [queries]
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Session } from "node:inspector/promises";

import { MemoryService } from "../src/storage/service.js";

const NOW = Date.parse("2026-12-01T00:00:00.000Z");
const FACTS = Number(process.argv[2] ?? 1_000_000);
const QUERIES = Number(process.argv[3] ?? 400);
const OUT = process.argv[4] ?? "query.cpuprofile";

const dir = mkdtempSync(join(tmpdir(), `profq-${FACTS}-`));
const service = new MemoryService({ dbPath: join(dir, "s.db") });
const session = new Session();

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
  for (let i = 0; i < 20; i++) service.query(`billing timeout service ${i}`, { topK: 10, now: NOW });

  // ---- profiling starts HERE. Nothing above can appear in the profile.
  session.connect();
  await session.post("Profiler.enable");
  await session.post("Profiler.setSamplingInterval", { interval: 100 });
  await session.post("Profiler.start");

  for (let i = 0; i < QUERIES; i++) service.query(`the billing timeout for service ${(i * 37) % FACTS}`, { topK: 10, now: NOW });

  const { profile } = (await session.post("Profiler.stop")) as { profile: unknown };
  writeFileSync(OUT, JSON.stringify(profile), "utf8");
  console.log(`\nprofiled ${QUERIES} steady-state queries at ${FACTS} facts -> ${OUT}`);
} finally {
  session.disconnect();
  service.close();
  rmSync(dir, { recursive: true, force: true });
}
