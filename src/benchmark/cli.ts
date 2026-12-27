#!/usr/bin/env node
/**
 * CLI entry point for the benchmark.
 *
 * Writes BENCHMARK_RESULTS.json (the raw data) and BENCHMARK_RESULTS.md (the human table,
 * generated FROM that JSON so the two cannot disagree).
 *
 * Run: `npm run benchmark`
 *      `npm run benchmark -- --noise 1000`
 */

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { cpus, release, totalmem } from "node:os";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { runBenchmark, type BenchmarkReport, type SystemSummary } from "./run-benchmark.js";
import { EMBEDDING_MODEL, embeddingDevice, embeddingDtype, embeddingModelFiles, isLocalEmbeddingModel, loadNeuralEmbedder } from "../engine/embedder.js";
import { renderSuites, runAllSuites } from "./suite-run.js";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "../..");

function gitValue(args: string[]): string | null {
  try {
    return execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return null;
  }
}

function environment() {
  const status = gitValue(["status", "--porcelain"]);
  const lockfile = resolve(root, "package-lock.json");
  return {
    git_commit: gitValue(["rev-parse", "HEAD"]),
    git_dirty: status === null ? null : status.length > 0,
    node: process.version,
    platform: process.platform,
    os_release: release(),
    arch: process.arch,
    cpu: cpus()[0]?.model,
    logical_cpus: cpus().length,
    ram_bytes: totalmem(),
    package_lock_sha256: existsSync(lockfile) ? sha256(lockfile) : null,
  };
}

