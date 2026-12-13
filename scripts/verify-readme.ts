/**
 * Cross-check the README's benchmark claims against BENCHMARK_RESULTS.json.
 *
 * The prose table and the JSON are supposed to be the same data. When they disagree, the
 * README is wrong -- and a wrong README is worse than no README because it is what people
 * quote. This script exists so the check is mechanical rather than a careful re-read.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const root = process.cwd();
const report = JSON.parse(readFileSync("BENCHMARK_RESULTS.json", "utf8"));
const readme = readFileSync("README.md", "utf8");

const problems: string[] = [];

function must(condition: boolean, message: string) {
  if (!condition) problems.push(message);
}

// --- corpus figures -----------------------------------------------------------
const corpusClaims: [string, string][] = [
  [`${report.corpus.facts.toLocaleString("en-US")} facts`, `${report.corpus.facts} facts`],
  [`${report.corpus.chains} four-stage chains`, "chains"],
  [`${report.corpus.queries} queries`, "queries"],
  [`${report.corpus.noise_records.toLocaleString("en-US")} distractors`, "distractors"],
  [`${report.corpus.edges.toLocaleString("en-US")} edges`, "edges"],
];

must(readme.includes(corpusClaims[0][0]), `README does not mention "${corpusClaims[0][0]}"`);
must(
  readme.includes(`${report.corpus.queries} queries`),
  `README does not state ${report.corpus.queries} queries`
);
must(
  readme.includes(String(report.corpus.queries)),
  `README query count disagrees: JSON says ${report.corpus.queries}`
);

// Per-kind counts.
const byKind = report.corpus.by_kind as Record<string, number>;
must(byKind.update === 100, `update count is ${byKind.update}, expected 100`);
must(byKind.multihop === 200, `multihop count is ${byKind.multihop}, expected 200`);
must(byKind.guardrail === 60, `guardrail count is ${byKind.guardrail}, expected 60`);
must(byKind.migration === 100, `migration count is ${byKind.migration}, expected 100`);
must(
  byKind["deep-migration"] === 50,
  `deep-migration count is ${byKind["deep-migration"]}, expected 50`
);

// The embedding path must be declared, and it must be the neural one when the report says so.
must(
  readme.includes("Xenova/all-MiniLM-L6-v2") || readme.includes("MiniLM"),
  "README does not name the embedding model"
);
must(
  report.embedding_model !== null,
  "the report was generated without a neural embedder, so README's neural claims are false"
);
if (report.embedding_model !== null) {
  must(
    report.embedded_vectors > 0,
    "embedding_model is set but no vectors were produced"
  );
}

// --- per-system headline rows -------------------------------------------------
type System = {
  name: string;
  tier: string;
  recall_at_5: number;
  recall_at_10: number;
  ndcg_at_10: number;
  mrr: number;
  stale_leakage_pct: number;
  guardrail_hijack_rate_pct: number;
  mean_ms: number;
  p50_ms: number;
  p95_ms: number;
  p99_ms: number;
  by_kind: Record<string, { recall_at_10: number; count: number }>;
};

const systems = report.systems as System[];

for (const system of systems) {
  // The row must exist in the README at all.
  must(readme.includes(system.name), `README does not mention system "${system.name}"`);

  // The four headline figures must appear verbatim with two decimals.
  const figures = [
    system.recall_at_5.toFixed(2),
    system.recall_at_10.toFixed(2),
    system.ndcg_at_10.toFixed(2),
    system.stale_leakage_pct.toFixed(2),
  ];

  for (const figure of figures) {
    must(
      readme.includes(figure),
      `README is missing ${system.name} figure ${figure}`
    );
  }
}

// --- tier separation ----------------------------------------------------------
const ours = systems.find((s) => s.name === "TC-SynPPR")!;
const fair = systems.filter((s) => s.tier === "fair");
const unfiltered = systems.filter((s) => s.tier === "unfiltered");

must(ours.tier === "ours", `TC-SynPPR tier is ${ours.tier}`);
must(ours.stale_leakage_pct === 0, "TC-SynPPR stale leakage should be 0");
for (const system of fair) {
  must(
    system.stale_leakage_pct === 0,
    `fair baseline ${system.name} has stale leakage ${system.stale_leakage_pct}, expected 0`
  );
}
must(unfiltered.length >= 2, `expected at least 2 unfiltered systems, got ${unfiltered.length}`);
for (const system of unfiltered) {
  must(
    system.stale_leakage_pct > 0,
    `unfiltered ${system.name} has 0 leakage, so the metric does not discriminate`
  );
}
// --- the claims the README makes in words -------------------------------------
//
// These check that the README's QUALITATIVE claims still match the numbers, so a future run
// that flips a win into a loss cannot leave optimistic prose behind.
const bm25 = systems.find((s) => s.name === "BM25-Filtered")!;
const staticPpr = systems.find((s) => s.name === "Static-Graph-PPR-Filtered")!;

// The dense baseline is named after its representation, which is the point: it uses a neural
// model now, so calling it "TFIDF-Cosine" would misdescribe the number it produced.
const dense = systems.find((s) => s.tier === "fair" && s.name.includes("Dense-Neural"));
must(
  dense !== undefined,
  "no fair baseline uses the neural embedder, so the README's neural claims are unsupported"
);
const oursGuard = ours.by_kind.guardrail.recall_at_10;
const bm25Guard = bm25.by_kind.guardrail.recall_at_10;

// Guardrail: this is the metric the README most easily mis-describes, because TC-SynPPR
// does NOT win it and an earlier draft claimed a three-way tie that the numbers contradict
// (TFIDF-Cosine scores 83.3%). The check therefore compares against the actual best fair
// baseline rather than against BM25 alone.
const fairGuard = fair
  .map((system) => ({ name: system.name, value: system.by_kind.guardrail.recall_at_10 }))
  .sort((a, b) => b.value - a.value);

const bestFairGuard = fairGuard[0];
const oursGuardRate = ours.by_kind.guardrail.recall_at_10;

if (bestFairGuard.value > oursGuardRate + 1e-9) {
  // TC loses. The README must name the system that beats it, not a different one.
  must(
    readme.includes("Guardrail recall loses to"),
    `guardrail is a loss to ${bestFairGuard.name} (${bestFairGuard.value} vs ${oursGuardRate}) ` +
      `but the README does not report a loss`
  );
  must(
    readme.includes(bestFairGuard.name),
    `the README does not name ${bestFairGuard.name}, the baseline that actually wins guardrail`
  );
  must(
    readme.includes(`${(bestFairGuard.value * 100).toFixed(1)}%`),
    `the README does not quote the winning guardrail figure ${(bestFairGuard.value * 100).toFixed(1)}%`
  );
  must(
    !readme.includes("Guardrail recall is a TIE"),
    "guardrail is a loss but the README calls it a tie"
  );
} else if (Math.abs(bestFairGuard.value - oursGuardRate) < 1e-9) {
  must(
    readme.includes("TIE"),
    "guardrail is a tie but the README does not say so"
  );
  must(
    !readme.includes("Guardrail recall loses to"),
    "guardrail is a tie but the README says TC loses"
  );
} else {
  must(
    !readme.includes("Guardrail recall loses to"),
    "guardrail is a win but the README says TC loses"
  );
}

// Multi-hop: lexical systems must score 0, and the README must quote the measured value.
const bm25Multi = bm25.by_kind.multihop.recall_at_10;
must(bm25Multi === 0, `README claims lexical gets 0% multihop, measured ${bm25Multi}`);
must(
  readme.includes(`${(ours.by_kind.multihop.recall_at_10 * 100).toFixed(1)}%`),
  `README does not state the measured multi-hop figure ${(ours.by_kind.multihop.recall_at_10 * 100).toFixed(1)}%`
);

// Five-hop: TC must beat Static-PPR, which is the entire point of the query kind.
const oursDeep = ours.by_kind.deep_migration.recall_at_10;
const staticDeep = staticPpr.by_kind.deep_migration.recall_at_10;
must(
  oursDeep > staticDeep,
  `README claims five-hop separates TC from Static-PPR, but TC=${oursDeep} Static=${staticDeep}`
);
must(
  readme.includes(`${(oursDeep * 100).toFixed(1)}%`),
  `README does not state the five-hop figure ${(oursDeep * 100).toFixed(1)}%`
);

// Two-hop migration: report whatever it actually is.
const oursMig = ours.by_kind.migration_old_vocab.recall_at_10;
const staticMig = staticPpr.by_kind.migration_old_vocab.recall_at_10;
if (Math.abs(oursMig - staticMig) < 1e-9) {
  must(readme.includes("TIE"), "two-hop migration is a tie but the README does not say so");
} else if (staticMig > oursMig) {
  must(
    readme.includes("LOSS") && readme.includes("migration"),
    `two-hop migration is a loss (${oursMig} vs ${staticMig}) that the README does not report`
  );
}

// The verdict must not call a tie a win.
const ties = (report.verdict as { outcome: string; beats_all_baselines: boolean }[]).filter(
  (entry) => entry.outcome === "tie"
);
for (const tie of ties) {
  must(!tie.beats_all_baselines, "a tie is marked beats_all_baselines: true");
}

// Hijack must be zero everywhere: a non-zero value would mean the guardrail fusion pollutes
// ordinary answers, and the README claims it does not.
for (const system of [...fair, ours]) {
  must(
    system.guardrail_hijack_rate_pct === 0,
    `${system.name} has a non-zero guardrail hijack rate (${system.guardrail_hijack_rate_pct}%)`
  );
}

// --- latency prose -------------------------------------------------------------
//
// The README quotes p50/p99 in prose as well as in the table, and prose is where stale
// numbers survive. Two lines carried p99 figures of 41.4 ms and 19.2 ms long after the
// measured values had moved to 24.4 ms and 23.66 ms -- found while writing launch copy that
// quoted the README. A table is regenerated; a sentence is not.
//
// This deliberately does NOT try to parse which percentile a number belongs to. An earlier
// attempt used /p50[^.]*?(\d+\.\d+)/ and matched across sentence fragments, attributing the
// p99 figure to p50 and vice versa -- a verifier that reports the wrong problem is worse than
// none. Instead: every latency-looking figure the prose quotes must equal SOME measured
// value, and the specific stale figures that caused this are named so they cannot return.
{
  const measured = new Set<string>();
  for (const system of [...fair, ours, ...unfiltered]) {
    for (const value of [system.p50_ms, system.p99_ms, system.mean_ms]) {
      measured.add(value.toFixed(2));
      measured.add(value.toFixed(1));
    }
  }

  // Named because they are the exact figures that went stale, and because a generic check
  // would accept them if some other system happened to land on the same value.
  const forbidden = ["41.4 ms", "18.1 ms", "19.2 ms", "7.50 ms", "9.04 ms"];
  for (const text of forbidden) {
    must(
      !readme.includes(text),
      `README still quotes the stale latency figure "${text}", which no longer matches any ` +
        `measured value`
    );
  }

  // Every "p50"/"p99" clause that ends in "N.NN ms" must resolve to a real measurement.
  for (const match of readme.matchAll(/\bp(?:50|99)\b[^\n]*?(\d+\.\d+)\s*ms/g)) {
    must(
      measured.has(match[1]),
      `README prose quotes ${match[1]} ms near a percentile label, which is not any ` +
        `measured p50/p99/mean value`
    );
  }
}

// --- installer claims ---------------------------------------------------------
//
// The README's compatibility matrix names six agents, their config paths, and a `bin` entry.
// Each of those is a promise a reader can act on, and a stale promise costs more than no
// promise: a developer who follows a wrong path concludes the tool is broken.
{
  const packageJson = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as {
    name: string;
    bin?: Record<string, string>;
    files?: string[];
    scripts?: Record<string, string>;
  };

  must(
    packageJson.bin?.cortexdb === "dist/cli.js",
    "package.json does not expose a `cortexdb` bin at dist/cli.js"
  );
  must(
    packageJson.scripts?.["build:cli"] !== undefined,
    "package.json has no build:cli script, so the bin entry cannot be produced"
  );

  // The six agents the README table advertises.
  const advertised: [string, string][] = [
    ["Claude Code", "~/.claude.json"],
    ["OpenAI Codex CLI", "~/.codex/config.toml"],
    ["Cursor", "~/.cursor/mcp.json"],
    ["Windsurf", "~/.codeium/windsurf/mcp_config.json"],
    ["Cline", "cline_mcp_settings.json"],
    ["Roo Code", "roo-cline/settings/mcp_settings.json"],
    ["Claude Desktop", "claude_desktop_config.json"],
  ];

  for (const [label, pathFragment] of advertised) {
    must(
      readme.includes(label),
      `the README compatibility matrix does not mention ${label}`
    );
    must(
      readme.includes(pathFragment),
      `the README does not state the config path for ${label} (${pathFragment})`
    );
  }

  // The one-command claim has to be the command that actually exists.
  must(
    readme.includes("cortexdb install"),
    "the README does not show `cortexdb install` as the one-command setup"
  );
  must(
    readme.includes("cortexdb init-rules"),
    "the README does not show `cortexdb init-rules`"
  );

  for (const document of [readme, readFileSync(join(root, "README.zh-CN.md"), "utf8")]) {
    must(!/\bnpx cortexdb\b|npm install -g cortexdb\b/.test(document), "unscoped package belongs to another project");
    must(document.includes('npm install -g "git+https://github.com/cndoin/CortexDB.git#next/cortexdb-v2"'),
      "installation must select the V2 preview branch");
  }
  must(packageJson.name === "@cndoin/cortexdb", "unexpected npm package identity");
  // Zero-clone support is a claim about the repository, not about the local checkout: it only
  // holds if `prepare` compiles the bundle that `files[]` also ships the inputs for. Checking
  // both halves catches the failure where `prepare` exists but its inputs are excluded from
  // the tarball -- which is exactly what happened, and it failed only for someone running
  // `npx github:cndoin/CortexDB`, never for the person who wrote it.
  must(
    packageJson.scripts?.prepare !== undefined,
    "package.json has no `prepare` script, so `npx github:cndoin/CortexDB` cannot build dist/ on install"
  );
  must(
    packageJson.scripts?.prepare?.includes("build:cli") === true,
    "`prepare` does not run build:cli, so the CLI bundle would be missing after install"
  );
  must(
    !(packageJson.scripts?.prepare?.includes("build") === true && packageJson.scripts.prepare === "npm run build"),
    "`prepare` runs the full build, which includes Next.js; zero-clone install must stay fast"
  );

  for (const input of ["src", "tsconfig.cli.json", "scripts/postbuild-cli.mjs", "app"]) {
    must(
      packageJson.files === undefined || packageJson.files.includes(input),
      `files[] omits ${input}, so \`prepare\` cannot run from the published tarball`
    );
  }

  // The README must point at the GitHub form, since that is the path that needs no clone.
  must(
    readme.includes('git+https://github.com/cndoin/CortexDB.git#next/cortexdb-v2'),
    "the README must select the V2 preview branch"
  );

  // `cortexdb ui` is advertised in the commands table and the prose.
  must(readme.includes("cortexdb ui"), "the README does not document `cortexdb ui`");
  must(
    readme.includes("--port"),
    "the README does not document the `--port` option for `cortexdb ui`"
  );

  // CI is claimed by a badge; a badge pointing at a missing workflow is a broken image.
  must(
    readme.includes("actions/workflows/ci.yml/badge.svg"),
    "the README does not carry the CI status badge"
  );
  must(
    existsSync(join(root, ".github", "workflows", "ci.yml")),
    ".github/workflows/ci.yml does not exist, so the README's CI badge is broken"
  );

  // The screenshots embedded for visitors must actually be files.
  for (const image of [
    "screenshots/inspector-graph.png",
    "screenshots/inspector-benchmark.png",
    "screenshots/verifier.png",
  ]) {
    must(readme.includes(image), `the README does not embed ${image}`);
    must(existsSync(join(root, image)), `${image} is referenced but missing`);
  }

  // Publishing depends on these; a wrong list ships a package that cannot start.
  for (const required of ["dist", "models"]) {
    must(
      packageJson.files === undefined || packageJson.files.includes(required),
      `package.json files[] omits ${required}, so a published package would not contain it`
    );
  }
}

// --- report -------------------------------------------------------------------
if (problems.length === 0) {
  console.log(`README matches BENCHMARK_RESULTS.json across ${systems.length} systems.`);
  console.log(`  facts=${report.corpus.facts} chains=${report.corpus.chains} queries=${report.corpus.queries} edges=${report.corpus.edges}`);
  console.log(`  tiers: fair=${fair.length} ours=1 unfiltered=${unfiltered.length}`);
  console.log(`  ties: ${ties.length}`);
  console.log(`  unfiltered leakage: ${unfiltered.map((s) => `${s.name}=${s.stale_leakage_pct}%`).join(", ")}`);
  process.exit(0);
}

console.log(`${problems.length} problem(s):`);
for (const problem of problems) console.log(`  - ${problem}`);
process.exit(1);
