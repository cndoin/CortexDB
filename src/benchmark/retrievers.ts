/**
 * The four retrieval systems compared by the benchmark.
 *
 * Each one is implemented here, in this repository, against the same corpus and the same
 * queries. Nothing is called out to a library, so there is no hidden difference in
 * preprocessing that could be mistaken for an algorithmic result.
 *
 *   1. BM25-FTS5        -- SQLite's own full-text ranking. The lexical baseline.
 *   2. Vector-Cosine    -- TF-IDF over word/bigram/trigram vectors, cosine ranked.
 *                          A WEAKER stand-in for a dense encoder; see text.ts for why.
 *   3. Static-Graph-PPR -- Personalized PageRank over the same causal graph, but with NO
 *                          bi-temporal invalidation, NO activity decay, and NO
 *                          REPLACED_BY redirect. This isolates the contribution of the
 *                          temporal and redirect layers, which is the actual claim.
 *   4. TC-SynPPR        -- the full algorithm.
 *
 * The point of baseline 3 is that it is not a strawman: it has the causal graph and the
 * power iteration, which are the parts people usually think of as "the graph method". What
 * it lacks is exactly the bi-temporal machinery, so a difference between 3 and 4 is
 * attributable to that machinery rather than to graph diffusion in general.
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

export interface RankedHit {
  id: string;
  score: number;
}

export interface RetrieverInterface {
  name: string;
  description: string;
  /** Returns node ids, best first. Only LIVE nodes should ever be returned. */
  search(query: string, limit: number): RankedHit[];
}

function toNode(row: Record<string, unknown>): MemoryNode {
  return {
    id: String(row.id),
    content: String(row.content),
    valid_from: String(row.valid_from),
    invalidated_at: row.invalidated_at === null ? null : String(row.invalidated_at),
    source_authority: String(row.source_authority) as MemoryNode["source_authority"],
    alpha: Number(row.alpha),
    validation_count: Number(row.validation_count),
    last_activated_at: String(row.last_activated_at),
    is_guardrail: Number(row.is_guardrail) === 1,
    session_id: String(row.session_id),
    topic: String(row.topic),
    created_commit: Number(row.created_commit),
  };
}

/**
 * Baseline 1: SQLite FTS5 BM25.
 *
 * The FTS index contains every node, including invalidated ones, because that is what a
 * real system built on an FTS index would do -- the index does not know about temporal
 * validity unless you teach it. Filtering happens after ranking, which is exactly the
 * failure mode TC-SynPPR is meant to fix: an invalidated node can occupy a top-k slot and
 * then be dropped, leaving fewer than k results.
 */
export class BM25Retriever implements RetrieverInterface {
  name = "BM25-FTS5";
  description = "SQLite FTS5 BM25 over node content; post-filters invalidated rows.";

  constructor(private store: Store) {}

  search(query: string, limit: number): RankedHit[] {
    // Over-fetch, because post-filtering for liveness removes rows.
    const raw = this.store.ftsSearch(query, limit * 4);

    const live = new Set(
      (this.store.allNodes(false) as Record<string, unknown>[]).map((row) => String(row.id))
    );

    const hits: RankedHit[] = [];
    for (const entry of raw) {
      if (!live.has(entry.id)) continue;
      hits.push({ id: entry.id, score: entry.bm25 });
      if (hits.length >= limit) break;
    }
    return hits;
  }
}

/**
 * Baseline 2: TF-IDF cosine.
 *
 * Same vector construction the TC-SynPPR seed vector uses, so the ONLY difference between
 * this and the seed stage is the graph walk and the temporal weighting. That keeps the
 * comparison clean: if TC-SynPPR wins, it wins because of the temporal and causal layers,
 * not because its text representation is better.
 */
export class VectorRetriever implements RetrieverInterface {
  name = "Vector-Cosine";
  description =
    "TF-IDF over word/bigram/char-3gram vectors, cosine ranked. Deterministic stand-in for a dense encoder.";

  private idf: IdfTable;
  private vectors = new Map<string, ReturnType<typeof weigh>>();
  private live = new Set<string>();

  constructor(nodes: MemoryNode[]) {
    this.idf = new IdfTable(nodes.map((node) => node.content));
    for (const node of nodes) {
      this.vectors.set(node.id, weigh(buildTermCounts(node.content), this.idf));
      if (node.invalidated_at === null) this.live.add(node.id);
    }
  }

  search(query: string, limit: number): RankedHit[] {
    const queryVector = weigh(buildTermCounts(query), this.idf);

    const scored: RankedHit[] = [];
    for (const [id, vector] of this.vectors) {
      if (!this.live.has(id)) continue;
      const score = cosine(queryVector, vector);
      if (score > 0) scored.push({ id, score });
    }

    scored.sort((a, b) => (b.score !== a.score ? b.score - a.score : a.id.localeCompare(b.id)));
    return scored.slice(0, limit);
  }
}

/**
 * Baseline 3: Static Personalized PageRank.
 *
 * The graph, the damping factor, the iteration count and the text representation are all
 * identical to TC-SynPPR. What is missing is:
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
  name = "Static-Graph-PPR";
  description =
    "Personalized PageRank, uniform edge weights, no temporal invalidation, no decay, no redirect.";

  private corpus: IndexedCorpus;
  private live: Set<string>;
  private config: SynPPRConfig;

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
  }

  search(query: string, limit: number): RankedHit[] {
    const nodeIds = [...this.corpus.nodes.keys()];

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

    if (total > 0) for (const [id, value] of raw) raw.set(id, value / total);

    // Uniform transitions: ignore edge kind, ignore validity.
    const transitions = new Map<string, [string, number][]>();
    const dangling = new Set<string>();

    for (const id of nodeIds) {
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

    const { ranks } = solve(
      { transitions, redirects: new Map(), dangling },
      raw,
      nodeIds,
      this.config
    );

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
  description =
    "Bi-temporal decay, causal edge weights, REPLACED_BY energy redirect, damped power iteration.";

  private corpus: IndexedCorpus;
  private config: SynPPRConfig;

  constructor(nodes: MemoryNode[], edges: MemoryEdgeLike[], config: SynPPRConfig = DEFAULT_CONFIG) {
    this.config = config;
    this.corpus = indexCorpus(
      nodes,
      edges.map((edge) => ({
        id: edge.id ?? 0,
        from_id: edge.from_id,
        to_id: edge.to_id,
        kind: edge.kind,
        weight: edge.weight,
        coactivation_count: edge.coactivation_count ?? 0,
      }))
    );
  }

  search(query: string, limit: number): RankedHit[] {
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

/** Build all four from a store, sharing one clock. */
export function buildRetrievers(store: Store, config: SynPPRConfig = DEFAULT_CONFIG) {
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
      new BM25Retriever(store),
      new VectorRetriever(nodes),
      new StaticGraphPPR(nodes, edges, config),
      new TCSynPPRRetriever(nodes, edges, config),
    ] as RetrieverInterface[],
  };
}
