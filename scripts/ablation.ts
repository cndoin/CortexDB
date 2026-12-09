/**
 * Ablation study for the five-factor propagation matrix (module 03).
 *
 * WHY THIS IS A SCRIPT AND NOT A CLAIM. Adding four factors to a transition matrix and reporting a
 * higher recall proves nothing: any change moves a number, and the corpus is one the author built.
 * The only defensible statement is a CONTROLLED comparison -- same corpus, same seeds, same solver,
 * same clock, one factor at a time -- with the losses reported as loudly as the wins.
 *
 * TWO CORPORA, AND THE FIRST RESULT IS A NEGATIVE ONE.
 *
 *   1. The 510-query regression corpus. Its graph is a FUNCTIONAL graph: every one of its 1,100
 *      edges is the only outgoing edge of its source node. Row normalisation over a single edge
 *      always yields 1.0, so φ, C, R, T and U all cancel and every configuration produces an
 *      identical ranking. That corpus cannot measure a weight matrix, and this report says so
 *      instead of quietly presenting ten identical rows as a success.
 *   2. A branching corpus built for this question alone (src/benchmark/graph-corpus.ts), where hubs
 *      really do split their mass. It is small and deterministic by design: the question is whether
 *      each factor moves the ranking in the direction it claims, not how many facts it can chew.
 *
 * The regression numbers are still reported, because the matrix must not REGRESS the frozen
 * baseline either -- "no change" is the correct and desirable result there.
 *
 * THE CONTROL IS THE V1 MATRIX, not "everything off". φ stays on in every configuration, because no
 * shipped version of this engine ever used uniform edge weights. See basisOf().
 *
 * Run: npx tsx scripts/ablation.ts [--noise N] [--no-neural] [--suffix .ablation]
 */

import { writeFileSync } from "node:fs";
import { resolve } from "node:path";

import { generateCorpus } from "../src/benchmark/corpus.js";
import { generateGraphCorpus, GRAPH_CORPUS_EPOCH } from "../src/benchmark/graph-corpus.js";
import { ABLATION_FINDINGS, CORPUS_FINDINGS } from "../src/benchmark/ablation-findings.js";
import { MemoryService } from "../src/storage/service.js";
import { indexCorpus, retrieve, type IndexedCorpus } from "../src/engine/tc-synppr.js";
import { loadNeuralEmbedder, embeddingKey, packVector, unpackVector } from "../src/engine/embedder.js";
import { nodeFromRow } from "../src/engine/node.js";
import { DEFAULT_CONFIG, type SynPPRConfig, type MemoryNode } from "../src/engine/types.js";
import {
  ABLATABLE_FACTORS,
  FULL_WEIGHTS,
  basisOf,
  onlyFactor,
  withoutFactor,
  type WeightConfig,
} from "../src/engine/weights.js";

interface QueryResult {
  query: string;
  kind: string;
  expected: string[];
  returned: string[];
  stale: number;
}

interface Summary {
  config: string;
  recall_at_5: number;
  recall_at_10: number;
  ndcg_at_10: number;
  mrr: number;
  stale_leakage_pct: number;
  mean_ms: number;
  p95_ms: number;
  by_kind: Record<string, number>;
  preferences?: { satisfied: number; asserted: number; rate: number };
}

interface EvalQuery {
  text: string;
  kind: string;
  relevant: string[];
  stale: string[];
}

interface EvalOptions {
  graph: IndexedCorpus;
  preferences: { text: string; preferAbove: { preferred: string; dispreferred: string }[] }[];
  clock: number;
  queries: EvalQuery[];
  liveIds: Set<string>;
  configs: { label: string; weights: WeightConfig }[];
  K: number;
}

const K = 10;

