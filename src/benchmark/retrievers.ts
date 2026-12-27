/**
 * The retrieval systems compared by the benchmark, in TWO TIERS.
 *
 * TIER A -- FAIR (bi-temporal-aware). Every system here knows about `invalidated_at` and
 * refuses to return a superseded fact. The question this tier answers is: "given that
 * everyone filters dead rows, does the graph traversal and the REPLACED_BY redirect add
 * anything?" These are system-level comparisons: the representations and scoring policies
 * differ, so the results do not isolate a single temporal mechanism.
 *
 *   1a. BM25-Filtered          -- SQLite FTS5 BM25, post-filtered for liveness.
 *   1b. Cosine-Filtered  -- sparse or dense cosine, live rows only.
 *   1c. Static-Graph-PPR-Filtered -- the same causal graph, damping and iteration, with NO
 *       bi-temporal invalidation, NO activity decay and NO REPLACED_BY redirect, and the
 *       filter applied only at the end. It uses sparse lexical seeds even in neural runs.
 *
 * TIER B -- REAL-WORLD DEFAULT (bi-temporal-unaware). These model how an off-the-shelf
 * vector store or lexical index behaves when nobody tracks validity: rows are upserted and
 * the old version is simply gone, or it is still there and nothing knows it died.
 *
 *   2a. BM25-Unfiltered            -- returns whatever the index ranks highest.
 *   2b. Standard-Vector-RAG-Unfiltered -- top-k cosine over every row, dead or alive.
 *
 * Without Tier B, "stale-fact leakage" is 0.00% for every system and the metric is
 * decorative. With it, the number measures the thing it names.
 *
 * All six share one corpus and one clock, not necessarily the same representation.
 */

import { Store } from "../storage/store.js";
import {
  cosine,
  IdfTable,
  weigh,
  buildTermCounts,
} from "../engine/text.js";
import type { MemoryEdge } from "../engine/types.js";
import {
  activityWeight,
  buildSeedVector,
  buildTransitions,
  indexCorpus,
  retrieve,
  solve,
  type IndexedCorpus,
} from "../engine/tc-synppr.js";
import { DEFAULT_CONFIG, type MemoryNode, type SynPPRConfig } from "../engine/types.js";
import { nodeFromRow } from "../engine/node.js";
import type { Embedder } from "../engine/embedder.js";

/** Dot product of two L2-normalised vectors, i.e. their cosine similarity. */
function cosineOfUnitVectors(a: Float32Array, b: Float32Array): number {
  const length = Math.min(a.length, b.length);
  let sum = 0;
  for (let i = 0; i < length; i++) sum += a[i] * b[i];
  return sum;
}

export interface RankedHit {
  id: string;
  score: number;
}

export type RetrieverTier = "fair" | "unfiltered" | "ours";

export interface RetrieverInterface {
  name: string;
  description: string;
  /** Actual representation / seed policy used by this benchmark system. */
  representation: string;
  /**
   * Which fairness tier this system belongs to. Reported in the results so a reader can see
   * immediately that Tier B is not a fair fight -- it is a measurement of the cost of not
   * tracking validity, not a claim that TC-SynPPR beats a system competing on equal terms.
   */
  tier: RetrieverTier;
  /** Returns node ids, best first. Tier A and ours return only LIVE nodes. */
  search(query: string, limit: number): RankedHit[];
}

/**
 * Tier A baselines ask one question: "has this fact stopped being true?"
 *
 * Either clock closing answers yes:
 *   valid_to       the world moved past this fact
 *   invalidated_at we no longer hold it as our current record
 *
 * The engine applies the same pair of conditions (`isTrueAt` in tc-synppr.ts), so the
 * comparison stays like-for-like: the baselines are denied the graph machinery, not the
 * knowledge that a fact expired.
 *
 * Concatenating the two clocks here is what surfaced a real defect rather than hiding it. The
 * first version of the two-clock split closed only the VALID clock on a bulk expiry, and this
 * baseline -- which reads `invalidated_at` -- promptly reported 32% stale leakage on a system
 * whose whole point is that it cannot leak. The reader was right and the writer was wrong.
 */
