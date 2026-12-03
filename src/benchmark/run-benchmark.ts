/**
 * The 4-way benchmark runner.
 *
 * Every number in BENCHMARK_RESULTS.md comes out of this file. Nothing is hand-written,
 * nothing is estimated, and the JSON it emits is the same data the prose table is built
 * from -- so the prose cannot drift from the measurement.
 *
 * Fairness rules, enforced here rather than promised in a README:
 *
 *   SAME CORPUS. One generated corpus, one store, fed to all four retrievers.
 *   SAME QUERIES. One query list.
 *   SAME k. Every metric is computed at the same cutoff.
 *   SAME CLOCK. The activity decay reads config.now, set once per query.
 *   SAME GRADER. recallAtK / ndcgAtK / staleLeakage are shared functions.
 *
 * If one of these were different between systems, the comparison would be meaningless --
 * and it would still produce a table that looked convincing.
 */

import { MemoryService } from "../storage/service.js";
import {
  buildRetrievers,
  type RetrieverInterface,
  type RankedHit,
} from "./retrievers.js";
import {
  generateCorpus,
  recallAtK,
  ndcgAtK,
  staleLeakage,
  staleShareOfWindow,
  type BenchmarkQuery,
  type GeneratedCorpus,
} from "./corpus.js";
import { DEFAULT_CONFIG, type SynPPRConfig } from "../engine/types.js";

export const K = 10;

export interface PerQueryResult {
  query: string;
  kind: BenchmarkQuery["kind"];
  note: string;
  per_system: Record<
    string,
    { hits: string[]; recall: number; ndcg: number; stale_leak: number; stale_share: number; ms: number }
  >;
}

export interface SystemSummary {
  name: string;
  description: string;
  queries: number;
  recall_at_10: number;
  ndcg_at_10: number;
  stale_leakage_pct: number;
  stale_share_of_window_pct: number;
  mean_ms: number;
  p95_ms: number;
  /** Per query-kind breakdown, because an average hides where a system actually fails. */
  by_kind: Record<
    string,
    { recall_at_10: number; ndcg_at_10: number; stale_leakage_pct: number; count: number }
  >;
}

export interface BenchmarkReport {
  generated_at: string;
  seed: number;
  config: SynPPRConfig;
  corpus: {
    facts: number;
    chains: number;
    chain_length: number;
    guardrails: number;
    noise_records: number;
    edges: number;
    queries: number;
    by_kind: Record<string, number>;
  };
  systems: SystemSummary[];
  /** Verdict computed from the numbers, not asserted alongside them. */
  verdict: {
    metric: string;
    winner: string;
    margin_vs_next: number;
    beats_all_baselines: boolean;
  }[];
  per_query: PerQueryResult[];
}

