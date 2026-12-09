/**
 * Cross-process determinism, and the measurement mistake that made me report it as broken.
 *
 * THE RETRACTION THIS FILE PINS. I reported that retrieval was not bit-identical across processes, blamed
 * `this.config = { ...DEFAULT_CONFIG, now: Date.now(), ... }` in the ServiceStore constructor, and wrote that "cross-process
 * bit-identical output does not hold". That was wrong.
 *
 * `refresh(now)` sets `this.fixedNow = now`, and the query path reads `options.now ?? this.fixedNow ?? Date.now()`. So a
 * caller passing `now` never reaches the wall clock. What I had done was bypass `query()` and call `buildSeedVector` directly
 * with `(service as any).config` -- the CONSTRUCTION-TIME object that does not carry `fixedNow`. Measured that way, the clock
 * changes between processes and the seed changes with it. Measured through the public API, three separate processes produce
 * identical output.
 *
 * WHY A TEST RATHER THAN A NOTE. The property "two processes agree" is what every benchmark and every cache claim in this
 * project rests on. It deserves an assertion, not a paragraph. A regression here would be invisible otherwise: each process
 * would still be internally consistent, and every single-process test would keep passing.
 *
 * HOW IT IS TESTED. A child process is spawned, runs the same query, and prints the ranking to 17 significant digits. The
 * parent does the same and compares. Two processes, one assertion -- the actual claim, not a proxy for it.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import { MemoryService } from "../src/storage/service.js";

const NOW = Date.parse("2026-12-01T00:00:00.000Z");

const FACTS = Array.from({ length: 300 }, (_, i) => ({
  id: `fact_${i}`,
  content: `fact ${i} about term${i % 20} and term${(i * 7) % 20}`,
  source: "USER_STATED" as const,
  is_guardrail: false,
  session_id: `s${i % 5}`,
  topic: "t",
  valid_from: "2025-01-01T00:00:00.000Z",
}));

/** Build a store from FACTS and return the ranking of one query, scores to 17 significant digits. */
function rankingIn(dir: string): string {
  const service = new MemoryService({ dbPath: join(dir, "s.db") });
  try {
    service.bulkLoad(FACTS as never);
    service.refresh(NOW);
    const trace = service.query("term5 term9", { topK: 10, now: NOW });
    return trace.ranked.map((entry) => `${entry.node.id}:${entry.score.toPrecision(17)}`).join(",");
  } finally {
    service.close();
  }
}

describe("cross-process determinism", () => {
  it("produces the same ranking in a second process as in this one", () => {
    // The child writes its ranking to a file; the parent compares. A child that crashed, printed nothing, or wrote a partial
    // line must fail rather than silently compare against an empty string.
    const parentDir = mkdtempSync(join(tmpdir(), "det-parent-"));
    const childDir = mkdtempSync(join(tmpdir(), "det-child-"));
    try {
      const parent = rankingIn(parentDir);
      assert.ok(parent.length > 0, "the parent produced no ranking, so there is nothing to compare");

      const script = join(childDir, "child.mjs");
      const out = join(childDir, "out.txt");
      writeFileSync(
        script,
        [
          `import { MemoryService } from ${JSON.stringify(new URL("../src/storage/service.ts", import.meta.url).href)};`,
          `import { writeFileSync } from "node:fs";`,
          `const NOW = ${NOW};`,
          `const FACTS = ${JSON.stringify(FACTS)};`,
          `const s = new MemoryService({ dbPath: ${JSON.stringify(join(childDir, "s.db"))} });`,
          `s.bulkLoad(FACTS);`,
          `s.refresh(NOW);`,
          `const t = s.query("term5 term9", { topK: 10, now: NOW });`,
          `writeFileSync(${JSON.stringify(out)}, t.ranked.map((e) => \`\${e.node.id}:\${e.score.toPrecision(17)}\`).join(","), "utf8");`,
          `s.close();`,
        ].join("\n"),
        "utf8",
      );

      execFileSync(process.execPath, ["--import", "tsx", script], { stdio: "pipe", timeout: 120_000 });

      const child = execFileSync(process.execPath, ["-e", `process.stdout.write(require("node:fs").readFileSync(${JSON.stringify(out)}, "utf8"))`], {
        encoding: "utf8",
      });

      assert.ok(child.length > 0, "the child produced no ranking; the determinism claim is untested, not satisfied");
      assert.equal(
        child,
        parent,
        "two processes disagree on the ranking. If the clock or any other ambient input reaches the solver, the benchmark and " +
          "every cache claim in this project become unverifiable across runs.",
      );
    } finally {
      rmSync(parentDir, { recursive: true, force: true });
      rmSync(childDir, { recursive: true, force: true });
    }
  });

  it("does not reach the wall clock when the caller supplies `now`", () => {
    // THE SPECIFIC DEFECT I WRONGLY REPORTED. Two stores built at different instants, both asked for the same `now`, must
    // agree. If `config.now` captured at construction leaked into the solve, these would differ by whatever the clock did
    // between the two constructors -- which is exactly the symptom I misinterpreted.
    const first = mkdtempSync(join(tmpdir(), "now-a-"));
    const second = mkdtempSync(join(tmpdir(), "now-b-"));
    try {
      const a = rankingIn(first);
      // A real delay, so a leaking wall clock produces a different answer rather than a coincidentally equal one.
      const until = Date.now() + 15;
      while (Date.now() < until) {
        // spin
      }
      const b = rankingIn(second);
      assert.equal(a, b, "the same query with the same explicit `now` disagreed; the caller's clock is not being honoured");
    } finally {
      rmSync(first, { recursive: true, force: true });
      rmSync(second, { recursive: true, force: true });
    }
  });

  it("DOES change when `now` changes, so the previous test is not vacuous", () => {
    // A test that two runs agree is worthless if the engine ignores `now` entirely. This asserts the sensitivity that makes
    // the agreement meaningful: a different instant must be able to produce a different ranking, because decay depends on it.
    const dir = mkdtempSync(join(tmpdir(), "now-c-"));
    try {
      const service = new MemoryService({ dbPath: join(dir, "s.db") });
      try {
        service.bulkLoad(FACTS as never);
        service.refresh(NOW);
        const atNow = service.query("term5 term9", { topK: 10, now: NOW });
        // A year later: every fact has decayed further, and the seed weights are built from that decay.
        const later = service.query("term5 term9", { topK: 10, now: NOW + 365 * 24 * 3600 * 1000 });
        const a = atNow.ranked.map((e) => e.score.toPrecision(17)).join(",");
        const b = later.ranked.map((e) => e.score.toPrecision(17)).join(",");
        assert.notEqual(a, b, "a query one year later produced identical scores, so `now` is not reaching the decay");
      } finally {
        service.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
