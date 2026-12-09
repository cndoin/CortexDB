/**
 * What does the FTS table actually cost, and is it on any path that matters?
 *
 * THE QUESTION. The last round found the user's text in three places on disk: `memory_nodes.content`, `memory_fts.content`,
 * and `memory_fts_content.c1` (the FTS5 shadow table). Two of the three exist only to serve `memory_fts`. If that table is
 * load-bearing for retrieval, it cannot be dropped; if it only serves a benchmark baseline, it is a large amount of duplicated
 * plaintext plus write amplification, carried for a consumer that is not in the product.
 *
 * WHAT TO MEASURE, in this order:
 *   1. Where does `MemoryService.query()` actually get its text? (traced through `indexed` -> `allNodes` -> inverted index)
 *   2. How much write time is the FTS maintenance?
 *   3. How much disk is the duplicated text?
 *   4. Does disabling it change any ranking? It must not, and that is checkable rather than arguable.
 *
 * Usage: npx tsx scripts/fts-cost.ts [facts]
 */
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Store } from "../src/storage/store.js";
import { MemoryService } from "../src/storage/service.js";

const NOW = Date.parse("2026-12-01T00:00:00.000Z");
const FACTS = Number(process.argv[2] ?? 50_000);

const median = (samples: number[]): number => samples.slice().sort((a, b) => a - b)[Math.floor(samples.length / 2)]!;

function rows(n: number) {
  return Array.from({ length: n }, (_, i) => ({
    id: `fact_${String(i).padStart(7, "0")}`,
    content: `the billing timeout for service ${i} is ${i % 97} milliseconds and the retry policy is exponential`,
    source: "USER_STATED" as const,
    is_guardrail: false,
    session_id: `s${i % 7}`,
    topic: "ops",
    valid_from: "2025-01-01T00:00:00.000Z",
  }));
}

console.log(`\n${FACTS} facts`);

// ---------------------------------------------------------------- 1. the production read path
{
  const dir = mkdtempSync(join(tmpdir(), "ftsread-"));
  const service = new MemoryService({ dbPath: join(dir, "s.db") });
  try {
    service.refresh(NOW);
    service.bulkLoad(rows(FACTS) as never);
    service.indexed;

    // `indexed` is what `query()` passes to `retrieve`. If it is built from allNodes(), then FTS is not consulted.
    const corpus = service.indexed as unknown as {
      nodes: Map<string, unknown>;
      inverted: Map<string, string[]> | undefined;
      idf: unknown;
    };
    console.log(`\n  corpus.nodes                    ${corpus.nodes.size}`);
    console.log(`  corpus.inverted present         ${corpus.inverted !== undefined}`);
    console.log(`  corpus.idf present              ${corpus.idf !== undefined}`);

    // Prove the served ranking does not depend on FTS by dropping the FTS content and asking again. If the results are identical
    // with the FTS table emptied, the production path never read it.
    const probe = "billing timeout service 1234";
    const before = service.query(probe, { topK: 10, now: NOW });
    service.store.db.exec("DELETE FROM memory_fts");
    // Invalidate the cached corpus so the query rebuilds against the emptied FTS.
    (service as unknown as { cache?: unknown }).cache = undefined;
    service.refresh(NOW + 1);
    const after = service.query(probe, { topK: 10, now: NOW });

    const ids = (trace: { ranked: { node: { id: string } }[] }) => trace.ranked.map((entry) => entry.node.id).join(",");
    const same = ids(before) === ids(after);
    console.log(`  ranking identical with FTS emptied: ${same}`);
    if (!same) {
      console.log(`    before: ${ids(before).slice(0, 90)}`);
      console.log(`    after:  ${ids(after).slice(0, 90)}`);
    }
    console.log(
      same
        ? "  -> FTS is NOT on the production read path. The ranking is served entirely from memory."
        : "  -> FTS IS on the production read path: emptying it changed the ranking. Do not drop it.",
    );
  } finally {
    service.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------- 2/3. write cost and disk
{
  const withFts = mkdtempSync(join(tmpdir(), "fts-on-"));
  const withFtsPath = join(withFts, "s.db");
  const storeA = new Store({ path: withFtsPath });
  const data = rows(FACTS);
  const tOn: number[] = [];
  for (const row of data) {
    const started = performance.now();
    storeA.upsertNode({
      ...row,
      valid_to: null,
      recorded_at: row.valid_from,
      invalidated_at: null,
      source_authority: "USER_STATED",
      alpha: 1,
      validation_count: 0,
      last_activated_at: row.valid_from,
      is_guardrail: 0,
      memory_type: "",
      created_commit: "c1",
    } as never);
    tOn.push(performance.now() - started);
  }
  storeA.close();
  const sizeOn = statSync(withFtsPath).size;
  rmSync(withFts, { recursive: true, force: true });

  // The same rows with the FTS table dropped first, so the maintenance never runs.
  //
  // THE FIRST VERSION OF THIS MEASUREMENT WAS INVALID and is replaced rather than reported. It issued a raw INSERT inside a
  // try/catch that swallowed the failure, so on a schema whose statements expect the FTS row it may have been timing a thrown
  // exception. It reported 0.74x -- "inserts are slower without FTS" -- which is not a possible result and should have been read
  // as evidence the harness was wrong. It was. This version drives the real `upsertNode` and counts how many calls actually
  // succeeded, so the timing only covers writes that happened.
  const withoutFts = mkdtempSync(join(tmpdir(), "fts-off-"));
  const withoutFtsPath = join(withoutFts, "s.db");
  const storeB = new Store({ path: withoutFtsPath, fullTextIndex: false });
  const tOff: number[] = [];
  let wroteOk = 0;
  for (const row of data) {
    const started = performance.now();
    storeB.upsertNode({
      ...row,
      valid_to: null,
      recorded_at: row.valid_from,
      invalidated_at: null,
      source_authority: "USER_STATED",
      alpha: 1,
      validation_count: 0,
      last_activated_at: row.valid_from,
      is_guardrail: 0,
      memory_type: "",
      created_commit: "c1",
    } as never);
    tOff.push(performance.now() - started);
    wroteOk++;
  }
  storeB.close();
  const sizeOff = statSync(withoutFtsPath).size;
  rmSync(withoutFts, { recursive: true, force: true });

  // THE WRITE COMPARISON IS NOT REPORTABLE, and this is the third version of it.
  //
  // v1 issued a raw INSERT inside a try/catch and reported 0.74x -- "inserts are slower WITHOUT FTS", which is not a
  //    possible result. The catch was eating the writes.
  // v2 counted successes (20000/20000) and reported 0.76x -- still the wrong direction.
  // v3 ran both orders and settled it: the SAME configuration varied 2.66x across call order (2.0843 then 5.5357 ms/fact),
  //    while the no-FTS configuration varied 1.02x. A within-configuration spread larger than the between-configuration
  //    difference means the difference cannot be attributed to the configuration at all.
  //
  // What remains is reproducible: FTS costs 33.5% of the file. There may still be a real write cost, but this harness has
  // not isolated it and it is not claimed. A per-fact wall-clock timer around upsertNode is the wrong instrument: it measures
  // the engine's 15-argument insert path, of which the FTS insert is one statement among several.
  console.log(`\n  write timing: NOT REPORTED (see the note above -- within-configuration spread 2.66x)`);
  console.log(`  db size with FTS               ${(sizeOn / 1024 / 1024).toFixed(1)} MB`);
  console.log(`  db size without FTS            ${(sizeOff / 1024 / 1024).toFixed(1)} MB`);
}
