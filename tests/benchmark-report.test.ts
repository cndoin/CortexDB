import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { renderMarkdown } from "../src/benchmark/cli.js";
import type { BenchmarkReport } from "../src/benchmark/run-benchmark.js";

const historical = JSON.parse(readFileSync(new URL("../BENCHMARK_RESULTS.json", import.meta.url), "utf8")) as BenchmarkReport;

describe("benchmark report evidence", () => {
  it("renders rectangular tables and every distinct query kind", () => {
    const markdown = renderMarkdown(historical);
    assert.match(markdown, /deep.migration \(5 stages\)/i);
    assert.match(markdown, /Xenova\/all-MiniLM-L6-v2@q8/);
    assert.match(markdown, /historical report did not record distribution/);
    // Tables have equal columns, including alignment separators. Each run renders
    // one deep-migration row per system, preserving its own metric not an overall metric.
    let columns = 0;
    for (const line of markdown.split("\n")) {
      if (!line.startsWith("|")) {
        columns = 0;
        continue;
      }
      const count = line.split("|").length - 2;
      if (!columns) columns = count;
      assert.equal(count, columns, line);
    }
    assert.equal(markdown.match(/\| Deep migration \(5 stages\) \|/g)?.length, historical.systems.length);
  });

  it("distinguishes archived edge attempts from actual persisted graph counts", () => {
    const archived = renderMarkdown(historical);
    assert.match(archived, /Planned edge insert attempts \(historical\) \| 1950 \(stored count was not recorded\)/);
    const report = structuredClone(historical);
    Object.assign(report.corpus, {
      edges: 1300, edge_insert_attempts: 1950, edge_unique_keys: 1300,
      edge_duplicate_attempts: 650, edge_inserted: 1300,
    });
    const markdown = renderMarkdown(report);
    assert.match(markdown, /Persisted edges \| 1300 \|/);
    assert.match(markdown, /Planned edge insert attempts \| 1950 \|/);
    assert.match(markdown, /Duplicate edge attempts \| 650 \|/);
  });

  it("labels sparse mode, ties, actual noise count and global stale metrics", () => {
    const report = structuredClone(historical);
    report.embedding_model = null;
    report.corpus.noise_records = 0;
    report.corpus.chain_stage_counts = { "2": 50, "4": 200, "5": 50 };
    report.systems[0].any_invalidated_hit_pct = 12.34;
    const fair = report.verdict.filter((row) => row.tier === "fair");
    for (const row of fair) {
      row.outcome = "tie";
      row.winner = "tie";
      row.beats_all_baselines = false;
      row.margin_vs_next = 0;
    }
    const markdown = renderMarkdown(report);
    assert.match(markdown, /sparse TF-IDF \(no neural vectors\)/);
    assert.match(markdown, /--noise 0 --no-neural/);
    assert.match(markdown, /12\.34%/);
    assert.match(markdown, /50 × 2 stages/);
    assert.match(markdown, /Tied fair comparison metrics/);
    assert.doesNotMatch(markdown, /wins every/);
    assert.match(markdown, /\| unfiltered \| .* \| measurement \|/);
  });
});

import { verifyBenchmarkReadme } from "../src/benchmark/readme-verification.js";

describe("README benchmark table verification", () => {
  const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");
  const bm25 = readme.split("\n").find((line) => line.startsWith("| BM25-Filtered | 43.53%"))!;
  it("accepts the exact historical data rendered in the README", () => {
    assert.deepEqual(verifyBenchmarkReadme(readme, historical), []);
  });
  it("accepts the same valid tables with CRLF checkout bytes", () => {
    const crlf = readme.replace(/\r?\n/g, "\r\n");
    assert.deepEqual(verifyBenchmarkReadme(crlf, historical), []);
  });
  it("still diagnoses an actual missing column in a CRLF row", () => {
    const lf = readme.replace(/\r\n/g, "\n");
    const row = lf.split("\n").find((line) => line.startsWith("| BM25-Filtered | 43.53%"))!;
    const malformed = lf.replace(row, row.replace(" | 13.81", "")).replace(/\n/g, "\r\n");
    const problems = verifyBenchmarkReadme(malformed, historical);
    assert.ok(problems.some((p) => p.includes("BM25-Filtered has 9 columns, expected 10")));
    assert.ok(problems.some((p) => p.includes("BM25-Filtered / p99 ms")));
  });
  it("verifies historical versus persisted edge metrics in their proper schema", () => {
    const report = structuredClone(historical);
    Object.assign(report.corpus, {
      edges: 1300, edge_insert_attempts: 1950, edge_unique_keys: 1300,
      edge_duplicate_attempts: 650, edge_inserted: 1300,
    });
    const newReadme = readme.replace(
      "1,950 planned edge insert attempts (historical report did not record persisted edge count)",
      "1,300 persisted edges, 1,950 planned edge insert attempts, 1,300 unique planned edge keys, 650 duplicate edge attempts, 1,300 new edges inserted",
    );
    assert.deepEqual(verifyBenchmarkReadme(newReadme, report), []);
    assert.ok(verifyBenchmarkReadme(newReadme.replace("650 duplicate edge attempts", "651 duplicate edge attempts"), report)
      .some((problem) => problem.includes("missing edge metric: duplicate edge attempts")));
    assert.ok(verifyBenchmarkReadme(readme.replace("1,950 planned edge insert attempts", "1,950 persisted edges"), historical)
      .some((problem) => problem.includes("Historical benchmark")));
  });

  it("rejects duplicate rows", () => {
    const problems = verifyBenchmarkReadme(readme.replace(bm25, bm25 + "\n" + bm25), historical);
    assert.ok(problems.some((p) => p.includes("duplicate row BM25-Filtered")));
  });
  it("rejects cross-column figures even if both appear elsewhere", () => {
    const bad = bm25.replace("43.53% | 46.08%", "46.08% | 43.53%");
    const problems = verifyBenchmarkReadme(readme.replace(bm25, bad), historical);
    assert.ok(problems.some((p) => p.includes("BM25-Filtered / R@5")));
    assert.ok(problems.some((p) => p.includes("BM25-Filtered / R@10")));
  });
  it("rejects missing columns and wrong per-kind scores", () => {
    const wrongWidth = bm25.replace(" | 13.81", "");
    const kind = readme.split("\n").find((line) => line.startsWith("| BM25-Filtered | 100.00%"))!;
    const bad = kind.replace("100.00% | 0.00%", "100.00% | 46.08%");
    const problems = verifyBenchmarkReadme(readme.replace(bm25, wrongWidth).replace(kind, bad), historical);
    assert.ok(problems.some((p) => p.includes("has 9 columns")));
    assert.ok(problems.some((p) => p.includes("BM25-Filtered / Multi-hop")));
  });
});