function mean(values: number[]): number {
  if (values.length === 0) return 0;
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

function percentile(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return sorted[index];
}

function round(value: number, digits = 4): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

export interface RunOptions {
  noiseRecords?: number;
  /** Writes each fact to the store, so the vectors are built from real rows. */
  dbPath?: string;
  verbose?: boolean;
}

export async function runBenchmark(options: RunOptions = {}): Promise<BenchmarkReport> {
  const noiseRecords = options.noiseRecords ?? 5000;

  const corpus = generateCorpus({ noiseRecords });
  const service = new MemoryService({
    dbPath: options.dbPath ?? ":memory:",
  });

  // Load the corpus through the real storage layer, but in bulk: `upsert()` reindexes on
  // every call and would be quadratic over thousands of rows. bulkLoad writes one commit
  // and indexes once, which is what a seeder should do.
  const indexById = new Map<number, string>();
  const idToIndex = new Map<string, number>();

  const rows = corpus.facts.map((fact, i) => {
    const id = `mem_${String(i).padStart(6, "0")}`;
    indexById.set(i, id);
    idToIndex.set(id, i);
    return {
      id,
      content: fact.content,
      source: (fact.is_guardrail ? "USER_STATED" : "AI_INFERRED") as
        | "USER_STATED"
        | "AI_INFERRED",
      is_guardrail: fact.is_guardrail,
      session_id: fact.session,
      topic: fact.topic,
      valid_from: new Date(fact.at * 1000).toISOString(),
    };
  });

  service.bulkLoad(rows);

  // Invalidate superseded chain stages and wire the causal edges.
  const chainMembers = new Map<string, { index: number; stage: number; id: string }[]>();
  corpus.facts.forEach((fact, index) => {
    if (!fact.chain_id) return;
    const list = chainMembers.get(fact.chain_id) ?? [];
    list.push({ index, stage: fact.chain_stage, id: indexById.get(index)! });
    chainMembers.set(fact.chain_id, list);
  });

  const invalidations: { id: string; at: string }[] = [];
  const linksToCreate: { from: string; to: string; kind: "REPLACED_BY" }[] = [];

  for (const [, members] of chainMembers) {
    members.sort((a, b) => a.stage - b.stage);
    for (let i = 0; i + 1 < members.length; i++) {
      const current = members[i];
      const next = members[i + 1];
      // The older stage stops being true when the newer one is asserted.
      invalidations.push({
        id: current.id,
        at: new Date((corpus.facts[current.index].at + 1800) * 1000).toISOString(),
      });
      linksToCreate.push({ from: current.id, to: next.id, kind: "REPLACED_BY" });
    }
  }

  service.bulkInvalidate(invalidations);

  const allLinks = [
    ...linksToCreate,
    ...corpus.links
      .map((link) => {
        const from = indexById.get(link.from);
        const to = indexById.get(link.to);
        if (!from || !to) return null;
        return { from, to, kind: link.kind };
      })
      .filter((link): link is { from: string; to: string; kind: "REPLACED_BY" } => link !== null),
  ];

  service.bulkLink(allLinks);

  // The benchmark's "now" is the end of the generated timeline, not wall clock, so the
  // decay is a function of the corpus rather than of when the suite happens to run.
  const endOfTimeline = Math.max(...corpus.facts.map((fact) => fact.at));
  const clock = endOfTimeline * 1000;

  service.refresh(clock);

  const config: SynPPRConfig = { ...DEFAULT_CONFIG, now: clock, topK: K };
  const { retrievers } = buildRetrievers(service.store, config);

  // Remap the corpus' indices to real node ids for grading.
  const gradedQueries = corpus.queries.map((query) => ({
    ...query,
    relevant: query.relevant
      .map((i) => indexById.get(i))
      .filter((id): id is string => id !== undefined),
    stale: query.stale
      .map((i) => indexById.get(i))
      .filter((id): id is string => id !== undefined),
  }));

  const perQuery: PerQueryResult[] = [];
  const timings = new Map<string, number[]>();

  for (const retriever of retrievers) timings.set(retriever.name, []);

  for (const query of gradedQueries) {
    const perSystem: PerQueryResult["per_system"] = {};

    for (const retriever of retrievers) {
      const started = performance.now();
      const hits: RankedHit[] = retriever.search(query.text, K);
      const ms = performance.now() - started;

      const ids = hits.map((hit) => hit.id);

      timings.get(retriever.name)!.push(ms);

      perSystem[retriever.name] = {
        hits: ids,
        recall: round(recallAtK(ids, query.relevant, K)),
        ndcg: round(ndcgAtK(ids, query.relevant, K)),
        stale_leak: round(staleLeakage(ids, query.stale, K)),
        stale_share: round(staleShareOfWindow(ids, query.stale, K)),
        ms: round(ms, 2),
      };
    }

    perQuery.push({
      query: query.text,
      kind: query.kind,
      note: query.note,
      per_system: perSystem,
    });
  }

  // Aggregate per system.
  const systems: SystemSummary[] = retrievers.map((retriever) => {
    const rows = perQuery.map((result) => result.per_system[retriever.name]);
    const times = timings.get(retriever.name)!;

    const byKind: SystemSummary["by_kind"] = {};
    for (const kind of ["update", "multihop", "guardrail", "migration"] as const) {
      const subset = perQuery.filter((result) => result.kind === kind);
      const kindRows = subset.map((result) => result.per_system[retriever.name]);
      if (kindRows.length === 0) continue;
      byKind[kind] = {
        recall_at_10: round(mean(kindRows.map((row) => row.recall))),
        ndcg_at_10: round(mean(kindRows.map((row) => row.ndcg))),
        stale_leakage_pct: round(mean(kindRows.map((row) => row.stale_leak)) * 100, 2),
        count: kindRows.length,
      };
    }

    return {
      name: retriever.name,
      description: retriever.description,
      queries: rows.length,
      recall_at_10: round(mean(rows.map((row) => row.recall)) * 100, 2),
      ndcg_at_10: round(mean(rows.map((row) => row.ndcg)) * 100, 2),
      stale_leakage_pct: round(mean(rows.map((row) => row.stale_leak)) * 100, 2),
      stale_share_of_window_pct: round(
        mean(rows.map((row) => row.stale_share)) * 100,
        2
      ),
      mean_ms: round(mean(times), 2),
      p95_ms: round(percentile(times, 95), 2),
      by_kind: byKind,
    };
  });

  // Verdict: computed from the numbers. If TC-SynPPR loses, this reports a loss.
  const ours = systems.find((system) => system.name === "TC-SynPPR")!;
  const baselines = systems.filter((system) => system.name !== "TC-SynPPR");

  const verdict: BenchmarkReport["verdict"] = [];

  const compareHigh = (metric: keyof SystemSummary, label: string) => {
    const mine = ours[metric] as number;
    const others = baselines.map((system) => system[metric] as number);
    const bestOther = Math.max(...others);
    verdict.push({
      metric: label,
      winner: mine >= bestOther ? "TC-SynPPR" : baselines[others.indexOf(bestOther)].name,
      margin_vs_next: round(mine - bestOther, 2),
      beats_all_baselines: mine >= bestOther,
    });
  };

  const compareLow = (metric: keyof SystemSummary, label: string) => {
    const mine = ours[metric] as number;
    const others = baselines.map((system) => system[metric] as number);
    const bestOther = Math.min(...others);
    verdict.push({
      metric: label,
      winner: mine <= bestOther ? "TC-SynPPR" : baselines[others.indexOf(bestOther)].name,
      margin_vs_next: round(bestOther - mine, 2),
      beats_all_baselines: mine <= bestOther,
    });
  };

  compareHigh("recall_at_10", "Multi-hop + update Recall@10 (%)");
  compareLow("stale_leakage_pct", "Stale-fact leakage (%)");
  compareLow("mean_ms", "Mean latency (ms)");

  const guardrailOf = (name: string) =>
    systems.find((system) => system.name === name)?.by_kind.guardrail?.recall_at_10 ?? 0;

  verdict.push({
    metric: "Guardrail Recall@10 (%)",
    winner:
      guardrailOf("TC-SynPPR") >= Math.max(...baselines.map((b) => guardrailOf(b.name)))
        ? "TC-SynPPR"
        : [...baselines].sort((a, b) => guardrailOf(b.name) - guardrailOf(a.name))[0].name,
    margin_vs_next: round(
      guardrailOf("TC-SynPPR") -
        Math.max(...baselines.map((b) => guardrailOf(b.name))),
      2
    ),
    beats_all_baselines:
      guardrailOf("TC-SynPPR") >= Math.max(...baselines.map((b) => guardrailOf(b.name))),
  });

  const kindCounts: Record<string, number> = {};
  for (const query of gradedQueries) {
    kindCounts[query.kind] = (kindCounts[query.kind] ?? 0) + 1;
  }

  service.close();

  return {
    generated_at: new Date().toISOString(),
    seed: 0x5eed1234,
    config,
    corpus: {
      facts: corpus.facts.length,
      chains: chainMembers.size,
      chain_length: 4,
      guardrails: corpus.facts.filter((fact) => fact.is_guardrail).length,
      noise_records: noiseRecords,
      edges: corpus.links.length,
      queries: gradedQueries.length,
      by_kind: kindCounts,
    },
    systems,
    verdict,
    per_query: perQuery,
  };
}