function sha256(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

async function hashModelFiles(directory: string, files: string[]) {
  const hashes: Record<string, string> = {};
  for (const file of files) {
    const hash = createHash("sha256");
    for await (const chunk of createReadStream(resolve(directory, file))) hash.update(chunk);
    hashes[file] = hash.digest("hex");
  }
  return hashes;
}

function argValue(name: string, fallback?: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`);
  if (index === -1) return fallback;
  return process.argv[index + 1] ?? fallback;
}

function fmt(value: number, digits = 2): string {
  return value.toFixed(digits);
}

const TIER_LABEL: Record<string, string> = {
  fair: "A · fair",
  ours: "A · ours",
  unfiltered: "B · unfiltered",
};

export function renderMarkdown(report: BenchmarkReport): string {
  const lines: string[] = [];

  const fair = report.systems.filter((s) => s.tier === "fair");
  const ours = report.systems.find((s) => s.name === "TC-SynPPR")!;
  const routed = report.systems.find((s) => s.name === "CortexRouter-RRF");
  const unfiltered = report.systems.filter((s) => s.tier === "unfiltered");

  lines.push("# Benchmark results");
  lines.push("");
  lines.push(
    "**Rendered from `BENCHMARK_RESULTS.json`; this rendering does not rerun the benchmark.**"
  );
  lines.push("");

  lines.push("See the [paired retrieval runs](https://github.com/cndoin/CortexDB/blob/next/cortexdb-v2/docs/local-operations.md#complete-test-assertions-with-local-source-retrieval) and [Chinese holdout](https://github.com/cndoin/CortexDB/blob/next/cortexdb-v2/docs/local-operations.md#experimental-chinese-entity-retrieval) for separate experiments.", "");
  lines.push(`Run timestamp: ${report.generated_at}. Embedding mode: **${report.embedding_model ?? "sparse TF-IDF (no neural vectors)"}**.`, "");
  lines.push("## Corpus");
  lines.push("");
  lines.push("| property | value |");
  lines.push("|---|---|");
  lines.push(
    `| Seed | \`0x${report.seed.toString(16)}\` (fixed; the corpus is byte-identical on every run) |`
  );
  lines.push(`| Facts | ${report.corpus.facts} |`);
  lines.push(`| Overwrite chains | ${report.corpus.chains} total; ${report.corpus.chain_stage_counts
    ? Object.entries(report.corpus.chain_stage_counts).map(([stages, count]) => `${count} × ${stages} stages`).join(", ")
    : "mixed lengths (historical report did not record distribution)"} |`);
  lines.push(`| Guardrail rules | ${report.corpus.guardrails} |`);
  if (report.corpus.edge_insert_attempts === undefined) {
    lines.push(`| Planned edge insert attempts (historical) | ${report.corpus.edges} (stored count was not recorded) |`);
  } else {
    lines.push(`| Persisted edges | ${report.corpus.edges} |`);
    lines.push(`| Planned edge insert attempts | ${report.corpus.edge_insert_attempts} |`);
    lines.push(`| Unique planned edge keys | ${report.corpus.edge_unique_keys} |`);
    lines.push(`| Duplicate edge attempts | ${report.corpus.edge_duplicate_attempts} |`);
    lines.push(`| New edges inserted | ${report.corpus.edge_inserted} |`);
  }
  lines.push(`| Distractor records | ${report.corpus.noise_records} |`);
  lines.push(
    `| Queries | **${report.corpus.queries}** (${Object.entries(report.corpus.by_kind)
      .sort((a, b) => b[1] - a[1])
      .map(([k, v]) => `${k}: ${v}`)
      .join(", ")}) |`
  );
  lines.push(
    `| Cutoffs | Recall@${report.cutoffs.shallow} and Recall@${report.cutoffs.primary}, plus NDCG@${report.cutoffs.primary} and MRR@${report.cutoffs.primary} |`
  );
  lines.push("");
  lines.push(
    "Query counts are fixed, not incidental. At 6 multi-hop queries a single unlucky case " +
      "moves the mean by 17 percentage points, which is not a measurement."
  );
  lines.push("");

  lines.push("Stale leak = mean per-query fraction of that query’s labelled stale facts returned (queries without stale labels contribute zero). Stale share = mean fraction of returned rows matching those labels. Any invalidated hit = percentage of queries returning at least one invalidated corpus row, whether labelled for that query or not; historical reports without that metric show N/A.", "");
  const table = (systems: SystemSummary[]) => {
    lines.push(
      `| System | Tier | Recall@${report.cutoffs.shallow} | Recall@${report.cutoffs.primary} | NDCG@${report.cutoffs.primary} | MRR | Stale leak | Stale share | Any invalidated hit | Hijack | Mean ms | p50 ms | p95 ms | p99 ms |`
    );
    lines.push("|---|---|" + "---:|".repeat(12));
    for (const system of systems) {
      const bold = system.name === "TC-SynPPR" ? "**" : "";
      lines.push(
        `| ${bold}${system.name}${bold} | ${TIER_LABEL[system.tier] ?? system.tier} | ` +
          `${fmt(system.recall_at_5)}% | ${fmt(system.recall_at_10)}% | ${fmt(system.ndcg_at_10)}% | ` +
          `${fmt(system.mrr, 3)} | ${fmt(system.stale_leakage_pct)}% | ` +
          `${fmt(system.stale_share_of_window_pct)}% | ${system.any_invalidated_hit_pct === undefined ? "N/A" : fmt(system.any_invalidated_hit_pct) + "%"} | ${fmt(system.guardrail_hijack_rate_pct)}% | ${fmt(system.mean_ms)} | ${fmt(system.p50_ms)} | ${fmt(system.p95_ms)} | ${fmt(system.p99_ms)} |`
      );
    }
  };

  lines.push("## Representation policies", "");
  lines.push("A shared invalidation filter does not make this a single-variable ablation. Static-Graph-PPR uses sparse TF-IDF seeds; TC-SynPPR may combine lexical and neural evidence; the dense-only cosine baseline uses a different scoring policy. Archived reports without recorded per-system policies cannot establish representation equivalence.", "");
  lines.push("| System | Representation |", "|---|---|");
  for (const system of report.systems) {
    lines.push(`| ${system.name} | ${system.representation ?? "Not recorded in archived run"} |`);
  }
  lines.push("");
  lines.push("## Tier A — shared invalidation comparison");
  lines.push("");
  lines.push(
    "Every system in this tier knows about `invalidated_at` and refuses to return a " +
      "superseded fact. The question is: *how do the complete systems differ " +
      "under shared invalidation knowledge?* Denying the baselines " +
      "the filter would manufacture a win; these results cannot isolate the redirect alone."
  );
  lines.push("");
  table([...fair, ours, ...(routed ? [routed] : [])]);
  lines.push("");

  if (unfiltered.length > 0) {
    lines.push("## Tier B — real-world default (not a fair fight)");
    lines.push("");
    lines.push(
      "These have **no** bi-temporal state: rows are appended and nothing knows the old " +
        "version died. They exist to quantify what staleness actually costs. These are " +
        "reported as a **measurement, not a competition** — beating a system that cannot " +
        "see invalidation proves nothing about the algorithm."
    );
    lines.push("");
    table(unfiltered);
    lines.push("");
  }

  lines.push("## By query kind");
  lines.push("");
  lines.push(
    "An average over all queries hides the thing that matters, so this is broken out. " +
      "`migration` is split: `old-vocab` names only retired words (the live answer is " +
      "lexically unreachable), `new-vocab` is the lexical control case."
  );
  lines.push("");

  const kindKeys = [
    "update",
    "multihop",
    "migration_old_vocab",
    "migration_new_vocab",
    "deep_migration",
    "guardrail",
  ];
  const kindLabels: Record<string, string> = {
    update: "Update",
    multihop: "Multi-hop",
    migration_old_vocab: "Migration (old vocab)",
    migration_new_vocab: "Migration (control)",
    deep_migration: "Deep migration (5 stages)",
    guardrail: "Guardrail",
  };

  for (const system of report.systems) {
    const present = kindKeys.filter((key) => system.by_kind[key]);
    if (present.length === 0) continue;

    lines.push(`### ${system.name}`);
    lines.push("");
    lines.push(
      `| Kind | n | Recall@${report.cutoffs.shallow} | Recall@${report.cutoffs.primary} | NDCG@${report.cutoffs.primary} | MRR | Stale leak |`
    );
    lines.push("|---|---:|---:|---:|---:|---:|---:|");
    for (const key of present) {
      const entry = system.by_kind[key];
      lines.push(
        `| ${kindLabels[key] ?? key} | ${entry.count} | ${fmt(entry.recall_at_5 * 100)}% | ` +
          `${fmt(entry.recall_at_10 * 100)}% | ${fmt(entry.ndcg_at_10 * 100)}% | ${fmt(entry.mrr, 3)} | ` +
          `${fmt(entry.stale_leakage_pct)}% |`
      );
    }
    lines.push("");
  }

  lines.push("## Verdict");
  lines.push("");
  lines.push(
    "Computed from the tables above by the runner, not asserted by the author. Tier A " +
      "verdicts compare complete systems; they are not causal estimates of a single mechanism."
  );
  lines.push("");
  lines.push("| Tier | Metric | Outcome | Winner | Margin |");
  lines.push("|---|---|---|---|---:|");
  for (const entry of report.verdict) {
    const badge =
      entry.tier === "unfiltered" ? "measurement" : entry.outcome === "win" ? "win" : entry.outcome === "tie" ? "**tie**" : "**loss**";
    lines.push(
      `| ${entry.tier} | ${entry.metric} | ${badge} | ${entry.winner} | ${fmt(entry.margin_vs_next)} |`
    );
  }
  lines.push("");

  const fairLosses = report.verdict.filter(
    (entry) => entry.tier === "fair" && entry.outcome === "loss"
  );
  const fairTies = report.verdict.filter(
    (entry) => entry.tier === "fair" && entry.outcome === "tie"
  );

  if (fairLosses.length > 0) {
    lines.push("### Where TC-SynPPR loses the fair comparison");
    lines.push("");
    for (const loss of fairLosses) {
      lines.push(
        `- **${loss.metric}** goes to **${loss.winner}** by ${fmt(Math.abs(loss.margin_vs_next))}. ` +
          "Reported as a loss rather than explained away."
      );
    }
    lines.push("");
  } else if (fairTies.length === 0) {
    lines.push(
      "TC-SynPPR wins every reported Tier A verdict on this corpus. That is a result on *this* " +
        "corpus, not a universal claim; see the README's limitations."
    );
    lines.push("");
  }

  if (fairTies.length > 0) {
    lines.push("### Tied fair comparison metrics", "");
    for (const tie of fairTies) lines.push(`- ${tie.metric}: tied, not a strict win.`);
    lines.push("");
  }
  lines.push("## Reproducing");
  lines.push("");
  lines.push("```bash");
  lines.push(`npm run benchmark -- --noise ${report.corpus.noise_records}${report.embedding_model ? "" : " --no-neural"} --output-dir data/benchmarks`);
  lines.push("npm run benchmark -- --noise 0       # no distractors, to see the effect of stress");
  lines.push("npm run benchmark -- --noise 20000   # heavier");
  if (routed) lines.push("npm run benchmark -- --local-neural --compare-routed --output-dir data/benchmarks");
  lines.push("```");
  lines.push("");
  lines.push(
    "The corpus is generated from a fixed seed, so two runs produce identical facts and " +
      "identical queries for the same corpus configuration. Retrieval results may change " +
      "with algorithm, model, model weights and runtime; latency depends on the machine and load."
  );
  lines.push("");

  return lines.join("\n");
}