function toNode(row: Record<string, unknown>): MemoryNode {
  const node = nodeFromRow(row);
  if (node.valid_to === null || node.invalidated_at !== null) return node;
  return { ...node, invalidated_at: node.valid_to };
}

/**
 * Tier A: SQLite FTS5 BM25 with the bi-temporal filter.
 *
 * The FTS index contains every node, including invalidated ones, because that is what a
 * real system built on an FTS index would do. Grow the candidate window until top-k live
 * results are found or the search is exhausted; a fixed over-fetch limit would unfairly
 * penalize this baseline on chains with many superseded facts.
 */
export class BM25Retriever implements RetrieverInterface {
  name = "BM25-Filtered";
  tier: RetrieverTier = "fair";
  description = "SQLite FTS5 BM25 over node content; fills top-k with eligible results.";
  representation = "BM25 lexical";

  constructor(private store: Store) {}

  search(query: string, limit: number): RankedHit[] {
    if (limit <= 0) return [];
    const live = new Set(
      // Match the other benchmark baselines' current-snapshot convention: a
      // record whose valid-time interval ended is not current even if its
      // transaction-time interval remains open.
      (this.store.allNodes(false) as Record<string, unknown>[])
        .filter((row) => row.valid_to == null)
        .map((row) => String(row.id))
    );
    if (live.size === 0) return [];
    let fetch = limit * 4;
    while (true) {
      const raw = this.store.ftsSearch(query, fetch);
      const hits = raw.filter((entry) => live.has(entry.id))
        .slice(0, limit).map((entry) => ({ id: entry.id, score: entry.bm25 }));
      if (hits.length >= Math.min(limit, live.size) || raw.length < fetch) return hits;
      fetch *= 2;
    }
  }
}

/**
 * Tier B: the same lexical index with NO validity tracking.
 *
 * This is the realistic default. An FTS table synced from a document store returns the
 * highest-ranked row, and if the corpus has been "updated" by appending rather than
 * replacing, the dead row is still there and still ranks.
 */
export class BM25Unfiltered implements RetrieverInterface {
  name = "BM25-Unfiltered";
  representation = "BM25 lexical";
  tier: RetrieverTier = "unfiltered";
  description =
    "The same FTS5 index with no bi-temporal filter: returns dead rows when they rank high.";

  constructor(private store: Store) {}

  search(query: string, limit: number): RankedHit[] {
    const raw = this.store.ftsSearch(query, limit);
    return raw.map((entry) => ({ id: entry.id, score: entry.bm25 }));
  }
}

/**
 * Tier A: TF-IDF cosine over live rows only.
 *
 * This is a cosine system-level baseline. In a neural run it is dense-only, unlike the
 * lexical/neural combination used by TC-SynPPR. It is not a single-variable ablation.
 */
export class VectorRetriever implements RetrieverInterface {
  /**
   * The name is chosen at construction, not fixed.
   *
   * It was called "TFIDF-Cosine-Filtered" unconditionally, which became a lie the moment the
   * class started using 384-d neural vectors when they were available: the report would show
   * a system named TF-IDF whose numbers came from MiniLM. A label that misdescribes what
   * produced the number is worse than an ugly label, so the name follows the representation.
   */
  name: string;
  tier: RetrieverTier = "fair";
  description: string;
  representation: string;

  protected idf: IdfTable;
  protected vectors = new Map<string, ReturnType<typeof weigh>>();
  protected live = new Set<string>();

  /** Neural vectors, when supplied. When present they REPLACE the sparse representation. */
  protected embeddings?: Map<string, Float32Array>;
  protected embeddingModel: string | null = null;
  private embedder: Embedder | null = null;