function argValue(name: string, fallback?: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`);
  if (index === -1) return fallback;
  return process.argv[index + 1] ?? fallback;
}

function ndcg(returned: string[], expected: Set<string>, k: number): number {
  const dcg = returned.slice(0, k).reduce((sum, id, i) => {
    if (!expected.has(id)) return sum;
    return sum + 1 / Math.log2(i + 2);
  }, 0);
  const ideal = Math.min(expected.size, k);
  let idcg = 0;
  for (let i = 0; i < ideal; i++) idcg += 1 / Math.log2(i + 2);
  return idcg === 0 ? 0 : dcg / idcg;
}

function mean(values: number[]): number {
  return values.length === 0 ? 0 : values.reduce((a, b) => a + b, 0) / values.length;
}

function percentile(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[index];
}

function evaluate(subset: QueryResult[]): Omit<Summary, "config" | "mean_ms" | "p95_ms" | "by_kind"> {
  let recall5 = 0;
  let recall10 = 0;
  let ndcg10 = 0;
  let mrr = 0;
  let stale = 0;
  let staleTotal = 0;

  for (const result of subset) {
    const expected = new Set(result.expected);
    const top5 = result.returned.slice(0, 5);
    const top10 = result.returned.slice(0, K);
    const hit5 = top5.filter((id) => expected.has(id)).length;
    const hit10 = top10.filter((id) => expected.has(id)).length;
    recall5 += expected.size === 0 ? 0 : hit5 / expected.size;
    recall10 += expected.size === 0 ? 0 : hit10 / expected.size;
    ndcg10 += ndcg(result.returned, expected, K);
    const rank = top10.findIndex((id) => expected.has(id));
    mrr += rank === -1 ? 0 : 1 / (rank + 1);
    stale += result.stale;
    staleTotal += top10.length;
  }

  const n = Math.max(1, subset.length);
  return {
    recall_at_5: (recall5 / n) * 100,
    recall_at_10: (recall10 / n) * 100,
    ndcg_at_10: (ndcg10 / n) * 100,
    mrr: mrr / n,
    stale_leakage_pct: staleTotal === 0 ? 0 : (stale / staleTotal) * 100,
  };
}

function evaluateCorpus(options: EvalOptions): { summaries: Summary[]; raw: Record<string, QueryResult[]> } {
  const summaries: Summary[] = [];
  const raw: Record<string, QueryResult[]> = {};

  for (const { label, weights } of options.configs) {
    const config: SynPPRConfig = {
      ...DEFAULT_CONFIG,
      now: options.clock,
      topK: options.K,
      trace: false,
      weights,
    };

    const results: QueryResult[] = [];
    const latencies: number[] = [];

    for (const query of options.queries) {
      const trace = retrieve(options.graph, query.text, { config });
      const returned = trace.ranked.map((entry) => entry.node.id);
      // A stale fact in the window is leakage even when the correct answer also made it in.
      const stale = returned.filter((id) => !options.liveIds.has(id)).length;
      latencies.push(trace.tookMs);
      results.push({ query: query.text, kind: query.kind, expected: query.relevant, returned, stale });
    }

    raw[label] = results;

    const overall = evaluate(results);
    const kinds = [...new Set(results.map((result) => result.kind))].sort();
    const byKind: Record<string, number> = {};
    for (const kind of kinds) {
      byKind[kind] = evaluate(results.filter((result) => result.kind === kind)).recall_at_10;
    }

    // Preference satisfaction: of the ordered pairs a scenario asserts, how many hold. This is the
    // metric that can see what recall cannot when every candidate is inside the window.
    let satisfied = 0;
    let asserted = 0;
    for (const query of options.preferences) {
      const result = results.find((entry) => entry.query === query.text);
      if (!result) continue;
      const positions = new Map(result.returned.map((id, i) => [id, i]));
      for (const pair of query.preferAbove) {
        asserted++;
        const high = positions.get(pair.preferred) ?? Number.MAX_SAFE_INTEGER;
        const low = positions.get(pair.dispreferred) ?? Number.MAX_SAFE_INTEGER;
        if (high < low) satisfied++;
      }
    }

    summaries.push({
      config: label,
      ...overall,
      mean_ms: mean(latencies),
      p95_ms: percentile(latencies, 95),
      by_kind: byKind,
      preferences: { satisfied, asserted, rate: asserted === 0 ? 0 : (satisfied / asserted) * 100 },
    });
  }

  return { summaries, raw };
}

function printReport(title: string, summaries: Summary[]) {
  console.log("");
  console.log(`=== ${title}`);
  const kinds = [...new Set(summaries.flatMap((summary) => Object.keys(summary.by_kind)))].sort();
  const header =
    "config".padEnd(26) +
    "R@5".padStart(8) + "R@10".padStart(8) + "ndcg".padStart(8) + "mrr".padStart(6) +
    "stale".padStart(7) +
    kinds.map((kind) => kind.slice(0, 9).padStart(10)).join("") +
    "p95".padStart(8);
  console.log(header);
  console.log("-".repeat(header.length));
  for (const summary of summaries) {
    console.log(
      summary.config.padEnd(26) +
        summary.recall_at_5.toFixed(2).padStart(8) +
        summary.recall_at_10.toFixed(2).padStart(8) +
        summary.ndcg_at_10.toFixed(2).padStart(8) +
        summary.mrr.toFixed(3).padStart(6) +
        summary.stale_leakage_pct.toFixed(2).padStart(7) +
        kinds.map((kind) => (summary.by_kind[kind] ?? 0).toFixed(1).padStart(10)).join("") +
        summary.p95_ms.toFixed(2).padStart(8),
    );
  }

  const control = summaries[0];
  console.log("");
  console.log("deltas vs the control (Recall@10):");
  for (const summary of summaries.slice(1)) {
    const delta = summary.recall_at_10 - control.recall_at_10;
    const sign = delta >= 0 ? "+" : "";
    console.log(`  ${summary.config.padEnd(26)} ${sign}${delta.toFixed(2)} points`);
  }
}

/** Build the branching corpus through the real storage layer, as the benchmark does. */
function buildBranchingGraph() {
  const corpus = generateGraphCorpus();
  const service = new MemoryService({ dbPath: ":memory:" });
  const ids = corpus.facts.map((_, i) => `g${String(i).padStart(3, "0")}`);

  service.bulkLoad(
    corpus.facts.map((fact, i) => ({
      id: ids[i],
      content: fact.content,
      source: fact.authority,
      is_guardrail: fact.is_guardrail,
      session_id: fact.session,
      topic: fact.topic,
      valid_from: new Date(fact.at * 1000).toISOString(),
      valid_to: fact.valid_for ? new Date((fact.at + fact.valid_for) * 1000).toISOString() : null,
    })),
  );

  service.bulkLink(
    corpus.links.map((link) => ({ from: ids[link.from], to: ids[link.to], kind: link.kind })),
  );

  const clock = (GRAPH_CORPUS_EPOCH + 4000) * 1000;
  service.refresh(clock);

  const nodes = (service.store.allNodes(true) as Record<string, unknown>[]).map(nodeFromRow);
  const graph = indexCorpus(nodes, service.store.allEdges() as never);
  service.close();

  const liveIds = new Set(
    nodes.filter((node) => node.invalidated_at === null && node.valid_to === null).map((node) => node.id),
  );

  return {
    graph,
    clock,
    liveIds,
    ids,
    factCount: corpus.facts.length,
    queries: corpus.queries.map((query) => ({
      text: query.text,
      kind: query.kind,
      preferAbove: query.preferAbove.map((pair) => ({
        preferred: ids[pair.preferred],
        dispreferred: ids[pair.dispreferred],
      })),
    })),
  };
}

async function main() {
  const noise = Number(argValue("noise", "5000"));
  const suffix = argValue("suffix", ".ablation");
  const neural = !process.argv.includes("--no-neural");

  console.log(`ablation: regression corpus with ${noise} distractors, neural=${neural}`);

  const corpus = generateCorpus({ noiseRecords: noise });
  const service = new MemoryService({ dbPath: ":memory:" });

  const indexById = new Map<number, string>();
  const rows = corpus.facts.map((fact, i) => {
    const id = `mem_${String(i).padStart(6, "0")}`;
    indexById.set(i, id);
    return {
      id,
      content: fact.content,
      source: (fact.is_guardrail ? "USER_STATED" : "AI_INFERRED") as "USER_STATED" | "AI_INFERRED",
      is_guardrail: fact.is_guardrail,
      session_id: fact.session,
      topic: fact.topic,
      valid_from: new Date(fact.at * 1000).toISOString(),
    };
  });
  service.bulkLoad(rows);

  // Same supersession wiring as the benchmark: each chain stage is closed when the next is asserted.
  const chainMembers = new Map<string, { index: number; stage: number; id: string }[]>();
  corpus.facts.forEach((fact, index) => {
    if (!fact.chain_id) return;
    const list = chainMembers.get(fact.chain_id) ?? [];
    list.push({ index, stage: fact.chain_stage, id: indexById.get(index)! });
    chainMembers.set(fact.chain_id, list);
  });

  const invalidations: { id: string; at: string }[] = [];
  const replacementLinks: { from: string; to: string; kind: "REPLACED_BY" }[] = [];
  for (const [, members] of chainMembers) {
    members.sort((a, b) => a.stage - b.stage);
    for (let i = 0; i + 1 < members.length; i++) {
      invalidations.push({
        id: members[i].id,
        at: new Date((corpus.facts[members[i].index].at + 1800) * 1000).toISOString(),
      });
      replacementLinks.push({ from: members[i].id, to: members[i + 1].id, kind: "REPLACED_BY" });
    }
  }
  service.bulkInvalidate(invalidations);

  const allLinks = [
    ...replacementLinks,
    ...corpus.links
      .map((link) => {
        const from = indexById.get(link.from);
        const to = indexById.get(link.to);
        if (!from || !to) return null;
        return { from, to, kind: link.kind as "REPLACED_BY" };
      })
      .filter((link): link is { from: string; to: string; kind: "REPLACED_BY" } => link !== null),
  ];
  service.bulkLink(allLinks);

  const clock = Math.max(...corpus.facts.map((fact) => fact.at)) * 1000;
  service.refresh(clock);

  let embeddings: Map<string, Float32Array> | undefined;
  let embeddingModel: string | null = null;
  if (neural) {
    try {
      const embedder = await loadNeuralEmbedder({ cacheDir: "./models", allowRemote: true });
      embeddingModel = embedder.model;

      const unique = new Map<string, string>();
      for (const fact of corpus.facts) unique.set(embeddingKey(embedder.model, fact.content), fact.content);
      const keys = [...unique.keys()];
      const vectors = new Map<string, Float32Array>();
      for (const [hash, blob] of service.store.loadEmbeddings(keys)) {
        if (blob.length === embedder.dimensions * 4) vectors.set(hash, unpackVector(blob));
      }
      const missing = keys.filter((key) => !vectors.has(key));
      if (missing.length > 0) {
        const produced = await embedder.embed(missing.map((key) => unique.get(key)!));
        const persist: { key: string; model: string; dimensions: number; vector: Buffer }[] = [];
        missing.forEach((key, i) => {
          vectors.set(key, produced[i]);
          persist.push({ key, model: embedder.model, dimensions: produced[i].length, vector: packVector(produced[i]) });
        });
        service.store.saveEmbeddings(persist);
      }

      embeddings = new Map<string, Float32Array>();
      for (const [index, fact] of corpus.facts.entries()) {
        const id = indexById.get(index);
        if (!id) continue;
        const vector = vectors.get(embeddingKey(embedder.model, fact.content));
        if (vector) embeddings.set(id, vector);
      }
      console.log(`  embeddings: ${embeddings.size} vectors from ${embeddingModel}`);
    } catch (error) {
      console.log(`  WARNING: embedder unavailable (${error instanceof Error ? error.message : String(error)})`);
      embeddings = undefined;
      embeddingModel = null;
    }
  }

  const nodes: MemoryNode[] = (service.store.allNodes(true) as Record<string, unknown>[]).map(nodeFromRow);
  const graph = indexCorpus(nodes, service.store.allEdges() as never, embeddings, embeddingModel ?? undefined);
  const liveIds = new Set(
    nodes.filter((node) => node.invalidated_at === null && node.valid_to === null).map((node) => node.id),
  );

  const configs: { label: string; weights: WeightConfig }[] = [
    { label: "v1 (phi only, control)", weights: basisOf(FULL_WEIGHTS) },
    ...ABLATABLE_FACTORS.filter((factor) => factor !== "typeWeight").map((factor) => ({
      label: `only +${factor}`,
      weights: onlyFactor(FULL_WEIGHTS, factor),
    })),
    { label: "full matrix", weights: FULL_WEIGHTS },
    ...ABLATABLE_FACTORS.filter((factor) => factor !== "typeWeight").map((factor) => ({
      label: `full -${factor}`,
      weights: withoutFactor(FULL_WEIGHTS, factor),
    })),
  ];

  const regression = evaluateCorpus({
    graph,
    preferences: [],
    clock,
    liveIds,
    configs,
    K,
    queries: corpus.queries
      .filter((query) => query.kind !== "noise")
      .map<EvalQuery>((query) => ({
        text: query.text,
        kind: query.subkind ? `${query.kind}_${String(query.subkind).replace("-", "_")}` : query.kind,
        relevant: query.relevant.map((i) => indexById.get(i)).filter((id): id is string => id !== undefined),
        stale: query.stale.map((i) => indexById.get(i)).filter((id): id is string => id !== undefined),
      })),
  });

  const branchingGraph = buildBranchingGraph();
  const corpusBranchQueries = generateGraphCorpus().queries;
  const branching = evaluateCorpus({
    graph: branchingGraph.graph,
    preferences: branchingGraph.queries,
    clock: branchingGraph.clock,
    queries: corpusBranchQueries.map((query) => ({
      text: query.text,
      kind: query.kind,
      relevant: query.relevant.map((i) => branchingGraph.ids[i]),
      stale: query.stale.map((i) => branchingGraph.ids[i]),
    })),
    liveIds: branchingGraph.liveIds,
    configs,
    K,
  });

  printReport("510-query regression corpus (out-degree <= 1: the matrix cannot be measured here)", regression.summaries);
  printReport("branching corpus (the matrix is measurable here)", branching.summaries);

  console.log("");
  console.log("what each factor contributes, and to what:");
  for (const factor of ["confidence", "typeWeight", "temporal", "relevance"] as const) {
    const withIt = branching.summaries.find((summary) => summary.config === `only +${factor}`);
    const without = branching.summaries.find((summary) => summary.config === `full -${factor}`);
    const full = branching.summaries.find((summary) => summary.config === "full matrix");
    const control = branching.summaries[0];
    if (!withIt || !without || !full) continue;
    const observed = (summary: typeof control) =>
      `${summary.preferences?.satisfied ?? 0}/${summary.preferences?.asserted ?? 0}`;
    const sameAcrossAll =
      new Set(branching.summaries.map((summary) => `${summary.recall_at_10}|${summary.ndcg_at_10}`)).size === 1;
    console.log(
      `  ${factor.padEnd(12)} control ${observed(control)}  only+ ${observed(withIt)}  full ${observed(full)}  full- ${observed(without)}` +
        (sameAcrossAll ? "   [no configuration changes recall or ndcg: the factor acts through node weights, below]" : ""),
    );
  }

  const report = {
    generated_at: new Date().toISOString(),
    corpora: {
      regression: {
        facts: corpus.facts.length,
        queries: regression.summaries.length > 0 ? Object.values(regression.raw)[0]?.length ?? 0 : 0,
        distractors: noise,
        embedding_model: embeddingModel ?? "sparse TF-IDF",
        note: "Functional graph: every node has at most one outgoing edge, so every weight factor cancels under row normalisation. Reported to prove the matrix does not REGRESS the frozen baseline, not to measure it.",
      },
      branching: {
        facts: branchingGraph.factCount,
        queries: branchingGraph.queries.length,
        note: "Purpose-built for this question: multi-outdegree hubs, competing edge kinds, mixed authority, dead branches and distractors.",
      },
    },
    cutoffs: { shallow: 5, primary: K },
    control: "v1 (phi only, control)",
    regression: regression.summaries,
    branching: branching.summaries,
    raw: { regression: regression.raw, branching: branching.raw },
    findings: { factors: ABLATION_FINDINGS, corpora: CORPUS_FINDINGS },
    notes: [
      "The control is the v1 transition matrix (phi and the stored edge weight), not uniform weights.",
      "Every configuration uses the same corpus, seeds, solver, clock and embeddings.",
      "Stale leakage is measured over the returned window, so a correct answer does not excuse a stale one.",
      "Losses are reported with the same prominence as wins; each scenario is a separate column.",
      "The regression corpus produced identical numbers for every configuration, which is the correct result for a graph with no branching to weight.",
    ],
  };

  // TWO FILES, because one of them is not a document.
  //
  // The summary carries the per-configuration numbers and the findings, and it is what a reader wants. The RAW
  // per-query dump is 100,799 lines -- every configuration times every query times every returned id -- and
  // committing it made the repository diff 111,000 lines for what is one page of results. It is written beside
  // the summary for reproducibility and ignored by git, which is the same arrangement BENCHMARK_RESULTS uses
  // for its own per-query detail.
  const summaryPath = resolve(`ABLATION_RESULTS${suffix}.json`);
  const rawPath = resolve(`ABLATION_RAW${suffix}.json`);

  const { raw, ...summary } = report;
  writeFileSync(summaryPath, `${JSON.stringify(summary, null, 2)}\n`, "utf8");
  writeFileSync(rawPath, `${JSON.stringify(raw, null, 2)}\n`, "utf8");

  console.log("");
  console.log(`wrote ${summaryPath}`);
  console.log(`wrote ${rawPath} (per-query detail, ignored by git)`);

  service.close();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
