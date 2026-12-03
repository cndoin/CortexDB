/**
 * Cross-check the README's benchmark claims against BENCHMARK_RESULTS.json.
 *
 * The prose table and the JSON are supposed to be the same data. When they disagree, the
 * README is wrong -- and a wrong README is worse than no README because it is what people
 * quote. This script exists so the check is mechanical rather than a careful re-read.
 */
import { readFileSync } from "node:fs";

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
must(readme.includes("460 queries"), `README does not state 460 queries`);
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

// --- per-system headline rows -------------------------------------------------
type System = {
  name: string;
  tier: string;
  recall_at_5: number;
  recall_at_10: number;
  ndcg_at_10: number;
  mrr: number;
  stale_leakage_pct: number;
  mean_ms: number;
  p95_ms: number;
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
// Guardrail: the README says TC loses to BM25. Verify it actually does.
const bm25 = systems.find((s) => s.name === "BM25-Filtered")!;
const oursGuard = ours.by_kind.guardrail.recall_at_10;
const bm25Guard = bm25.by_kind.guardrail.recall_at_10;
must(
  bm25Guard > oursGuard,
  `README claims TC loses guardrail to BM25, but TC=${oursGuard} BM25=${bm25Guard}`
);
must(
  readme.includes(`${(oursGuard * 100).toFixed(1)}%`),
  `README guardrail figure for TC does not match ${(oursGuard * 100).toFixed(1)}%`
);
must(
  readme.includes(`${(bm25Guard * 100).toFixed(1)}%`),
  `README guardrail figure for BM25 does not match ${(bm25Guard * 100).toFixed(1)}%`
);

// Multi-hop: lexical systems must score 0, TC must score 100.
const bm25Multi = bm25.by_kind.multihop.recall_at_10;
must(bm25Multi === 0, `README claims lexical gets 0% multihop, measured ${bm25Multi}`);
must(
  ours.by_kind.multihop.recall_at_10 === 1,
  `TC multihop is ${ours.by_kind.multihop.recall_at_10}, README claims 100%`
);

// Migration old-vocab: the README says it is a TIE with the static baseline.
const staticPpr = systems.find((s) => s.name === "Static-Graph-PPR-Filtered")!;
must(
  ours.by_kind.migration_old_vocab.recall_at_10 ===
    staticPpr.by_kind.migration_old_vocab.recall_at_10,
  "README claims migration old-vocab is a tie with Static-Graph-PPR, but the values differ"
);

// The verdict must contain a tie and must not call it a win.
const ties = (report.verdict as { outcome: string; beats_all_baselines: boolean }[]).filter(
  (entry) => entry.outcome === "tie"
);
must(ties.length > 0, "expected at least one verdict tie");
for (const tie of ties) {
  must(!tie.beats_all_baselines, "a tie is marked beats_all_baselines: true");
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
