/**
 * Scale profile: where the cost goes as the store grows (module 17).
 *
 * WHY A SEPARATE SCRIPT FROM `profile-latency.ts`. That one measures the pieces of one query on one corpus. This
 * one asks the question the performance targets are actually about: which component grows, and how fast. The
 * distinction decides what is worth optimising -- a component that is 60% of a 6,800-fact query and still 60% of
 * a 100,000-fact query needs a different fix from one that grows quadratically.
 *
 * NO OPTIMISATION IS APPLIED HERE. The point is to establish what is slow before changing anything, because the
 * alternative -- optimising the thing that looks expensive -- is how a project ends up with a handwritten
 * parser for a problem it did not have. The measured conclusion is at the bottom of the output.
 *
 * Usage: npx tsx scripts/profile-scale.ts [--sizes 1000,10000,100000] [--digest]
 */

import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";

import { MemoryService } from "../src/storage/service.js";

const NOW = Date.parse("2026-06-01T12:00:00.000Z");
const FIXTURE_REVISION = "scale-profile-v1";

interface Row {
  facts: number;
  buildMs: number;
  queryMs: number;
  p95Ms: number;
  rssMb: number;
  settledRssMb?: number;
  /** Facts per second during ingest, which is what a user feels when importing a repository. */
  ingestPerSec: number | null;
}

function percentile(values: number[], fraction: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.floor(sorted.length * fraction));
  return sorted[index];
}

function buildCorpus(service: MemoryService, facts: number): number {
  const started = performance.now();
  const topics = ["billing", "ledger", "cache", "deploy", "queue", "audit", "search", "auth"];
  const kinds = ["timeout", "limit", "replica", "region", "schema", "owner", "policy", "budget"];

  // `bulkLoad` rather than repeated `upsert`: upsert rebuilds the whole index on every call, which is correct
  // for interactive use and quadratic for a bulk import. Using it here would measure the wrong thing.
  const nodes: { id: string; content: string; valid_from: string; topic: string; source: "USER_STATED" }[] = [];
  for (let i = 0; i < facts; i++) {
    const topic = topics[i % topics.length];
    const kind = kinds[Math.floor(i / topics.length) % kinds.length];
    nodes.push({
      id: `fact_${i}`,
      content: `the ${topic} ${kind} for service ${i} is ${(i % 900) + 10} units`,
      valid_from: "2025-01-01T00:00:00.000Z",
      topic,
      source: "USER_STATED",
    });
  }

  // `bulkLoad` takes facts only; edges go through `bulkLink`, which is the path a real import uses. One
  // out-edge per three facts keeps the transition build honest at scale without turning the measurement into
  // a graph-density experiment.
  service.bulkLoad(nodes);
  const links: { from: string; to: string; kind: "CAUSED_BY" }[] = [];
  for (let i = 0; i < facts; i += 3) {
    links.push({ from: `fact_${i}`, to: `fact_${(i * 7 + 13) % facts}`, kind: "CAUSED_BY" });
  }
  service.bulkLink(links);

  return performance.now() - started;
}