  constructor(
    nodes: MemoryNode[],
    embeddings?: Map<string, Float32Array>,
    embeddingModel?: string,
    private includeDead = false
  ) {
    this.idf = new IdfTable(nodes.map((node) => node.content));
    for (const node of nodes) {
      this.vectors.set(node.id, weigh(buildTermCounts(node.content), this.idf));
      if (node.invalidated_at === null) this.live.add(node.id);
    }

    if (embeddings) {
      // Keep only vectors for nodes that exist, so a stale map cannot score a deleted fact.
      const known = new Set(nodes.map((node) => node.id));
      this.embeddings = new Map([...embeddings].filter(([id]) => known.has(id)));
      this.embeddingModel = embeddingModel ?? "unknown";

      // The name tracks the representation, so the report cannot call a neural system TF-IDF.
      const shortModel = (embeddingModel ?? "neural").split("/").pop() ?? "neural";
      this.name = `Dense-Neural-Filtered`;
      this.representation = `Dense cosine (${embeddingModel ?? "neural"})`;
      this.description =
        `Cosine over live rows using ${shortModel}. ` +
        `Retrieval by meaning, with the same invalidated_at filter every fair baseline gets.`;
    } else {
      this.name = "TFIDF-Cosine-Filtered";
      this.representation = "Sparse TF-IDF cosine";
      this.description =
        "Sparse TF-IDF cosine over word/bigram/char-3gram vectors, live rows only. " +
        "Sparse mode: neural embeddings were disabled or unavailable.";
    }
  }

  /** Give this retriever a query encoder. Without one it falls back to TF-IDF. */
  setEmbedder(embedder: Embedder): void {
    this.embedder = embedder;
  }

  protected eligible(id: string): boolean {
    return this.includeDead || this.live.has(id);
  }

  async searchAsync(query: string, limit: number): Promise<RankedHit[]> {
    if (!this.embeddings || !this.embedder) return this.search(query, limit);

    const [queryVector] = await this.embedder.embed([query]);
    if (!queryVector) return this.search(query, limit);

    const scored: RankedHit[] = [];
    for (const [id, vector] of this.embeddings) {
      if (!this.eligible(id)) continue;
      const score = cosineOfUnitVectors(queryVector, vector);
      if (score > 0) scored.push({ id, score });
    }

    scored.sort((a, b) => (b.score !== a.score ? b.score - a.score : a.id.localeCompare(b.id)));
    return scored.slice(0, limit);
  }

  search(query: string, limit: number): RankedHit[] {
    // Synchronous path: sparse only. The benchmark calls searchAsync.
    const queryVector = weigh(buildTermCounts(query), this.idf);

    const scored: RankedHit[] = [];
    for (const [id, vector] of this.vectors) {
      if (!this.eligible(id)) continue;
      const score = cosine(queryVector, vector);
      if (score > 0) scored.push({ id, score });
    }

    scored.sort((a, b) => (b.score !== a.score ? b.score - a.score : a.id.localeCompare(b.id)));
    return scored.slice(0, limit);
  }
}

/**
 * Tier B: the same vectors with NO validity tracking -- standard vector RAG.
 *
 * This is what a store does when an "update" is an upsert into a separate index with no
 * notion that the previous chunk was superseded. If the ingestion pipeline appended both
 * versions, both are retrievable, and the old one is often the better lexical match for a
 * question phrased in the old vocabulary.
 */
export class VectorUnfiltered extends VectorRetriever {
  tier: RetrieverTier = "unfiltered";

  constructor(nodes: MemoryNode[], embeddings?: Map<string, Float32Array>, embeddingModel?: string) {
    super(nodes, embeddings, embeddingModel, true);

    // Same reasoning as the filtered class: the name must describe what produced the
    // number. A neural vector store labelled "TF-IDF" is a mislabelled result.
    this.name = embeddings
      ? "Standard-Dense-RAG-Unfiltered"
      : "Standard-TFIDF-RAG-Unfiltered";
    this.description =
      "Top-k cosine over EVERY row, dead or alive: how a vector store without bi-temporal " +
      "state behaves. This is the real-world default, not a fair comparison.";
  }
}

/**
 * Baseline 3: Static Personalized PageRank.
 *
 * The graph and configured damping/iteration limit are shared with TC-SynPPR. The seed
 * function is pure sparse cosine, not the TC lexical/neural blend; this is not a
 * single-variable ablation. Other differences include:
 *
 *   - no replacement weighting: every edge kind is treated as weight 1.0
 *   - no REPLACED_BY redirect
 *   - no decay: every live node's seed weight is 1.0 rather than a function of age and
 *     validation count
 *   - invalidated nodes are dropped only at the end, not during seeding
 *
 * This is a real graph-retrieval baseline, and it is the one that matters.
 */
