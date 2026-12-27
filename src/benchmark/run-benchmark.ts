/**
 * The benchmark runner.
 *
 * Every number in BENCHMARK_RESULTS.md comes out of this file. Nothing is hand-written,
 * nothing is estimated, and the JSON it emits is the same data the prose table is built
 * from -- so the prose cannot drift from the measurement.
 *
 * Fairness rules, enforced here rather than promised in a README:
 *
 *   SAME CORPUS. One generated corpus, one store, fed to every retriever.
 *   SAME QUERIES. One query list, including the per-kind subsets.
 *   SAME k. Every metric is computed at the same cutoffs, and Recall@5 and Recall@10 are
 *     both reported so a system that finds the answer at rank 8 is not credited with the
 *     same result as one that finds it at rank 1.
 *   SAME CLOCK. The activity decay reads config.now, set once per run from the corpus.
 *   SAME GRADER. recallAtK / ndcgAtK / staleLeakage are shared functions.
 *
 * TWO TIERS, reported apart. Tier A ("fair") is every system that knows about
 * `invalidated_at`. Tier B ("unfiltered") is how a store with no bi-temporal state behaves.
 * Tier B is NOT a fair fight and the report says so: it exists to quantify stale-fact
 * leakage, which is 0% for everyone in Tier A by construction.
 *
 * If any of these were different between systems, the comparison would be meaningless --
 * and it would still produce a table that looked convincing. Shared inputs do not make this
 * a single-variable ablation: systems differ in representation and ranking policy.
 */

import { MemoryService } from "../storage/service.js";
import {
  buildRetrievers,
  VectorRetriever,
  VectorUnfiltered,
  TCSynPPRRetriever,
  type RetrieverInterface,
  type RankedHit,
  type RetrieverTier,
} from "./retrievers.js";
import {
  generateCorpus,
  recallAtK,
  ndcgAtK,
  staleLeakage,
  staleShareOfWindow,
  queryCounts,
  type BenchmarkQuery,
} from "./corpus.js";
import { DEFAULT_CONFIG, type SynPPRConfig } from "../engine/types.js";
import type { PathExecution } from "../engine/retrieval-mixed.js";
import {
  embeddingKey,
  loadNeuralEmbedder,
  packVector,
  unpackVector,
  type Embedder,
  type ModelEmbedderOptions,
} from "../engine/embedder.js";

/** Primary cutoff. */
export const K = 10;
/** Secondary cutoff, reported alongside so shallow precision is visible. */
export const K_SHALLOW = 5;

export interface PerQueryMetrics {
  hits: string[];
  recall: number;
  ndcg: number;
  stale_leak: number;
  stale_share: number;
  /** Any invalidated corpus row in this result, irrespective of query-specific qrels. */
  any_invalidated_hit?: boolean;
  ms: number;
  paths?: PathExecution[];
}

export interface PerQueryResult {
  query: string;
  kind: BenchmarkQuery["kind"];
  subkind?: BenchmarkQuery["subkind"];
  note: string;
  relevant: string[];
  stale: string[];
  per_system: Record<string, PerQueryMetrics>;
}

export interface KindSummary {
  recall_at_5: number;
  recall_at_10: number;
  ndcg_at_10: number;
  mrr: number;
  stale_leakage_pct: number;
  count: number;
}

export interface SystemSummary {
  name: string;
  description: string;
  /** Explicit representation, absent in archived reports predating this field. */
  representation?: string;
  /** "fair" and "ours" are directly comparable. "unfiltered" is a separate measurement. */
  tier: RetrieverTier;
  queries: number;
  recall_at_5: number;
  recall_at_10: number;
  ndcg_at_10: number;
  /** Mean reciprocal rank of the first relevant hit: 1.0 means always at position 1. */
  mrr: number;
  stale_leakage_pct: number;
  stale_share_of_window_pct: number;
  /** Percentage of all queries returning at least one invalidated corpus row. */
  any_invalidated_hit_pct?: number;
  /**
   * How often a guardrail rule took the TOP rank on a query that was not about guardrails.
   *
   * This is the number that stops "raise guardrail recall" from being a free win. A system
   * that answers "what is the billing timeout" with "never run an unfiltered DELETE" has
   * better rule recall and is useless. Measured, not asserted.
   */
  guardrail_hijack_rate_pct: number;
  mean_ms: number;
  p95_ms: number;
  /** Median latency. Reported alongside p95 and p99 because the tail is what users feel. */
  p50_ms: number;
  p99_ms: number;
  /** Per query-kind breakdown, because an average hides where a system actually fails. */
  by_kind: Record<string, KindSummary>;
}