function measure(facts: number, fixture?: string): Row {
  const dir = fixture ? undefined : mkdtempSync(join(tmpdir(), `cortexdb-scale-${facts}-`));
  const reuse = fixture !== undefined && existsSync(fixture);
  const service = new MemoryService({ dbPath: fixture ?? join(dir!, "s.db"), readonly: reuse });

  try {
    service.refresh(NOW);
    let ingestPerSec: number | null = null;
    const db = service.store.db;
    if (reuse) {
      const metadata = db.prepare("SELECT revision, facts FROM scale_profile_fixture").get() as
        { revision: string; facts: number } | undefined;
      const stats = service.stats();
      if (metadata?.revision !== FIXTURE_REVISION || metadata.facts !== facts ||
          stats.nodes !== facts || stats.edges !== Math.ceil(facts / 3)) {
        throw new Error("Fixture does not match this benchmark workload.");
      }
    } else {
      const ingestMs = buildCorpus(service, facts);
      ingestPerSec = Math.round(facts / (ingestMs / 1000));
      if (fixture) {
        db.exec("CREATE TABLE scale_profile_fixture (revision TEXT NOT NULL, facts INTEGER NOT NULL)");
        db.prepare("INSERT INTO scale_profile_fixture VALUES (?, ?)").run(FIXTURE_REVISION, facts);
      }
    }

    // Warm the lazy corpus index and query caches before timing.
    const buildStart = performance.now();
    for (let i = 0; i < 5; i++) service.query(`billing timeout service ${i}`, { topK: 10, now: NOW });
    const warmMs = (performance.now() - buildStart) / 5;

    // Hash outside the timed region so a faster implementation can be checked
    // against the original seed order, scores and ranked result IDs.
    const digest = process.argv.includes("--digest") ? createHash("sha256") : undefined;
    const timings: number[] = [];
    const queries = Math.min(200, Math.max(20, Math.floor(facts / 50)));
    for (let i = 0; i < queries; i++) {
      const started = performance.now();
      const row = service.query(`the billing timeout for service ${(i * 37) % facts}`, { topK: 10, now: NOW });
      timings.push(performance.now() - started);
      digest?.update(JSON.stringify([row.seeds, row.ranked.map(r => [r.node.id, r.score])]));
    }
    if (digest) {
      console.log(`  SHA-256 over ${queries} queries: ${digest.digest("hex")}`);
    }

    const mean = timings.reduce((sum, value) => sum + value, 0) / timings.length;
    const rssMb = Math.round(process.memoryUsage().rss / 1024 / 1024);
    const gc = (globalThis as { gc?: () => void }).gc;
    let settledRssMb: number | undefined;
    if (gc) {
      gc();
      gc();
      settledRssMb = Math.round(process.memoryUsage().rss / 1024 / 1024);
    }

    return {
      facts,
      buildMs: Number(warmMs.toFixed(2)),
      queryMs: Number(mean.toFixed(2)),
      p95Ms: Number(percentile(timings, 0.95).toFixed(2)),
      rssMb,
      settledRssMb,
      ingestPerSec,
    };
  } finally {
    service.close();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
}

const sizesArg = process.argv.indexOf("--sizes");
const sizes =
  sizesArg >= 0 && process.argv[sizesArg + 1]
    ? process.argv[sizesArg + 1].split(",").map(Number).filter((value) => Number.isFinite(value))
    : [1_000, 10_000, 50_000];
const fixtureArg = process.argv.indexOf("--fixture-db");
const fixtureValue = fixtureArg === -1 ? undefined : process.argv[fixtureArg + 1];
if (fixtureArg !== -1 && (!fixtureValue || fixtureValue.startsWith("--") || sizes.length !== 1)) {
  throw new Error("--fixture-db requires a database path and exactly one size.");
}
const fixture = fixtureValue ? resolve(fixtureValue) : undefined;

console.log(`scale profile — sparse lexical path, 10 results, fixed clock, memory mode ${process.env.CORTEXDB_MEMORY_MODE ?? "normal"}\n`);
console.log(
  `${"facts".padStart(8)} ${"per query".padStart(11)} ${"p95".padStart(9)} ${"rss".padStart(7)} ${"ingest".padStart(12)}`,
);
console.log("-".repeat(54));

const rows: Row[] = [];
for (const facts of sizes) {
  const row = measure(facts, fixture);
  rows.push(row);
  console.log(
    `${String(row.facts).padStart(8)} ${(row.queryMs.toFixed(2) + " ms").padStart(11)} ` +
      `${(row.p95Ms.toFixed(2) + " ms").padStart(9)} ${(row.rssMb + " MB").padStart(7)} ` +
      `${(row.ingestPerSec === null ? "reused" : row.ingestPerSec + " f/s").padStart(12)}`,
  );
  if (row.settledRssMb !== undefined) console.log(`  RSS after explicit GC: ${row.settledRssMb} MiB`);
}

if (rows.length > 1) console.log("\ngrowth (query time against the smallest size):");

const base = rows[0];
for (const row of rows.length > 1 ? rows : []) {
  const ratio = row.queryMs / base.queryMs;
  const expected = row.facts / base.facts;
  // A linear scan of every fact would scale with `expected`; an indexed path should scale with log or stay flat.
  const verdict =
    ratio < 1.5 ? "flat" : ratio < Math.sqrt(expected) ? "sub-linear" : ratio < expected * 0.7 ? "near-linear" : "linear";
  console.log(
    `  ${String(row.facts).padStart(8)} facts  x${ratio.toFixed(1).padStart(5)} time  ` +
      `(a full scan would be x${expected.toFixed(0)})  ${verdict}`,
  );
}

console.log("\nmeasured conclusion:");
// NOTE ON rss, added after the figure it corrects was found to be a measurement artefact.
//
// The rows above come from sizes run in ONE process, and Node does not return freed pages promptly, so each row's rss is
// the peak of everything measured before it PLUS this size. Measuring 10k, 50k and 100k in sequence reported 1,939 MB for
// 100k; measured alone in its own process, 100k is 602 MB. That is a 3x overstatement of the loaded footprint and it is not
// a code change. Use scripts/measure-resources.ts for a per-size figure that means something.
console.log(
  "  NOTE ON rss: this script runs every size in ONE process, so each row's rss accumulates the peaks before it --\n" +
    "  1,939 MB was reported for 100k in sequence against 602 MB measured alone. Use scripts/measure-resources.ts for a\n" +
    "  per-size figure that means something.",
);
const slowest = [...rows].sort((a, b) => b.queryMs - a.queryMs)[0];
console.log(
  `  the largest corpus (${slowest.facts} facts) costs ${slowest.queryMs.toFixed(2)} ms mean, ` +
    `${slowest.p95Ms.toFixed(2)} ms p95, at ${slowest.rssMb} MB resident.`,
);
console.log(
  "  no optimisation was applied in this script; it establishes the baseline that a change must beat. " +
    "A change that does not move these numbers is not a performance change.",
);