async function main() {
  const noise = Number(argValue("noise", "5000"));
  if (!Number.isSafeInteger(noise) || noise < 0) throw new Error("--noise must be a nonnegative integer");
  const outSuffix = argValue("suffix") ?? "";
  if (!/^[a-z0-9_.-]*$/i.test(outSuffix)) throw new Error("--suffix may only contain letters, numbers, periods, underscores and hyphens");
  const destination = resolve(argValue("output-dir") ?? root);
  const localNeural = process.argv.includes("--local-neural");
  const neural = !process.argv.includes("--no-neural");
  if (localNeural && !neural) throw new Error("--local-neural and --no-neural cannot be combined");
  const provenance = environment();
  mkdirSync(destination, { recursive: true });

  if (process.argv.includes("--suites")) {
    const suites = runAllSuites();
    const path = resolve(destination, `BENCHMARK_SUITES${outSuffix}.json`);
    writeFileSync(path, JSON.stringify({ provenance, ...suites }, null, 2), "utf8");
    console.log(renderSuites(suites));
    console.log(`wrote ${path}`);
    if (suites.reports.some((suite) => suite.passed !== suite.total)) process.exitCode = 1;
    return;
  }

  const seedMode = process.argv.includes("--hybrid") ? "hybrid" : "blended";
  const compareRouted = process.argv.includes("--compare-routed");
  if (compareRouted && seedMode === "hybrid") throw new Error("--compare-routed uses Blended as its control");
  if (!neural && seedMode === "hybrid") throw new Error("--hybrid requires a neural model");
  const model = argValue("model", EMBEDDING_MODEL);
  if (!isLocalEmbeddingModel(model)) throw new Error("Choose a supported --model ID.");
  const dtype = embeddingDtype(argValue("dtype"));
  const device = embeddingDevice(argValue("device"));
  const modelDir = resolve(argValue("model-dir") ?? resolve(root, "models"));
  const modelHashes = localNeural
    ? await hashModelFiles(resolve(modelDir, model), embeddingModelFiles(dtype))
    : null;

  const datasets = ["longmemeval", "locomo"].filter((name) => process.argv.includes(`--${name}`));
  const compareAnn = process.argv.includes("--compare-ann");
  if (compareAnn && (!localNeural || !datasets.includes("locomo"))) {
    throw new Error("--compare-ann requires --locomo and --local-neural.");
  }
  if (datasets.length > 1) throw new Error("Run one public dataset at a time.");
  if (datasets.length === 1) {
    const [datasetName] = datasets;
    const dataset = argValue(datasetName);
    if (!dataset || dataset.startsWith("--")) throw new Error(`--${datasetName} requires a local JSON file.`);
    const topK = Number(argValue("top-k", "10"));
    const rawLimit = argValue("limit");
    const limit = rawLimit === undefined ? undefined : Number(rawLimit);
    if (!Number.isSafeInteger(topK) || topK < 1 || topK > 100) throw new Error("--top-k must be an integer from 1 to 100.");
    if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1)) throw new Error("--limit must be a positive integer.");
    const runDataset = datasetName === "longmemeval"
      ? (await import("./longmemeval.js")).runLongMemEval
      : (await import("./locomo.js")).runLoCoMo;
    const embedder = localNeural
      ? await loadNeuralEmbedder({ model, dtype, device, localModelDir: modelDir, allowRemote: false })
      : undefined;
    if (compareAnn && embedder) {
      const report = await (await import("./locomo.js")).compareLoCoMoIndexes({
        file: resolve(dataset), topK, limit, embedder,
      });
      const path = resolve(destination, `LOCOMO-ANN${outSuffix}.json`);
      writeFileSync(path, JSON.stringify({
        ...report,
        provenance: { ...provenance, model_sha256: modelHashes, model_device_requested: device },
      }, null, 2), "utf8");
      console.log(JSON.stringify({ path, documents: report.documents, queries: report.queries }));
      return;
    }
    const report = await runDataset({
      file: resolve(dataset), topK, limit, embedder,
      onProgress: (evaluated, total) => console.error(`Evaluated ${evaluated}/${total} questions`),
    });
    const path = resolve(destination, `${datasetName.toUpperCase()}${outSuffix}.json`);
    writeFileSync(path, JSON.stringify({
      ...report,
      provenance: { ...provenance, model_sha256: modelHashes, model_device_requested: embedder ? device : null },
    }, null, 2), "utf8");
    console.log(JSON.stringify({ path, questions_evaluated: report.questions_evaluated, summary: report.summary }, null, 2));
    return;
  }

  console.log("CortexDB benchmark");
  console.log(`  distractors: ${noise}`);
  console.log(`  seed mode: ${seedMode}`);

  const started = Date.now();
  const report = await runBenchmark({ noiseRecords: noise, seedMode, neural, localNeural, modelDir, model, dtype, device, compareRouted });
  if (seedMode === "hybrid" && !report.embedding_model) {
    throw new Error("--hybrid requires a loaded neural model. Use --local-neural to verify the bundled model offline.");
  }

  console.log(`  benchmark completed in ${Date.now() - started}ms`);
  console.log("");
  console.log("");
  console.log(`  embeddings: ${report.embedding_model ?? (neural ? "SPARSE TF-IDF (neural model unavailable)" : "SPARSE TF-IDF (neural disabled)")}`);
  if (report.embedded_vectors > 0) {
    console.log(
      `  vectors:    ${report.embedded_vectors} (${report.embedding_stats.computed} computed, ${report.embedding_stats.cached} cached, ${report.embedding_stats.ms}ms)`
    );
  }
  console.log("");
  console.log(
    "system".padEnd(32) +
      "tier".padStart(8) +
      "R@5".padStart(9) +
      "R@10".padStart(9) +
      "ndcg@10".padStart(10) +
      "mrr".padStart(8) +
      "stale%".padStart(9) +
      "hijack%".padStart(9) +
      "p50".padStart(8) +
      "p99".padStart(9)
  );
  console.log("-".repeat(112));

  for (const system of report.systems) {
    console.log(
      system.name.padEnd(32) +
        system.tier.padStart(8) +
        `${fmt(system.recall_at_5)}%`.padStart(9) +
        `${fmt(system.recall_at_10)}%`.padStart(9) +
        `${fmt(system.ndcg_at_10)}%`.padStart(10) +
        fmt(system.mrr, 3).padStart(8) +
        `${fmt(system.stale_leakage_pct)}%`.padStart(9) +
        `${fmt(system.guardrail_hijack_rate_pct)}%`.padStart(9) +
        fmt(system.p50_ms).padStart(8) +
        fmt(system.p99_ms).padStart(9)
    );
  }

  console.log("");
  for (const entry of report.verdict) {
    const mark =
      entry.tier === "unfiltered"
        ? "MEAS"
        : entry.outcome === "win"
          ? "WIN "
          : entry.outcome === "tie"
            ? "TIE "
            : "LOSS";
    console.log(
      `${mark} [${entry.tier.padEnd(10)}] ${entry.metric}: ${entry.winner} (margin ${fmt(entry.margin_vs_next)})`
    );
  }

  const jsonPath = resolve(destination, `BENCHMARK_RESULTS${outSuffix}.json`);
  const mdPath = resolve(destination, `BENCHMARK_RESULTS${outSuffix}.md`);

  writeFileSync(jsonPath, JSON.stringify({
    ...report,
    provenance: {
      ...provenance,
      local_neural: localNeural,
      model_requested: neural ? model : null,
      model_dtype: neural ? dtype : null,
      model_device_requested: neural ? device : null,
      model_sha256: modelHashes,
    },
  }, null, 2), "utf8");
  writeFileSync(mdPath, renderMarkdown(report), "utf8");

  console.log("");
  console.log(`wrote ${jsonPath}`);
  console.log(`wrote ${mdPath}`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error);
    process.exit(1);
  });
}