export class StaticGraphPPR implements RetrieverInterface {
  name = "Static-Graph-PPR-Filtered";
  representation = "Sparse TF-IDF cosine seeds";
  tier: RetrieverTier = "fair";
  description =
    "Sparse-seeded personalized PageRank over the same causal graph, uniform edge weights, no temporal transition handling, no decay, no redirect; filters final hits for liveness.";

  private corpus: IndexedCorpus;
  private live: Set<string>;
  private config: SynPPRConfig;
  private nodeIds: string[];
  private plan: import("../engine/tc-synppr.js").TransitionPlan;

  constructor(nodes: MemoryNode[], edges: MemoryEdgeLike[], config: SynPPRConfig = DEFAULT_CONFIG) {
    this.config = config;

    // Uniform weights: the whole point of this baseline. Ids are assigned positionally
    // because these edges only ever live in memory for this retriever.
    const uniform: MemoryEdge[] = edges.map((edge, i) => ({
      id: edge.id ?? i,
      from_id: edge.from_id,
      to_id: edge.to_id,
      kind: edge.kind,
      weight: 1.0,
      coactivation_count: 0,
    }));

    this.corpus = indexCorpus(nodes, uniform);
    this.live = new Set(
      nodes.filter((node) => node.invalidated_at === null).map((node) => node.id)
    );
    this.nodeIds = [...this.corpus.nodes.keys()];
    // Uniform transitions: ignore edge kind, ignore validity.
    const transitions = new Map<string, [string, number][]>();
    const dangling = new Set<string>();

    for (const id of this.nodeIds) {
      const outgoing = this.corpus.outEdges.get(id) ?? [];
      if (outgoing.length === 0) {
        dangling.add(id);
        transitions.set(id, []);
        continue;
      }
      const share = 1 / outgoing.length;
      transitions.set(
        id,
        outgoing.map((edge) => [edge.to_id, share] as [string, number])
      );
    }

    this.plan = { transitions, redirects: new Map(), dangling };
  }

  search(query: string, limit: number): RankedHit[] {
    // Seed: pure text similarity, no activity weighting. Every node is eligible.
    const queryVector = weigh(buildTermCounts(query), this.corpus.idf);
    const raw = new Map<string, number>();
    let total = 0;
    for (const node of this.corpus.nodes.values()) {
      const vector = this.corpus.vectors.get(node.id);
      const similarity = vector ? cosine(queryVector, vector) : 0;
      if (similarity <= 0) continue;
      raw.set(node.id, similarity);
      total += similarity;
    }
    // solve() has a legitimate uniform fallback for ordinary PageRank, but a
    // personalized retrieval baseline with no evidence must abstain.
    if (total === 0) return [];
    for (const [id, value] of raw) raw.set(id, value / total);
    const { ranks } = solve(this.plan, raw, this.nodeIds, this.config);

    const hits: RankedHit[] = [];
    for (const [id, score] of ranks) {
      if (!this.live.has(id)) continue;
      if (score <= 0) continue;
      hits.push({ id, score });
    }

    hits.sort((a, b) => (b.score !== a.score ? b.score - a.score : a.id.localeCompare(b.id)));
    return hits.slice(0, limit);
  }
}

interface MemoryEdgeLike {
  from_id: string;
  to_id: string;
  kind: MemoryNode extends never ? never : import("../engine/types.js").EdgeKind;
  weight: number;
  coactivation_count?: number;
  id?: number;
}

/**
 * The full system.
 *
 * Wraps `retrieve` so all four candidates present the same interface, and so the benchmark
 * loop cannot accidentally hand one of them a different limit or a different clock.
 */
export class TCSynPPRRetriever implements RetrieverInterface {
  name = "TC-SynPPR";
  tier: RetrieverTier = "ours";
  description =
    "Bi-temporal decay, causal edge weights, REPLACED_BY energy redirect, damped power iteration.";
  representation: string;