export interface VerdictEntry {
  tier: "fair" | "unfiltered" | "all";
  metric: string;
  winner: string;
  margin_vs_next: number;
  /**
   * Three states, not a boolean.
   *
   * An earlier version used `beats_all_baselines: mine >= bestOther`, which reports a TIE as
   * a win. That happened for real: `migration_old_vocab` came out 100.00% for both
   * TC-SynPPR and Static-Graph-PPR-Filtered, and the table printed "WIN". A zero margin is
   * not a win and calling it one is the exact failure mode this benchmark exists to avoid.
   */
  outcome: "win" | "tie" | "loss";
  /** True only for a strict win. Kept so existing consumers do not read a tie as success. */
  beats_all_baselines: boolean;
}

export interface BenchmarkReport {
  generated_at: string;
  seed: number;
  config: SynPPRConfig;
  cutoffs: { shallow: number; primary: number };
  corpus: {
    facts: number;
    chains: number;
    /** Legacy nominal overwrite-chain length (not the length of every chain). */
    chain_length: number;
    chain_stage_counts?: Record<string, number>;
    guardrails: number;
    noise_records: number;
    /** Persisted store edge count in new reports; historical reports counted insert attempts. */
    edges: number;
    edge_insert_attempts?: number;
    edge_unique_keys?: number;
    edge_duplicate_attempts?: number;
    edge_inserted?: number;
    queries: number;
    by_kind: Record<string, number>;
  };
  /** Which embedder produced the vectors every system used. Null means sparse TF-IDF. */
  embedding_model: string | null;
  embedding_stats: { computed: number; cached: number; ms: number };
  /** How many vectors were available; 0 when the neural path was not used. */
  embedded_vectors: number;
  systems: SystemSummary[];
  /** Verdicts computed from the numbers, not asserted alongside them. */
  verdict: VerdictEntry[];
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

/**
 * Mean reciprocal rank of the first relevant hit.
 *
 * Recall alone cannot distinguish "answer at position 1" from "answer at position 10".
 * MRR makes that visible, which is where the multi-hop NDCG weakness showed up before.
 */
export function mrrAtK(hits: string[], relevant: string[], k: number): number {
  if (relevant.length === 0) return 0;
  const relevantSet = new Set(relevant);
  for (let i = 0; i < Math.min(k, hits.length); i++) {
    if (relevantSet.has(hits[i])) return 1 / (i + 1);
  }
  return 0;
}

export interface RunOptions {
  noiseRecords?: number;
  /** Writes each fact to the store, so the vectors are built from real rows. */
  dbPath?: string;
  verbose?: boolean;
  /**
   * Use the real ONNX model for embeddings.
   *
   * Defaults to true. `--no-neural` exists so the benchmark can still run on a machine with
   * no model cache or no ONNX runtime, and when it is off the report says so in
   * `embedding_model` rather than quietly presenting TF-IDF numbers as neural ones.
   */
  neural?: boolean;
  /** Where the ONNX weights live. */
  modelDir?: string;
  model?: ModelEmbedderOptions["model"];
  dtype?: ModelEmbedderOptions["dtype"];
  device?: ModelEmbedderOptions["device"];
  /** Require the bundled neural model and disable remote fetch and sparse fallback. */
  localNeural?: boolean;
  seedMode?: SynPPRConfig["seedMode"];
  compareRouted?: boolean;
}

export async function runBenchmark(options: RunOptions = {}): Promise<BenchmarkReport> {
  const noiseRecords = options.noiseRecords ?? 5000;

  const corpus = generateCorpus({ noiseRecords });
  const service = new MemoryService({
    dbPath: options.dbPath ?? ":memory:",
    config: { trace: false, seedMode: options.seedMode },
  });

  try {
    return await runWithService(service, corpus, noiseRecords, options);
  } finally {
    service.close();
  }
}

/** Bulk-link exactly as before, then report both attempted and persisted graph sizes. */
export function linkCorpusEdges(service: MemoryService, links: Parameters<MemoryService["bulkLink"]>[0]) {
  const unique = new Set(links.map(({ from, to, kind }) => JSON.stringify([from, to, kind]))).size;
  const inserted = service.bulkLink(links);
  return {
    edges: service.store.stats().edges,
    edge_insert_attempts: links.length,
    edge_unique_keys: unique,
    edge_duplicate_attempts: links.length - unique,
    edge_inserted: inserted,
  };
}

async function runWithService(
  service: MemoryService,
  corpus: ReturnType<typeof generateCorpus>,
  noiseRecords: number,
  options: RunOptions,
): Promise<BenchmarkReport> {
  // Load the corpus through the real storage layer, but in bulk: `upsert()` reindexes on
  // every call and would be quadratic over thousands of rows. bulkLoad writes one commit
  // and indexes once, which is what a seeder should do.
  const indexById = new Map<number, string>();

  const rows = corpus.facts.map((fact, i) => {
    const id = `mem_${String(i).padStart(6, "0")}`;
    indexById.set(i, id);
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
  const invalidatedIds = new Set(invalidations.map(({ id }) => id));
  const chainStageCounts: Record<string, number> = {};
  for (const members of chainMembers.values()) {
    const stages = String(members.length);
    chainStageCounts[stages] = (chainStageCounts[stages] ?? 0) + 1;
  }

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

  const edgeMetadata = linkCorpusEdges(service, allLinks);

  // The benchmark's "now" is the end of the generated timeline, not wall clock, so the
  // decay is a function of the corpus rather than of when the suite happens to run.
  const endOfTimeline = Math.max(...corpus.facts.map((fact) => fact.at));
  const clock = endOfTimeline * 1000;

  service.refresh(clock);

  // trace: false -- the benchmark never reads the residual curve, and recording 20 frames
  // per solve across 3,060 solves is measurable allocation for nothing.
  const config: SynPPRConfig = {
    ...DEFAULT_CONFIG,
    now: clock,
    topK: K,
    trace: false,
    seedMode: options.seedMode,
  };
  // ---------------------------------------------------------------- embeddings
  //
  // Computed ONCE for the whole corpus and shared by every system that wants them: the dense
  // vector baseline and TC-SynPPR's seed vector. Vectors are cached in SQLite keyed on a
  // content hash, so a re-run reuses them and the second run is fast.
  //
  // The failure mode this guards against: if the model cannot load and we silently fall back
  // to TF-IDF, the report would claim "neural embeddings" while measuring a sparse bag of
  // words. `embedding_model` is therefore a required field of the report and the CLI prints
  // it, so the distinction is visible in the artifact rather than only in the source.
  let embeddings: Map<string, Float32Array> | undefined;
  let embedder: Embedder | undefined;
  let embeddingModel: string | null = null;
  let embeddingStats: { computed: number; cached: number; ms: number } = {
    computed: 0,
    cached: 0,
    ms: 0,
  };

  if (options.localNeural || options.neural !== false) {
    const started = performance.now();

    try {
      embedder = await loadNeuralEmbedder({
        model: options.model,
        dtype: options.dtype,
        device: options.device,
        cacheDir: options.modelDir ?? "./models",
        allowRemote: !options.localNeural,
        localModelDir: options.localNeural ? options.modelDir ?? "./models" : undefined,
        onProgress: (message: string) => {
          if (options.verbose) console.log(`  ${message}`);
        },
      });

      embeddingModel = embedder.model;
      const modelKey = `${embedder.model}:${embedder.dimensions}`;

      // Deduplicate by content: the corpus has repeated phrasings, and embedding the same
      // sentence twice would be wasted work and would produce two cache rows for one vector.
      const unique = new Map<string, string[]>();
      for (const fact of corpus.facts) {
        const hash = embeddingKey(modelKey, fact.content);
        const ids = unique.get(hash) ?? [];
        ids.push(fact.content);
        unique.set(hash, ids);
      }

      const keys = [...unique.keys()];
      const cachedRows = service.store.loadEmbeddings(keys);

      const missingHashes = keys.filter((key) => !cachedRows.has(key));

      embeddings = new Map<string, Float32Array>();

      // Reuse what SQLite already had.
      for (const [hash, blob] of cachedRows) {
        const text = unique.get(hash)![0];
        embeddings.set(hash, unpackVector(blob));
        void text;
      }
      embeddingStats.cached = cachedRows.size;

      if (missingHashes.length > 0) {
        if (options.verbose) {
          console.log(`  embedding ${missingHashes.length} new texts...`);
        }

        const textsToEmbed = missingHashes.map((hash) => unique.get(hash)![0]);
        const vectors = await embedder.embed(textsToEmbed);

        const toPersist: {
          key: string;
          model: string;
          dimensions: number;
          vector: Buffer;
        }[] = [];

        for (let i = 0; i < missingHashes.length; i++) {
          const hash = missingHashes[i];
          const vector = vectors[i];
          embeddings.set(hash, vector);
          toPersist.push({
            key: hash,
            model: embedder.model,
            dimensions: vector.length,
            vector: packVector(vector),
          });
        }

        service.store.saveEmbeddings(toPersist);
        embeddingStats.computed = missingHashes.length;
      }

      // Re-key from content hash to node id: the retrievers index by node id.
      const byNodeId = new Map<string, Float32Array>();
      for (const [index, fact] of corpus.facts.entries()) {
        const id = indexById.get(index);
        if (!id) continue;
        const hash = embeddingKey(modelKey, fact.content);
        const vector = embeddings.get(hash);
        if (vector) byNodeId.set(id, vector);
      }
      embeddings = byNodeId;

      embeddingStats.ms = Math.round(performance.now() - started);

      if (options.verbose) {
        console.log(
          `  embeddings: ${embeddingStats.computed} computed, ${embeddingStats.cached} cached in ${embeddingStats.ms}ms`
        );
      }
    } catch (error) {
      if (options.localNeural) throw error;
      // Say so, loudly, and continue with the sparse path. A benchmark that refuses to run
      // without a model is less useful than one that runs and labels itself.
      console.warn(
        `  WARNING: neural embedder unavailable (${error instanceof Error ? error.message : String(error)})`
      );
      console.warn("  falling back to sparse TF-IDF; the report will say so.");
      embeddings = undefined;
      embedder = undefined;
      embeddingModel = null;
    }
  }

  const { retrievers } = buildRetrievers(
    service.store,
    config,
    embeddings,
    embeddingModel ?? undefined
  );

  // Hand the query encoder to the systems that need it.
  if (embedder) {
    for (const retriever of retrievers) {
      if (
        retriever instanceof VectorRetriever ||
        retriever instanceof VectorUnfiltered ||
        retriever instanceof TCSynPPRRetriever
      ) {
        retriever.setEmbedder(embedder);
      }
    }
  }

  if (options.compareRouted && embedder) await service.useEmbedder(embedder);

  type Trial = { hits: RankedHit[]; paths?: PathExecution[] };
  const competitors = retrievers.map((retriever): Pick<RetrieverInterface, "name" | "description" | "tier" | "representation"> & {
    run: (text: string) => Promise<Trial>;
  } => {
    const searchable = retriever as RetrieverInterface & {
      searchAsync?: (q: string, k: number) => Promise<RankedHit[]>;
    };
    return {
      name: retriever.name,
      description: retriever.description,
      tier: retriever.tier,
      representation: retriever.representation,
      async run(text) {
        if (options.compareRouted && retriever instanceof TCSynPPRRetriever) {
          const trace = await service.queryAsync(text, { now: clock, topK: K, seedMode: "blended" });
          return { hits: trace.ranked.map(({ node, score }) => ({ id: node.id, score })) };
        }
        const hits = searchable.searchAsync ? await searchable.searchAsync(text, K) : searchable.search(text, K);
        return { hits };
      },
    };
  });
  const blendedPosition = competitors.findIndex(({ name }) => name === "TC-SynPPR");
  if (options.compareRouted) {
    competitors.splice(blendedPosition + 1, 0, {
      name: "CortexRouter-RRF",
      description: "Production adaptive plan with distinct per-path candidates and weighted reciprocal rank fusion.",
      tier: "ours",
      representation: embedder ? `Adaptive routing (sparse + ${embeddingModel})` : "Adaptive sparse routing",
      async run(text) {
        const result = await service.executeRoute(text, { now: clock, topK: K });
        return {
          hits: result.ranked.map(({ node, score }) => ({ id: node.id, score })),
          paths: result.execution,
        };
      },
    });
  }
  const reversed = [...competitors];
  if (options.compareRouted) {
    [reversed[blendedPosition], reversed[blendedPosition + 1]] =
      [reversed[blendedPosition + 1], reversed[blendedPosition]];
  }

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

  // Node ids that are guardrails, so the hijack metric does not need to re-query the store
  // for every row.
  const guardrailIds = new Set(
    ((service.store.allNodes(true) as Record<string, unknown>[]) ?? [])
      .filter((row) => Number(row.is_guardrail) === 1)
      .map((row) => String(row.id))
  );

  const perQuery: PerQueryResult[] = [];
  const timings = new Map<string, number[]>();

  for (const retriever of competitors) timings.set(retriever.name, []);

  for (const [index, query] of gradedQueries.entries()) {
    const perSystem: PerQueryResult["per_system"] = {};

    for (const retriever of index % 2 === 0 ? competitors : reversed) {
      const started = performance.now();
      const { hits, paths } = await retriever.run(query.text);
      const ms = performance.now() - started;

      const ids = hits.map((hit) => hit.id);
      if (new Set(ids).size !== ids.length) {
        throw new Error(`${retriever.name} returned duplicate ranked IDs for "${query.text}"`);
      }

      timings.get(retriever.name)!.push(ms);

      perSystem[retriever.name] = {
        hits: ids,
        recall: round(recallAtK(ids, query.relevant, K)),
        ndcg: round(ndcgAtK(ids, query.relevant, K)),
        stale_leak: round(staleLeakage(ids, query.stale, K)),
        stale_share: round(staleShareOfWindow(ids, query.stale, K)),
        any_invalidated_hit: ids.slice(0, K).some((id) => invalidatedIds.has(id)),
        ms: round(ms, 2),
        paths,
      };
    }

    perQuery.push({
      query: query.text,
      kind: query.kind,
      subkind: query.subkind,
      note: query.note,
      relevant: query.relevant,
      stale: query.stale,
      per_system: perSystem,
    });
  }

  // Aggregate per system.
  const systems: SystemSummary[] = competitors.map((retriever) => {
    const rows = perQuery.map((result) => result.per_system[retriever.name]);
    const times = timings.get(retriever.name)!;

    const byKind: Record<string, KindSummary> = {};

    // "migration" is split by vocabulary: old-vocab is the real test, new-vocab is the
    // lexical control. Reporting a combined migration number would let success on the
    // control case hide failure on the real one.
    const kinds: { key: string; match: (result: PerQueryResult) => boolean }[] = [
      { key: "update", match: (r) => r.kind === "update" },
      { key: "multihop", match: (r) => r.kind === "multihop" },
      { key: "migration", match: (r) => r.kind === "migration" },
      { key: "migration_old_vocab", match: (r) => r.kind === "migration" && r.subkind === "old-vocab" },
      { key: "migration_new_vocab", match: (r) => r.kind === "migration" && r.subkind === "new-vocab" },
      {
        // Multi-stage chains with a competing branch are a distinct stressor:
        // names may share individual lexical terms. Report separately rather than
        // interpreting them as a zero-overlap or single-mechanism ablation.
        key: "deep_migration",
        match: (r) => r.kind === "deep-migration",
      },
      { key: "guardrail", match: (r) => r.kind === "guardrail" },
    ];

    for (const { key, match } of kinds) {
      const subset = perQuery.filter(match);
      if (subset.length === 0) continue;

      const kindRows = subset.map((result) => result.per_system[retriever.name]);

      byKind[key] = {
        recall_at_5: round(mean(subset.map((r) => recallAtK(r.per_system[retriever.name].hits, r.relevant, K_SHALLOW))), 4),
        recall_at_10: round(mean(kindRows.map((row) => row.recall)), 4),
        ndcg_at_10: round(mean(kindRows.map((row) => row.ndcg)), 4),
        mrr: round(mean(subset.map((r) => mrrAtK(r.per_system[retriever.name].hits, r.relevant, K))), 4),
        stale_leakage_pct: round(mean(kindRows.map((row) => row.stale_leak)) * 100, 2),
        count: kindRows.length,
      };
    }

    return {
      name: retriever.name,
      description: retriever.description,
      representation: retriever.representation,
      tier: retriever.tier,
      queries: rows.length,
      recall_at_5: round(
        mean(
          perQuery.map((r) =>
            recallAtK(r.per_system[retriever.name].hits, r.relevant, K_SHALLOW)
          )
        ) * 100,
        2
      ),
      recall_at_10: round(mean(rows.map((row) => row.recall)) * 100, 2),
      ndcg_at_10: round(mean(rows.map((row) => row.ndcg)) * 100, 2),
      mrr: round(
        mean(
          perQuery.map((r) => mrrAtK(r.per_system[retriever.name].hits, r.relevant, K))
        ),
        4
      ),
      stale_leakage_pct: round(mean(rows.map((row) => row.stale_leak)) * 100, 2),
      stale_share_of_window_pct: round(
        mean(rows.map((row) => row.stale_share)) * 100,
        2
      ),
      any_invalidated_hit_pct: round(mean(rows.map((row) => Number(row.any_invalidated_hit))) * 100, 2),
      // A rule at rank 1 for a non-guardrail query. Counted from the recorded hits, so it
      // is the same evidence the recall numbers come from.
      guardrail_hijack_rate_pct: round(
        (() => {
          const nonRule = perQuery.filter((row) => row.kind !== "guardrail");
          if (nonRule.length === 0) return 0;
          const hijacked = nonRule.filter((row) => {
            const top = row.per_system[retriever.name]?.hits[0];
            return top !== undefined && guardrailIds.has(top);
          }).length;
          return (hijacked / nonRule.length) * 100;
        })(),
        2
      ),
      mean_ms: round(mean(times), 2),
      p50_ms: round(percentile(times, 50), 2),
      p95_ms: round(percentile(times, 95), 2),
      p99_ms: round(percentile(times, 99), 2),
      by_kind: byKind,
    };
  });

  // ------------------------------------------------------------------ verdict
  //
  // Computed from the table, in two tiers.
  //
  // Tier A verdicts compare TC-SynPPR against the systems that share its invalidation
  // knowledge. These compare complete systems, not a causal estimate of one mechanism.
  //
  // Tier B is reported as a MEASUREMENT, not a competition: the question is "how much
  // staleness does an unfiltered store leak", not "did we beat it". A verdict line that
  // claimed a fair win over an unfiltered baseline would be dishonest.

  const ours = systems.find((system) => system.name === "TC-SynPPR")!;
  const fairBaselines = systems.filter((system) => system.tier === "fair");
  const unfiltered = systems.filter((system) => system.tier === "unfiltered");

  const verdict: VerdictEntry[] = [];

  /**
   * Ties are ties.
   *
   * The tolerance exists because these are means over floats: a difference of 1e-9 is not a
   * win. It is deliberately tight enough that a real 0.01 difference still counts.
   */
  const EPSILON = 1e-6;

  const decide = (mine: number, best: number, higherIsBetter: boolean, name: string) => {
    const delta = higherIsBetter ? mine - best : best - mine;
    const outcome: VerdictEntry["outcome"] =
      Math.abs(delta) <= EPSILON ? "tie" : delta > 0 ? "win" : "loss";

    return {
      winner: outcome === "tie" ? "tie" : outcome === "win" ? "TC-SynPPR" : name,
      margin_vs_next: round(delta, 2),
      outcome,
      beats_all_baselines: outcome === "win",
    };
  };

  const compareHigh = (
    metric: keyof SystemSummary,
    label: string,
    tier: VerdictEntry["tier"],
    pool: SystemSummary[]
  ) => {
    const mine = ours[metric] as number;
    const others = pool.map((system) => system[metric] as number);
    if (others.length === 0) return;
    const bestOther = Math.max(...others);
    const bestName = pool[others.indexOf(bestOther)].name;
    verdict.push({ tier, metric: label, ...decide(mine, bestOther, true, bestName) });
  };

  const compareLow = (
    metric: keyof SystemSummary,
    label: string,
    tier: VerdictEntry["tier"],
    pool: SystemSummary[]
  ) => {
    const mine = ours[metric] as number;
    const others = pool.map((system) => system[metric] as number);
    if (others.length === 0) return;
    const bestOther = Math.min(...others);
    const bestName = pool[others.indexOf(bestOther)].name;
    verdict.push({ tier, metric: label, ...decide(mine, bestOther, false, bestName) });
  };

  // Tier A: the fair fight.
  compareHigh("recall_at_5", "Recall@5 (%) vs fair baselines", "fair", fairBaselines);
  compareHigh("recall_at_10", "Recall@10 (%) vs fair baselines", "fair", fairBaselines);
  compareHigh("ndcg_at_10", "NDCG@10 (%) vs fair baselines", "fair", fairBaselines);
  compareHigh("mrr", "MRR vs fair baselines", "fair", fairBaselines);
  compareLow("mean_ms", "Mean latency (ms) vs fair baselines", "fair", fairBaselines);

  const kindCompare = (kind: string, minSamples: number) => {
    const mine = ours.by_kind[kind];
    if (!mine || mine.count < minSamples) return;

    const entries = fairBaselines
      .map((system) => ({ name: system.name, value: system.by_kind[kind]?.recall_at_10 }))
      .filter((entry): entry is { name: string; value: number } => entry.value !== undefined);

    if (entries.length === 0) return;
    const best = Math.max(...entries.map((entry) => entry.value));
    const bestName = entries.find((e) => e.value === best)!.name;

    // The summary metrics are already in percentage points; these are fractions, so scale
    // them before comparing. Without this the printed margin was 0.25 for a 25-point gap,
    // which reads as a tie to anyone looking at the verdict table.
    verdict.push({
      tier: "fair",
      metric: `${kind} Recall@10 (%) vs fair baselines`,
      ...decide(mine.recall_at_10 * 100, best * 100, true, bestName),
    });
  };

  kindCompare("multihop", 100);
  kindCompare("guardrail", 50);
  kindCompare("migration_old_vocab", 50);
  kindCompare("deep_migration", 50);

  // Tier B: the staleness measurement, stated as a number rather than a victory.
  //
  // `outcome` is "loss" here on purpose and NOT because the comparison is meaningful: these
  // systems have no invalidation knowledge, so a "win" against them would say nothing. The
  // entry exists so the leakage number appears in the verdict table, and it is labelled so
  // nobody reads it as a fair result.
  if (unfiltered.length > 0) {
    const worst = unfiltered.reduce((a, b) =>
      a.stale_leakage_pct >= b.stale_leakage_pct ? a : b
    );
    verdict.push({
      tier: "unfiltered",
      metric: "Stale-fact leakage (%) of an unfiltered store (not a fair fight)",
      winner: worst.name,
      margin_vs_next: round(worst.stale_leakage_pct - ours.stale_leakage_pct, 2),
      outcome: "loss",
      beats_all_baselines: false,
    });
  }

  const kindCounts: Record<string, number> = queryCounts(corpus);

  return {
    generated_at: new Date().toISOString(),
    seed: 0x5eed1234,
    config,
    cutoffs: { shallow: K_SHALLOW, primary: K },
    corpus: {
      facts: corpus.facts.length,
      chains: chainMembers.size,
      chain_length: 4,
      chain_stage_counts: chainStageCounts,
      guardrails: corpus.facts.filter((fact) => fact.is_guardrail).length,
      noise_records: noiseRecords,
      ...edgeMetadata,
      queries: gradedQueries.length,
      by_kind: kindCounts,
    },
    embedding_model: embeddingModel,
    embedding_stats: embeddingStats,
    embedded_vectors: embeddings?.size ?? 0,
    systems,
    verdict,
    per_query: perQuery,
  };
}