  private corpus: IndexedCorpus;
  private config: SynPPRConfig;
  /** Encodes the QUERY at search time. Only needed when embeddings are supplied. */
  private embedder: Embedder | null = null;
  /** True when the corpus seed vectors come from a neural model. */
  readonly usesNeuralSeeds: boolean;

  constructor(
    nodes: MemoryNode[],
    edges: MemoryEdgeLike[],
    config: SynPPRConfig = DEFAULT_CONFIG,
    embeddings?: Map<string, Float32Array>,
    embeddingModel?: string
  ) {
    this.config = config;
    this.usesNeuralSeeds = embeddings !== undefined;
    this.representation = this.usesNeuralSeeds
      ? `${config.seedMode === "hybrid" ? "Hybrid rank fusion" : "Blended seeds"} (sparse TF-IDF + ${embeddingModel ?? "neural"})`
      : "Sparse TF-IDF seeds";

    this.corpus = indexCorpus(
      nodes,
      edges.map((edge) => ({
        id: edge.id ?? 0,
        from_id: edge.from_id,
        to_id: edge.to_id,
        kind: edge.kind,
        weight: edge.weight,
        coactivation_count: edge.coactivation_count ?? 0,
      })),
      embeddings,
      embeddingModel
    );
  }

  /** Provide the query encoder. Required for the neural seed path to actually run. */
  setEmbedder(embedder: Embedder): void {
    this.embedder = embedder;
  }

  async searchAsync(query: string, limit: number): Promise<RankedHit[]> {
    const queryEmbedding =
      this.usesNeuralSeeds && this.embedder
        ? (await this.embedder.embed([query]))[0]
        : undefined;

    const trace = retrieve(this.corpus, query, {
      config: { ...this.config, topK: limit },
      queryEmbedding,
    });
    return trace.ranked.map((entry) => ({ id: entry.node.id, score: entry.score }));
  }

  search(query: string, limit: number): RankedHit[] {
    // Synchronous path: sparse seeds even when embeddings exist, because encoding is async.
    const trace = retrieve(this.corpus, query, {
      config: { ...this.config, topK: limit },
    });
    return trace.ranked.map((entry) => ({ id: entry.node.id, score: entry.score }));
  }

  /** Exposed so the benchmark can assert convergence properties. */
  lastTrace(query: string) {
    return retrieve(this.corpus, query, { config: this.config });
  }
}

/** Build all systems from a store, sharing one clock and corpus. */
/**
 * Build the six systems under test.
 *
 * `embeddings` is optional so the unit tests can build the suite without a 22MB ONNX model,
 * and sparse-only benchmarks may omit it. When present, the dense vector baseline uses
 * neural vectors and TC-SynPPR combines them with lexical evidence; Static-PPR remains
 * sparse. Report these distinct policies rather than implying a controlled ablation.
 */
export function buildRetrievers(
  store: Store,
  config: SynPPRConfig = DEFAULT_CONFIG,
  embeddings?: Map<string, Float32Array>,
  embeddingModel?: string
) {
  const nodes = (store.allNodes(true) as Record<string, unknown>[]).map(toNode);

  const edges = (store.allEdges() as Record<string, unknown>[]).map((row) => ({
    id: Number(row.id),
    from_id: String(row.from_id),
    to_id: String(row.to_id),
    kind: String(row.kind) as import("../engine/types.js").EdgeKind,
    weight: Number(row.weight),
    coactivation_count: Number(row.coactivation_count),
  }));

  return {
    nodes,
    edges,
    retrievers: [
      // Tier A -- fair fight: everyone knows about invalidation.
      new BM25Retriever(store),
      new VectorRetriever(nodes, embeddings, embeddingModel),
      new StaticGraphPPR(nodes, edges, config),
      // Ours.
      new TCSynPPRRetriever(nodes, edges, config, embeddings, embeddingModel),
      // Tier B -- the real-world default, reported separately and labelled as such.
      new BM25Unfiltered(store),
      new VectorUnfiltered(nodes, embeddings, embeddingModel),
    ] as RetrieverInterface[],
  };
}
