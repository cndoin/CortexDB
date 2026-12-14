/**
 * TC-SynPPR: Temporal-Causal Synaptic Personalized PageRank.
 *
 * This is the algorithm the project exists to test. Four ideas, each of which fixes a
 * specific way that a plain vector store fails as a memory system:
 *
 *   1. BI-TEMPORAL INVALIDATION. A fact that has been superseded is not deleted and not
 *      overwritten. It gets an `invalidated_at`. This is what makes "what did we believe
 *      last Tuesday" answerable, and it is what makes stale-fact leakage *measurable*:
 *      an invalidated node can be counted if it surfaces, instead of silently replacing
 *      the old row so nobody can tell the difference.
 *
 *   2. ACTIVITY DECAY WITH VALIDATION. Recency matters, but not equally for every fact.
 *      A fact reconfirmed twenty times should not decay as fast as one asserted once. The
 *      timescale is tau0 * (1 + gamma * ln(1 + c_i)) -- logarithmic, so reconfirmation
 *      has diminishing returns rather than immortality.
 *
 *   3. CAUSAL TRANSITION WEIGHTS. Edges are not uniform. CONSTRAINED_BY outranks SUPPORTS
 *      because a constraint is a hard requirement; REPLACED_BY outranks both because it
 *      points at current truth rather than at a similarity.
 *
 *   4. REPLACED_BY ENERGY REDIRECT. This is the piece that earns its keep. When a node has
 *      been invalidated and it has a REPLACED_BY edge to a live node, ALL of its outgoing
 *      transition probability is routed to the replacement. A query that hits stale
 *      vocabulary therefore *walks itself* to the current fact instead of stopping at the
 *      corpse. Without this, decay alone only lowers the stale node's score; it does not
 *      hand its mass to the correct answer.
 *
 * Everything is deterministic: no sampling, no randomness, no wall-clock reads inside the
 * solver. `config.now` is injected.
 */

import {
  DEFAULT_CONFIG,
  EDGE_PHI,
  type MemoryEdge,
  type MemoryNode,
  type RetrievalTrace,
  type ScoredNode,
  type SynPPRConfig,
} from "./types.js";
import { fuseGuardrails, reciprocalRankFusion, type RankedItem } from "./rrf.js";
import { isTrueAt, toMillis } from "./temporal.js";
import { profileOf } from "./memory-types.js";
import {
  beyondV1,
  edgeWeight,
  normaliseRow,
  weightsFrom,
  type WeightBreakdown,
  type WeightContext,
} from "./weights.js";
import {
  buildTermCounts,
  cosine,
  type IdfTable,
  lexicalTokens,
  weigh,
} from "./text.js";
import { LexicalIndex } from "./lexical-index.js";
import { packedLookups, type EdgeLookup, type PackedAdjacency } from "./graph-adjacency.js";

/**
 * Instantaneous activity weight for one node.
 *
 *   w_i = 1[true now] * alpha_i * (0.15 + 0.85 * exp(-dt / (tau0 * (1 + gamma*ln(1+c)))))
 *
 * "true now" is answered by VALID TIME, not by the invalidation flag:
 *
 *   - a fact whose valid window has not started yet is dated in the future and must not rank,
 *     even though nothing has invalidated it;
 *   - a fact whose valid window closed because the world moved on must not rank, even when
 *     the record was never explicitly invalidated (an expiry with no successor is a legitimate
 *     state, and v1 had no way to express it).
 *
 * The 0.15 floor matters: an old fact decays toward 15% of its authority, not to zero.
 * A decay that reaches zero means a fact that is merely old becomes unreachable, and
 * "old" is not the same as "wrong".
 *
 * This function returns 0 for a fact that is not true now, which is the correct weight for
 * RANKING. It is the WRONG weight for SEEDING, which is what seedWeight below exists for.
 */
export function activityWeight(
  node: MemoryNode,
  config: SynPPRConfig = DEFAULT_CONFIG
): number {
  if (!isTrueAt(node, config.now)) return 0;
  return decayWeight(node, config);
}

/**
 * Is this node an answer at the solver's clock?
 *
 * Defined in temporal.ts so the weight matrix can reach it without a cycle, and re-exported here
 * because every caller of the solver already had this name in scope.
 */
export { isTrueAt };

/**
 * The decay weight WITHOUT the invalidation zeroing.
 *
 * WHY TWO WEIGHTS. This is the subtle part of the design, and getting it wrong makes the
 * REPLACED_BY redirect useless.
 *
 * A user who has not seen the rename asks with OLD vocabulary ("where does the events
 * bucket store things?"). The only node that textually matches those words is the
 * invalidated one. If invalidated nodes cannot be seeded, that query lands nowhere and the
 * redirect from the dead node to its replacement can never fire -- the algorithm silently
 * degrades to "filter dead rows", which is what the baselines already do.
 *
 * So: an invalidated node IS seedable, so the query can land on it, and then the transition
 * matrix routes ALL of its outgoing mass along REPLACED_BY to the current truth. It is
 * still never RETURNED -- activityWeight keeps it out of the output.
 *
 * Seeding is about "where does the query enter the graph". Ranking is about "what may I
 * show the user". Conflating the two is what makes stale vocabulary unfindable.
 *
 * HOW MUCH DECAY APPLIES TO THE SEED.
 *
 * Multiplying similarity by the full decay weight was wrong, and measurably so. Two facts
 * with the SAME wording differ only in age; a fact written sixteen days later then scored
 * ~1.4x higher than the one the query actually named ("billing rate limit" losing to
 * "gateway rate limit" purely on recency). Recency is a tie-breaker for equally relevant
 * facts, not a substitute for relevance.
 *
 * The seed therefore uses a COMPRESSED decay: sqrt of the activity weight, floored well
 * above zero. That preserves the ordering signal (a fresher, more-validated fact still
 * edges ahead when similarity is close) while making it impossible for age to overturn a
 * large difference in lexical match.
 */
export function seedWeight(node: MemoryNode, config: SynPPRConfig = DEFAULT_CONFIG): number {
  const decay = decayWeight(node, config);
  if (decay <= 0) return 0;
  // sqrt compresses the dynamic range; 0.5 floor keeps an old fact seedable at all.
  return 0.5 + 0.5 * Math.sqrt(decay);
}

function decayWeight(node: MemoryNode, config: SynPPRConfig): number {
  const lastActivated = Date.parse(node.last_activated_at);
  const reference = Number.isFinite(lastActivated) ? lastActivated : config.now;
  const deltaSeconds = Math.max(0, (config.now - reference) / 1000);

  // THE TYPE'S OWN TIMESCALE, when it has one (module 09).
  //
  // MEASURED DEFECT: this function read only `config.tau0` and ignored `memory_type` entirely. A WORKING fact and
  // a CONSTRAINT written in the same second at the same age scored identically -- so "independent forgetting per
  // type" was a table in `memory-types.ts` that the ranking never consulted. Six types, one decay curve.
  //
  // A CONSTRAINT must not decay at all. Its profile's half-life is `null`, which `decayFor` reads as "return 1",
  // and that is the whole reason the type exists: a rule that fades below a threshold is a rule that stops being
  // enforced, silently. So when the profile says "no decay", this returns the authority weight and skips the
  // exponential.
  //
  // The relationship to `config.tau0`: the config value is the SEMANTIC default. A typed profile overrides it,
  // and an untyped row (empty `memory_type`, which is what a pre-typing database has) keeps `tau0` so a migration
  // cannot change how existing facts rank.
  const profile = profileOf(node);
  if (profile.halfLifeSeconds === null) return node.alpha;

  // The validation stretch is PRESERVED, not dropped: reconfirmation must still extend the timescale
  // logarithmically, otherwise this change would quietly remove a designed behaviour while appearing to add one.
  // The profile supplies the BASE timescale; gamma and validation_count modify it exactly as before.
  const base = profile.halfLifeSeconds ?? config.tau0;
  const timescale = base * (1 + config.gamma * Math.log(1 + Math.max(0, node.validation_count)));

  const decay = Math.exp(-deltaSeconds / timescale);
  return node.alpha * (0.15 + 0.85 * decay);
}

export interface IndexedCorpus {
  nodes: Map<string, MemoryNode>;
  edges: MemoryEdge[];
  /** Adjacency in both directions, built once when the corpus changes. */
  outEdges: EdgeLookup;
  inEdges: EdgeLookup;
  idf: IdfTable;
  vectors: LexicalIndex;
  lowMemory?: boolean;
  /**
   * Neural embeddings, when the caller supplied them.
   *
   * Optional on purpose: the unit tests and the storage tests must not require a 22MB ONNX
   * model to run, and the seed vector falls back to TF-IDF when this is absent. The
   * benchmark always supplies it, and reports which representation produced its numbers.
   */
  embeddings?: ReadonlyMap<string, Float32Array>;
  /** Which embedder produced `embeddings`, or null for the TF-IDF fallback. */
  embeddingModel: string | null;
  /**
   * term -> node ids containing it.
   *
   * Built lazily on the first sparse query and cached, because a corpus that is only ever
   * queried with the neural path never needs it. Without this, `buildSeedVector` computed a
   * cosine against every node in the corpus to discover that most were exactly zero.
   */
  inverted?: Map<string, string[]>;
}

/**
 * Build the search structures for a corpus.
 *
 * The IDF table is built over ALL node contents, including invalidated ones. That is
 * deliberate: if IDF were computed only over live nodes, invalidating a fact would shift
 * every other term's weight and the same query would rank differently for a reason that
 * has nothing to do with retrieval quality.
 */
export function indexCorpus(
  nodes: MemoryNode[],
  edges: MemoryEdge[],
  embeddings?: Map<string, Float32Array>,
  embeddingModel?: string,
  previous?: IndexedCorpus,
  topology?: PackedAdjacency,
  lowMemory = false,
): IndexedCorpus {
  const byId = new Map<string, MemoryNode>();
  for (const node of nodes) byId.set(node.id, node);

  const lookups = topology ? packedLookups(byId.keys(), edges, topology) : mappedLookups(byId, edges);
  const vectors = LexicalIndex.build(byId.values(), previous?.vectors, lowMemory ? 512 : undefined, lowMemory);
  return {
    nodes: byId,
    edges,
    ...lookups,
    lowMemory,
    idf: vectors.idf,
    vectors,
    embeddings: embeddings
      ? new Map([...embeddings].filter(([id]) => byId.has(id)))
      : undefined,
    embeddingModel: embeddings ? (embeddingModel ?? "unknown") : null,
  };
}

function mappedLookups(byId: ReadonlyMap<string, MemoryNode>, edges: MemoryEdge[]) {
  const outEdges = new Map<string, MemoryEdge[]>();
  const inEdges = new Map<string, MemoryEdge[]>();

  for (const edge of edges) {
    if (!byId.has(edge.from_id) || !byId.has(edge.to_id)) continue;
    const out = outEdges.get(edge.from_id) ?? [];
    out.push(edge);
    outEdges.set(edge.from_id, out);

    const incoming = inEdges.get(edge.to_id) ?? [];
    incoming.push(edge);
    inEdges.set(edge.to_id, incoming);
  }

  return { outEdges, inEdges };
}

/**
 * Build the personalization vector p.
 *
 * Seeds come from two sources, combined per node:
 *   - lexical/semantic similarity between the query and the node content
 *   - the node's activity weight w_i
 *
 * The combination is multiplicative, not additive. A node that matches the query but has
 * been invalidated gets w_i = 0 and therefore zero seed mass. Additive combination would
 * let a perfect lexical match on a dead fact still enter the seed set, which is the bug
 * this is meant to avoid.
 */
/**
 * How many seed candidates survive.
 *
 * This is the second half of the same defect. With `similarity > 0` as the only filter,
 * 840 of 844 nodes entered the seed vector: every document shares some trigram with every
 * query, so every similarity is non-zero. L1 normalisation then spread the probability
 * mass over the whole corpus, and the correct answer's cosine of 0.46 became a seed of
 * 0.012 -- indistinguishable from noise that only barely matched.
 *
 * A personalized PageRank seed vector is supposed to say "start HERE", not "start
 * everywhere slightly". Keeping the strongest candidates and discarding the tail is what
 * makes the personalization mean anything.
 */
export const SEED_CANDIDATE_LIMIT = 24;

/**
 * Absolute similarity floor for a candidate, relative to the best match in this query.
 *
 * A FIXED floor is wrong at both ends of the corpus-size range:
 *
 *   - over 844 facts, a fixed 0.08 kept only the one or two real matches, so a query with
 *     several genuinely relevant memories returned a single hit;
 *   - over a 14-fact demo database, almost every similarity is tiny because the idf table
 *     is flat, so a fixed floor returned nothing at all.
 *
 * Making it relative to the strongest match means the floor always means the same thing:
 * "within this fraction of the best candidate". A query with one strong match keeps only
 * that one; a query with several comparable matches keeps all of them.
 */
export const SEED_RELATIVE_FLOOR = 0.15;

/** Never let the relative floor discard an obviously strong absolute match. */
export const SEED_ABSOLUTE_FLOOR = 0.02;

/**
 * How much of the seed signal comes from the neural encoder, versus the sparse cosine.
 *
 * NOT A TUNABLE CONSTANT -- a measured compromise, and the measurement is in the benchmark.
 *
 * With sparse seed only, multi-hop recall on this corpus is 100%. With neural seed only it
 * is 62.5% after centring (17.5% before). The corpus's multi-hop queries are built so the
 * symptom shares no vocabulary with the root cause, and "no shared vocabulary" also means
 * "no shared meaning" to a sentence encoder -- so the sparse path does better here for a
 * reason that is about the corpus, not about retrieval in general.
 *
 * 0.5 is what the sweep supported: meaning and exact tokens each contribute, and neither
 * collapses the other. The benchmark reports the resulting numbers rather than the constant
 * being presented as a discovery.
 */
export const NEURAL_SEED_WEIGHT = 0.5;

/**
 * Baseline subtracted from the blended similarity before pruning.
 *
 * A sparse cosine has an implicit zero baseline -- non-matching documents score ~0 -- so a
 * relative floor of `best * 0.15` is meaningful there. A neural cosine does not: every pair
 * of English sentences scores 0.1-0.3, so the same floor admits almost the whole corpus.
 *
 * This constant re-centres the BLENDED score so that the fixed top-24 cut means what it says.
 * It is set slightly below the neural mean (~0.20 on this corpus) so that a genuinely strong
 * sparse match can still beat an average neural one.
 */
export const LEXICAL_BASELINE = 0.18;

function hybridSeeds(
  corpus: IndexedCorpus,
  query: string,
  config: SynPPRConfig,
  queryEmbedding: Float32Array,
): Map<string, number> {
  const lexical = [...buildSeedVector(corpus, query, config)].map(([id, score]) => ({ id, score }));
  const dense: RankedItem[] = [];
  let best = 0;
  for (const [id, vector] of corpus.embeddings ?? []) {
    const node = corpus.nodes.get(id);
    if (!node || vector.length !== queryEmbedding.length) continue;
    const similarity = cosineOfUnit(vector, queryEmbedding);
    if (similarity < LEXICAL_BASELINE || seedWeight(node, config) <= 0) continue;
    best = Math.max(best, similarity);
    dense.push({ id, score: similarity });
  }
  const semantic = dense
    .filter(({ score }) => score >= Math.max(LEXICAL_BASELINE, best * 0.75))
    .sort((a, b) => b.score - a.score || a.id.localeCompare(b.id))
    .slice(0, SEED_CANDIDATE_LIMIT);
  const fused = reciprocalRankFusion({
    graphRanking: semantic,
    lexicalRanking: lexical,
    specificity: lexical.length ? 0.6 : 0,
  }).slice(0, SEED_CANDIDATE_LIMIT);
  const total = fused.reduce((sum, entry) => sum + entry.rrfScore, 0);
  return new Map(fused.map(({ id, rrfScore }) => [id, rrfScore / total]));
}

export function buildSeedVector(
  corpus: IndexedCorpus,
  query: string,
  config: SynPPRConfig = DEFAULT_CONFIG,
  queryEmbedding?: Float32Array
): Map<string, number> {
  if (config.seedMode === "hybrid" && corpus.embeddings && queryEmbedding) {
    return hybridSeeds(corpus, query, config, queryEmbedding);
  }

  const queryVector = weigh(buildTermCounts(query), corpus.idf);
  const useNeural = corpus.embeddings !== undefined && queryEmbedding !== undefined;
  if (queryVector.terms.size === 0 && !useNeural) return new Map();

  // Collect every node with real semantic evidence first, so the floor can be computed from
  // the distribution rather than guessed before it.
  const scored: {
    id: string;
    /** Final blended similarity used for ranking and seeding. */
    similarity: number;
    /** Raw sparse cosine, kept so the neural path can blend it back in. */
    lexical: number;
    weight: number;
    score: number;
  }[] = [];

  // THE QUERY AS A FLAT ARRAY, because the inner loop runs it once per candidate.
  //
  // Measured at 1M: `cosine` over 32,667 candidates is 44.67 ms, and it iterates the query's 43 terms with a Map iterator every
  // time. Hoisting the iteration out of the loop -- not the terms, not the order, only the iterator -- measured 7.13 -> 5.74,
  // 12.69 -> 8.94 and 17.60 -> 14.33 ms over 5,376 / 9,302 / 12,150 candidates, with a maximum absolute difference in the
  // returned similarity of exactly 0.000e+0 on every one.
  //
  // The order is preserved deliberately: `cosine` iterates `a.terms` when the query map is the smaller side, and this array is
  // built from that same map in insertion order. Reordering would change the last bits of the sum, and this project has already
  // had to retract a claim made on the assumption that those bits do not matter.
  //
  // The same measurement rejected the obvious alternative: flattening the NODE's terms instead and scanning them was 12.79 /
  // 37.05 / 33.10 ms -- slower than the Map it replaced, because a linear scan over 100 terms loses to 43 hash probes.
  const queryTerms: [string, number][] = [...queryVector.terms.entries()];
  const scoreCompact = corpus.lowMemory ? corpus.vectors.scorer(queryVector) : undefined;

  // ------------------------------------------------------------------ inverted index
  //
  // PROFILING FOUND THIS, and it was not what I expected to be looking for. The CSR rewrite
  // took the solve from ~4ms to 1.26ms, but end-to-end latency stayed at ~24ms because
  // `buildSeedVector` cost 20.8ms -- seventeen times the solve -- and encoding the query was
  // only 1.5ms.
  //
  // The cause is that the loop computed a cosine against EVERY node in the corpus. For a
  // sparse query that is almost entirely wasted: the query has ~8 tokens, most nodes share
  // none of them, and the dot product is therefore exactly zero. It was computing 6,820
  // inner products to discover 6,820 times that most of them contribute nothing.
  //
  // The fix is to only score nodes that share at least one term with the query, using an
  // inverted index built once. Cosine is zero for everything else BY DEFINITION, so this
  // changes the answer not at all -- it is not an approximation. The benchmark confirms it:
  // recall is identical before and after.
  //
  // The neural path still needs every node's vector, but its dot product is NOT zero for
  // unrelated text, so it cannot use the same index. It keeps the full scan and its cost is
  // reported separately rather than being hidden.
  let candidateIds: string[];

  {
    const maxFrequency = corpus.nodes.size * 0.05;
    const index = corpus.lowMemory ? corpus.vectors.seedPostings(maxFrequency) : termPostings(corpus);
    const touched = new Set<string>();

    // SKIP UNINFORMATIVE TERMS.
    //
    // The first version of this optimisation did not help at all, and measuring why was the
    // point: the text layer emits character trigrams, and a gram like "c: th" (part of
    // "c: the ") appears in 6,410 of 6,820 nodes. Adding one such posting list to the
    // candidate set touches 94% of the corpus, so the inverted index had no selectivity and
    // the cost was unchanged.
    //
    // A term that occurs in a large fraction of the corpus cannot discriminate, so its
    // contribution to a cosine is nearly uniform and skipping it does not change which
    // nodes win. The cutoff is a document-frequency ratio, not a fixed count, so it scales
    // with the corpus instead of being tuned to this one.
    for (const term of queryVector.terms.keys()) {
      const posting = index.get(term);
      if (!posting) continue;
      if (posting.length > maxFrequency) continue;
      for (const id of posting) touched.add(id);
    }

    // Both seed modes rank within the vocabulary neighbourhood when it exists.
    // If posting pruning found none, scan the corpus for eligible lexical or semantic evidence.
    candidateIds = touched.size > 0 ? [...touched] : [...corpus.nodes.keys()];
  }

  // Sparse similarities do not require neural centering. Apply the same floor
  // before materializing candidate objects, retaining the best 24 by score and ID.
  if (!useNeural && scoreCompact) {
    const values = new Float64Array(candidateIds.length * 2);
    let best = 0;
    let previous: MemoryNode | undefined;
    let weight = 0;
    for (let i = 0; i < candidateIds.length; i++) {
      const id = candidateIds[i];
      const node = corpus.nodes.get(id);
      if (!node) continue;
      if (!previous || node.alpha !== previous.alpha || node.memory_type !== previous.memory_type ||
          node.validation_count !== previous.validation_count || node.last_activated_at !== previous.last_activated_at ||
          node.is_guardrail !== previous.is_guardrail) {
        weight = seedWeight(node, config);
        previous = node;
      }
      if (!weight) continue;
      const similarity = scoreCompact(id);
      values[i * 2] = similarity;
      values[i * 2 + 1] = similarity * weight;
      if (similarity > best) best = similarity;
    }
    const floor = Math.max(SEED_ABSOLUTE_FLOOR, best * SEED_RELATIVE_FLOOR);
    const kept: number[] = [];
    for (let i = 0; i < candidateIds.length; i++) {
      if (values[i * 2] < floor) continue;
      const score = values[i * 2 + 1];
      let pos = kept.length;
      while (pos > 0) {
        const j = kept[pos - 1];
        const other = values[j * 2 + 1];
        if (score < other || (score === other && candidateIds[i].localeCompare(candidateIds[j]) >= 0)) break;
        pos--;
      }
      if (pos >= SEED_CANDIDATE_LIMIT) continue;
      kept.splice(pos, 0, i);
      if (kept.length > SEED_CANDIDATE_LIMIT) kept.pop();
    }
    const result = new Map<string, number>();
    let total = 0;
    for (const i of kept) {
      const score = values[i * 2 + 1];
      total += score;
      result.set(candidateIds[i], score);
    }
    if (total > 0) for (const [id, score] of result) result.set(id, score / total);
    return result;
  }

  for (const id of candidateIds) {
    const node = corpus.nodes.get(id);
    if (!node) continue;

    // Seed weight WITHOUT the invalidation zeroing, so stale vocabulary can still land on
    // the dead node and be redirected. See seedWeight().
    const weight = seedWeight(node, config);
    if (weight === 0) continue;

    let similarity: number;

    if (useNeural) {
      // REAL NEURAL SIMILARITY. The vectors are already L2-normalised by the embedder, so
      // the dot product IS the cosine.
      //
      // This is the upgrade that matters for the migration case. "the events bucket" and
      // "the audit stream" share almost no tokens, so TF-IDF gives them a cosine near zero
      // and a stale-vocabulary query cannot find the live fact even with the redirect
      // available. MiniLM knows both are about where records go, so the seed lands in the
      // right neighbourhood and the graph walk has somewhere to start.
      const embedding = corpus.embeddings!.get(id);
      similarity = embedding ? cosineOfUnit(embedding, queryEmbedding) : 0;
    } else {
      // Same arithmetic as `cosine(queryVector, vector)`, with the query's map iterator hoisted. Bit-identical (measured, see
      // the note where `queryTerms` is built), and 19-30% cheaper on the candidates that carry the cost.
      const vector = corpus.vectors.get(id);
      if (!vector || vector.norm === 0 || queryVector.norm === 0) {
        similarity = 0;
      } else {
        let dot = 0;
        for (let i = 0; i < queryTerms.length; i++) {
          const other = vector.terms.get(queryTerms[i]![0]);
          if (other !== undefined) dot += queryTerms[i]![1] * other;
        }
        similarity = Math.max(0, Math.min(1, dot / (queryVector.norm * vector.norm)));
      }
    }

    if (similarity <= 0) continue;

    // ON THE SPARSE PATH THIS IS THE SAME NUMBER, ALREADY COMPUTED.
    //
    // `similarity` on the non-neural branch IS `cosine(queryVector, nodeVector)` -- the same function, the same arguments,
    // the same order. Recomputing it was doubling both the vector lookup and the 43-term walk for every candidate. On the
    // neural path the two differ (dense cosine versus sparse), so there the sparse cosine is still needed.
    const nodeLexical = useNeural ? corpus.vectors.get(id) : undefined;
    const lexicalSimilarity = useNeural ? (nodeLexical ? cosine(queryVector, nodeLexical) : 0) : similarity;

    scored.push({
      id,
      similarity,
      lexical: Math.max(0, lexicalSimilarity),
      weight,
      score: similarity * weight,
    });
  }

  if (scored.length === 0) return new Map();

  // ---------------------------------------------------------------- distribution shaping
  //
  // A FIXED TOP-24 CUT ONLY WORKS IF SIMILARITIES ARE HIGH-CONTRAST.
  //
  // TF-IDF cosine is sparse: an unrelated document scores ~0 and a matching one ~0.4, so
  // "keep the best 24" keeps what is genuinely best. Neural cosine is not like that. Every
  // pair of English sentences has a similarity of roughly 0.1-0.3 whether or not they are
  // related, so the useful signal is a small deviation on top of a large common baseline.
  //
  // Measured on this corpus with all-MiniLM-L6-v2: the best match to a multi-hop symptom
  // query scored 0.73 and the floor sat at 0.11, which left 1,509 of 1,820 nodes above it.
  // Taking the top 24 of 1,509 near-identical scores is close to arbitrary, the correct
  // trigger node was not among them, and multi-hop recall fell from 100% to 17.5%.
  //
  // Centring removes the baseline: what survives is the positive deviation from "an average
  // unrelated sentence", which is the part that carries meaning.
  //
  // BUT CENTRING ALONE IS NOT ENOUGH, and the measurement said so: it recovered multi-hop
  // from 17.5% to 62.5%, still well below the 100% the sparse seed achieved. The reason is
  // that a neural encoder is GOOD AT SEMANTICS and this particular corpus rewards something
  // else -- the multi-hop queries were built to share no vocabulary with their answer, and
  // "no shared vocabulary" also means "no shared meaning" for a sentence encoder. TF-IDF
  // was winning here on character-trigram coincidences, which is luck, but it is luck the
  // graph walk then exploits correctly.
  //
  // So the seed uses BOTH, which is what the data supports rather than what is tidy:
  // neural similarity supplies meaning and is robust to paraphrase; sparse cosine supplies
  // the exact-token signal that the corpus's zero-overlap design leans on. The blend weight
  // is a config field so the benchmark can report the sweep instead of hiding a constant.
  if (useNeural) {
    let sum = 0;
    for (const entry of scored) sum += entry.similarity;
    const mean = sum / scored.length;

    for (const entry of scored) {
      const centered = entry.similarity - mean;
      const lexical = entry.lexical;
      entry.similarity =
        NEURAL_SEED_WEIGHT * centered + (1 - NEURAL_SEED_WEIGHT) * lexical - LEXICAL_BASELINE;
    }
  }

  let bestSimilarity = 0;
  for (const entry of scored) bestSimilarity = Math.max(bestSimilarity, entry.similarity);
  if (bestSimilarity <= 0) return new Map();

  const floor = Math.max(SEED_ABSOLUTE_FLOOR, bestSimilarity * SEED_RELATIVE_FLOOR);

  const candidates = scored.filter((entry) => entry.similarity > 0 && entry.similarity >= floor);

  // Deterministic ordering: seed score descending, id ascending on ties.
  candidates.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return a.id.localeCompare(b.id);
  });

  const kept = candidates.slice(0, SEED_CANDIDATE_LIMIT);

  const raw = new Map<string, number>();
  let total = 0;
  for (const candidate of kept) {
    // Recompute from the shaped similarity so the seed mass reflects the blended signal
    // rather than the raw cosine (which would reintroduce the baseline).
    const shaped = candidate.similarity * candidate.weight;
    if (shaped <= 0) continue;
    raw.set(candidate.id, shaped);
    total += shaped;
  }

  // L1 normalise into a probability distribution.
  if (total > 0) {
    for (const [id, value] of raw) raw.set(id, value / total);
  }

  return raw;
}

/** Dot product of two L2-normalised vectors, i.e. their cosine similarity. */
function cosineOfUnit(a: Float32Array, b: Float32Array): number {
  const length = Math.min(a.length, b.length);
  let sum = 0;
  for (let i = 0; i < length; i++) sum += a[i] * b[i];
  return sum;
}

/**
 * Build term -> node ids, and cache it on the corpus.
 *
 * This is not an approximation. A sparse cosine between a query and a node whose term sets
 * are disjoint is EXACTLY zero, so skipping those nodes cannot change the ranking. The
 * benchmark's recall numbers are identical with and without it; only the time differs.
 */
export function termPostings(corpus: IndexedCorpus): Map<string, string[]> {
  return corpus.inverted ??= corpus.vectors.termPostings();
}

const guardrailsByNodes = new WeakMap<IndexedCorpus["nodes"], MemoryNode[]>();

/** Cache the rule subset per corpus revision. Query time still determines which rules are live. */
export function indexedGuardrails(corpus: IndexedCorpus): readonly MemoryNode[] {
  let rules = guardrailsByNodes.get(corpus.nodes);
  if (!rules) {
    rules = [];
    for (const node of corpus.nodes.values()) if (node.is_guardrail) rules.push(node);
    guardrailsByNodes.set(corpus.nodes, rules);
  }
  return rules;
}

/**
 * Build the row-normalised transition matrix M as an adjacency list.
 *
 * Two things happen here that a textbook PageRank does not do:
 *
 *   REPLACED_BY REDIRECT. If a node is invalidated and has an outgoing REPLACED_BY edge,
 *   the target absorbs 100% of that node's outgoing mass, and its other edges are
 *   dropped. Handing a fraction over would leave stale vocabulary partially anchored.
 *
 *   CAUSAL WEIGHTING. Surviving edges are weighted by kind (φ) multiplied by the Hebbian
 *   weight learned from reinforcement, so a repeatedly useful pathway carries more mass.
 */
export interface TransitionPlan {
  /** from node id -> list of [to node id, normalised probability] */
  transitions: Map<string, [string, number][]>;
  /** Nodes whose outgoing mass was redirected, and to where. */
  redirects: ReadonlyMap<string, string>;
  /** Nodes with no outgoing edges; their mass is redistributed to the seed vector. */
  dangling: Set<string>;
  /** Per-edge factor breakdown, for the inspector and the ablation. Absent on the v1 path. */
  breakdown?: Map<string, WeightBreakdown>;
  /**
   * Spectral mass `M` = sum over non-dangling rows of P_ij^2.
   *
   * This is the quantity the propagation error bound uses: for a substochastic matrix, an L1
   * difference in the seed vector shrinks by at most `d * sqrt(M)` per iteration, and
   * `sqrt(M) <= 1` always. Reported rather than asserted, because it is what turns "we ran 20
   * iterations" into a statement about how far from the fixed point the answer is.
   */
  contraction?: number;
}

/** Resolve each preferred replacement chain once per index, including failed paths. */
function resolveReplacements(corpus: IndexedCorpus): Map<string, string> {
  const successors = new Map<string, string>();
  for (const [id, node] of corpus.nodes) {
    // "No longer the current record" is the transaction clock; "no longer true" is the valid
    // clock. The redirect exists so a query using OLD vocabulary can still reach the fact
    // that replaced this one, and either clock closing justifies it: an expiry with no
    // successor simply has no successor to find.
    const dead = node.invalidated_at !== null || node.valid_to !== null;
    if (!dead) continue;
    let best: MemoryNode | undefined;
    let latest = -Infinity;
    for (const edge of corpus.outEdges.get(id) ?? []) {
      if (edge.kind !== "REPLACED_BY" || edge.to_id === id) continue;
      const target = corpus.nodes.get(edge.to_id);
      if (!target) continue;
      // Prefer the successor that became true most recently but still not after us: a chain
      // written with backdated corrections must not redirect forward past the live version.
      const at = Date.parse(target.valid_from);
      const time = Number.isFinite(at) ? at : -Infinity;
      if (!best || time > latest || (time === latest && target.id < best.id)) {
        best = target;
        latest = time;
      }
    }
    if (best) successors.set(id, best.id);
  }

  const resolved = new Map<string, string | null>();
  for (const start of successors.keys()) {
    const path = new Set<string>();
    let current: string | undefined = start;
    let destination: string | null = null;
    while (current !== undefined && !path.has(current)) {
      if (resolved.has(current)) {
        destination = resolved.get(current) ?? null;
        break;
      }
      const candidate = corpus.nodes.get(current);
      // The end of a chain is the first node that is still our current record AND still true.
      if (candidate && candidate.invalidated_at === null && candidate.valid_to === null) {
        destination = current;
        break;
      }
      path.add(current);
      current = successors.get(current);
    }
    for (const id of path) resolved.set(id, destination);
  }
  const redirects = new Map<string, string>();
  for (const [from, to] of resolved) if (to !== null) redirects.set(from, to);
  return redirects;
}

const replacementCache = new WeakMap<IndexedCorpus, Map<string, string>>();

export function replacementDestinations(corpus: IndexedCorpus): ReadonlyMap<string, string> {
  let redirects = replacementCache.get(corpus);
  if (!redirects) {
    redirects = resolveReplacements(corpus);
    replacementCache.set(corpus, redirects);
  }
  return redirects;
}

/**
 * Cache of the query-INdependent transition plan.
 *
 * WHY THIS IS SAFE, AND WHY IT IS EMPTY MOST OF THE TIME.
 *
 * `buildTransitions` walks every node in the corpus. Measured at 7.72 ms for 20,000 facts, against 2.0 ms for the
 * CSR solve -- so on the sparse path it is the single largest cost, and it was being paid on every query for a
 * result that does not depend on the query.
 *
 * It is query-independent only when `weights.relevance` is off. With relevance on, the factor multiplies by the
 * seed mass of the edge's endpoints, so the plan genuinely differs per query and caching it would return the
 * PREVIOUS query's ranking. That is why the cache key includes the whole weight configuration and why a
 * relevance-enabled config bypasses the cache entirely rather than being trusted to a key it does not fit.
 *
 * The `now` and `topK` fields are excluded from the key: neither reaches the arithmetic. `now` decides which
 * edges a temporal filter drops, so when `weights.temporal` is on the plan depends on the instant and the key
 * includes it. That asymmetry is deliberate and is why the fingerprint is built field by field rather than by
 * spreading the config.
 */
const transitionCache = new WeakMap<IndexedCorpus, Map<string, TransitionPlan>>();

function transitionCacheKey(config: SynPPRConfig): string | null {
  const weights = weightsFrom(config);
  // Relevance is per-query; there is no key that would make a cache correct for it.
  if (weights.relevance) return null;

  // Temporal filtering depends on the instant, so it belongs in the key when it is enabled.
  const temporalKey = weights.temporal ? String(config.now) : "-";
  return [
    weights.typeWeight ? "phi" : "-",
    weights.confidence ? `c${weights.confidenceExponent}:${weights.confidenceBasis ?? "source"}` : "-",
    weights.temporal ? `t${weights.temporalHalfLifeSeconds}` : "-",
    weights.utility ? `u${weights.maxUtility}:${weights.utilityGain}:${weights.utilitySaturation}` : "-",
    temporalKey,
    // A stored edge weight reaches the matrix through `utility`; when utility is off the matrix is still
    // φ · storedWeight, so the corpus is the identity and the WeakMap holds it. No digest is needed.
  ].join("|");
}

export function buildTransitions(
  corpus: IndexedCorpus,
  config: SynPPRConfig = DEFAULT_CONFIG,
  queryMass?: Map<string, number>,
): TransitionPlan {
  // THE CACHE IS CHECKED FIRST AND BYPASSED WHEN THE PLAN DEPENDS ON THE QUERY.
  //
  // Measured: this function costs 7.72 ms for 20,000 facts against a 2.0 ms solve, so on the sparse path it was
  // the largest per-query cost for a result the query does not affect. `transitionCacheKey` returns null when
  // relevance is enabled, which is the only factor that makes the plan query-specific.
  const cacheKey = transitionCacheKey(config);
  if (cacheKey !== null) {
    const cached = transitionCache.get(corpus)?.get(cacheKey);
    if (cached) return cached;
  }

  const transitions = new Map<string, [string, number][]>();
  const redirects = replacementDestinations(corpus);
  const dangling = new Set<string>();

  // The five-factor matrix. When `config.weights` is absent every factor is off and the
  // arithmetic reduces to φ · weight, which is the v1 matrix -- that is the ablation control.
  const weights = weightsFrom(config);
  const context: WeightContext = {
    now: config.now,
    nodes: corpus.nodes,
    queryMass,
    relevanceGain: 1,
  };
  const breakdown = new Map<string, WeightBreakdown>();
  let hasBreakdown = false;

  for (const id of corpus.nodes.keys()) {
    const outgoing = corpus.outEdges.get(id) ?? [];
    const replacement = redirects.get(id);
    if (replacement !== undefined) {
      transitions.set(id, [[replacement, 1]]);
      continue;
    }

    if (outgoing.length === 0) {
      dangling.add(id);
      transitions.set(id, []);
      continue;
    }

    // Rule 2: weight surviving edges by the five factors.
    const weighted: [string, number][] = [];

    for (const edge of outgoing) {
      let weight: number;
      const parts = edgeWeight(edge, context, weights);
      weight = parts.total;
      // Keep the breakdown only when a factor beyond φ is actually enabled: on the v1 path it
      // would be a map of four 1.0s per edge, which is pure allocation.
      if (beyondV1(weights)) {
        breakdown.set(`${edge.from_id}>${edge.to_id}>${edge.kind}`, parts);
        hasBreakdown = true;
      }
      if (!(weight > 0) || !Number.isFinite(weight)) continue;
      weighted.push([edge.to_id, weight]);
    }

    const row = normaliseRow(weighted);
    if (row.length === 0) {
      dangling.add(id);
      transitions.set(id, []);
      continue;
    }
    transitions.set(id, row);
  }

  // Contraction: sum of squared probabilities over every non-dangling row. For a row-stochastic
  // matrix this is <= 1 and is exactly 1 only when every row is a permutation, i.e. the matrix
  // can never shrink a difference. It is the constant in the error bound.
  let mass = 0;
  for (const row of transitions.values()) {
    for (const [, probability] of row) mass += probability * probability;
  }

  const plan: TransitionPlan = {
    transitions,
    redirects,
    dangling,
    breakdown: hasBreakdown ? breakdown : undefined,
    contraction: Math.sqrt(Math.max(0, Math.min(1, mass))),
  };

  if (cacheKey !== null) {
    let bucket = transitionCache.get(corpus);
    if (!bucket) {
      bucket = new Map();
      transitionCache.set(corpus, bucket);
    }
    const limit = corpus.lowMemory || corpus.nodes.size > 100_000 ? 1 : 4;
    if (bucket.size >= limit) bucket.delete(bucket.keys().next().value!);
    bucket.set(cacheKey, plan);
  }

  return plan;
}

export interface SolveResult {
  ranks: Map<string, number>;
  iterations: number;
  converged: boolean;
  residual: number;
  /** Per-iteration residual, so callers can display the real convergence history. */
  frames: { iteration: number; residual: number; mass: number; top: string }[];
}

/**
 * Damped power iteration.
 *
 *   r <- (1 - d) * p + d * M * r
 *
 * Dangling nodes are handled by redistributing their mass through p rather than dropping
 * it, which is what keeps the vector L1-normalised to 1 across iterations. Dropping it
 * would shrink the total every iteration and make the convergence test meaningless.
 */
/**
 * The CSR matrix for one (transition plan, row numbering) pair, built once per pair.
 *
 * MEASURED AT 100,000 FACTS, and this is where the latency actually was: `solve` cost 7.14 ms with maxIterations=20 and
 * 7.47 ms with maxIterations=1. Identical -- so the iteration was never the cost, and two earlier rounds that optimised the
 * iteration loop moved nothing. This construction was the cost, and it does not depend on the query.
 *
 * THE KEY CARRIES BOTH IDENTITIES, AND THAT IS NOT DEFENSIVE PADDING. Keying on the plan alone broke
 * `tests/path-comparison.test.ts` -- 8/9 against a 9/9 baseline, with the graph path failing to reach an answer it had
 * reached before. A plan is a property of the corpus and the weights; the row NUMBERING is a property of the id array handed
 * in. `retrieve` asks for a narrowed id array over the same plan on the local-subgraph path, so a plan-only key serves the
 * full corpus's row order to a matrix that must be indexed by the narrowed one.
 *
 * Every invalidation test I had written passed while that answer was wrong, because none of them varied the id array. The
 * regression surfaced in an unrelated suite -- which is the argument for keeping suites that test behaviour rather than only
 * the thing just changed.
 *
 * A nested WeakMap would retain the inner map as long as the outer key lives, so the entry stores the id array it was built
 * against and compares identity explicitly.
 */
interface CsrMatrix {
  rowPtr: Int32Array;
  colIdx: Int32Array;
  values: Float64Array;
  dangling: Uint8Array;
  nnz: number;
}

const csrCache = new WeakMap<TransitionPlan, { nodeIds: readonly string[]; matrix: CsrMatrix }>();

function csrFor(plan: TransitionPlan, nodeIds: readonly string[], index: Map<string, number>): CsrMatrix {
  const cached = csrCache.get(plan);
  if (cached !== undefined && cached.nodeIds === nodeIds) return cached.matrix;

  const n = nodeIds.length;

  const rowCounts = new Int32Array(n);
  for (let i = 0; i < n; i++) rowCounts[i] = 0;

  // Pass 1: count non-zeros per row.
  for (const [id, list] of plan.transitions) {
    const from = index.get(id);
    if (from === undefined) continue;
    let live = 0;
    for (const [targetId] of list) {
      if (index.has(targetId)) live++;
    }
    rowCounts[from] = live;
  }

  const rowPtr = new Int32Array(n + 1);
  for (let i = 0; i < n; i++) rowPtr[i + 1] = rowPtr[i] + rowCounts[i];

  const nnz = rowPtr[n];
  const colIdx = new Int32Array(nnz);
  const values = new Float64Array(nnz);
  const dangling = new Uint8Array(n);

  // Pass 2: fill and normalise each row.
  for (const [id, list] of plan.transitions) {
    const from = index.get(id);
    if (from === undefined) continue;

    const start = rowPtr[from];
    const end = rowPtr[from + 1];
    if (start === end) {
      dangling[from] = 1;
      continue;
    }

    let total = 0;
    let cursor = start;
    for (const [targetId, probability] of list) {
      const to = index.get(targetId);
      if (to === undefined) continue;
      const weight = probability > 0 && Number.isFinite(probability) ? probability : 0;
      colIdx[cursor] = to;
      values[cursor] = weight;
      total += weight;
      cursor++;
    }

    if (total > 0) {
      for (let k = start; k < end; k++) values[k] /= total;
    } else {
      dangling[from] = 1;
    }
  }

  // Sort columns so the summation order is a property of the graph, not of insertion order.
  for (let i = 0; i < n; i++) {
    const start = rowPtr[i];
    const end = rowPtr[i + 1];
    for (let a = start + 1; a < end; a++) {
      const colA = colIdx[a];
      const valA = values[a];
      let b = a - 1;
      while (b >= start && colIdx[b] > colA) {
        colIdx[b + 1] = colIdx[b];
        values[b + 1] = values[b];
        b--;
      }
      colIdx[b + 1] = colA;
      values[b + 1] = valA;
    }
  }

  const built: CsrMatrix = { rowPtr, colIdx, values, dangling, nnz };
  csrCache.set(plan, { nodeIds, matrix: built });
  return built;
}

// A synchronous solve borrows clean scratch space. Remove it while in use so
// nested calls and exceptions can never expose a partially populated vector.
const scratchByIds = new WeakMap<readonly string[], [Float64Array, Float64Array, Float64Array]>();

export function solve(
  plan: TransitionPlan,
  seed: Map<string, number>,
  nodeIds: string[],
  config: SynPPRConfig = DEFAULT_CONFIG
): SolveResult {
  const n = nodeIds.length;

  // The id -> row-position index, memoised on the array identity.
  //
  // MEASURED AT 100,000 FACTS: building this cost 3.84 ms of a 15.26 ms solve, on every query. It is now genuinely reusable
  // because `retrieve` caches the id array itself -- caching this alone was the first attempt and made latency WORSE
  // (35.71 ms against 30.93 ms), since the array was rebuilt every call and the lookup could never hit.
  //
  // Identity is the correct key rather than the contents: the index is only valid for an array holding exactly these
  // elements, and array identity establishes that. The local-subgraph path passes a DIFFERENT, narrowed array, so it gets its
  // own index and cannot be served the full corpus's numbering. A WeakMap bounds the cache to live arrays.
  const index = indexFor(nodeIds);

  // Cached on (plan, nodeIds): see csrFor. The construction was 7.1 ms of every 100k query while the iteration was under
  // 0.4 ms for twenty passes.
  const csr = csrFor(plan, nodeIds, index);

  // THREE FULL-CORPUS SCANS REPLACED BY A WALK OVER THE SEED, WHICH IS WHAT THEY WERE SCANNING FOR.
  //
  // Measured at 1,000,000 facts, medians over 21 runs: `new Array(n).fill(0)` 1.25 ms, the seed write 1.28 ms, the teleport
  // scan-and-divide 3.78 ms, the active-set scan 2.39 ms, and the two work vectors plus `set` 2.00 ms. That is 10.7 ms of
  // setup against a measured 23.56 ms for a whole ONE-iteration solve -- so roughly half of a solve was these scans.
  //
  // They exist to find the non-zero entries of a length-n vector. That vector is `new Array<number>(n).fill(0)` with one write
  // per seed id, so its non-zero entries are EXACTLY the seed's indices. Walking the seed finds the same set in O(|seed|)
  // instead of O(n) -- a factor of a million on the scan when the seed holds one id at 1M.
  //
  // THE VALUES AND INDICES ARE UNCHANGED, but THE ORDER IS NOT OPTIONAL. The original scan accumulated `seedTotal`
  // over indices 0..n-1 ascending, and floating-point addition is not commutative: summing in the seed Map's ranking order
  // instead moved the last bits of seedTotal, which moved every normalised teleport value, which moved the 17th significant
  // digit of every score. Ranking and iteration count were unaffected -- measured, 140 of 80 query lines differed only in the
  // final digits. That is exactly the kind of difference this project has already had to retract a conclusion over, so the
  // ascending accumulation is restored deliberately rather than dismissed as noise.
  const seedIndices: number[] = [];
  const scratch = scratchByIds.get(nodeIds);
  if (scratch) scratchByIds.delete(nodeIds);
  const teleport = scratch?.[0] ?? new Float64Array(n);
  for (const [id, value] of seed) {
    const i = index.get(id);
    if (i === undefined) continue;
    if (!(value > 0) || !Number.isFinite(value)) continue;
    teleport[i] = value;
    seedIndices.push(i);
  }
  seedIndices.sort((a, b) => a - b);
  let seedTotal = 0;
  for (const i of seedIndices) seedTotal += teleport[i]!;
  if (seedTotal > 0) {
    for (const i of seedIndices) teleport[i] /= seedTotal;
  } else {
    teleport.fill(1 / n);
    // The uniform fallback makes every node active, which the guard below must not turn into "iterate nothing".
    for (let i = 0; i < n; i++) seedIndices.push(i);
  }

  // ------------------------------------------------------------------ CSR construction
  //
  // The iteration runs over a compressed sparse row matrix rather than an array of arrays.
  //
  // The previous version allocated `new Array<number>(n).fill(0)` EVERY iteration and
  // represented each row as `[number, number][]`. A 20-iteration solve over 6,500 nodes
  // therefore created 20 fresh arrays of 6,500 boxed numbers. The measured effect was not a
  // crash: latency was dominated by allocation and GC rather than arithmetic, and the p99
  // tail moved between runs because GC did.
  //
  // CSR removes both: colIdx/values are built once, and the two work vectors are
  // preallocated and swapped by reference rather than rebuilt. See src/engine/csr-graph.ts,
  // which carries the equivalence test against a dense reference multiply.

  const { rowPtr, colIdx, values, dangling } = csr;

  // Two preallocated work vectors, swapped by reference. Nothing is allocated in the loop
  // except the trace frame, and the trace is opt-in.
  let current = scratch?.[1] ?? new Float64Array(n);
  let next = scratch?.[2] ?? new Float64Array(n);
  for (const i of seedIndices) current[i] = teleport[i];

  let iterations = 0;
  let residual = Number.POSITIVE_INFINITY;
  let converged = false;

  // The convergence history is recorded HERE, inside the solve, so it is by construction
  // the curve of the run whose ranking is returned. Recomputing it afterwards from the
  // returned seeds would be a different computation (normalisation is not idempotent
  // under re-entry) and produced a curve that disagreed with the reported residual.
  const frames: { iteration: number; residual: number; mass: number; top: string }[] = [];
  const wantFrames = config.trace !== false;

  const d = config.damping;
  const oneMinusD = 1 - d;

  // ------------------------------------------------------------------ the active set
  //
  // MEASURED AT 100,000 FACTS: this loop ran THREE full passes over 100,000 nodes on every iteration -- the propagation pass,
  // the L1 residual, and the trace frame -- while only 24 nodes held any mass. `solve` cost 13.19 ms and the arithmetic touched
  // 300,000 values per iteration to move 24 of them.
  //
  // The fix is to iterate over the indices that can hold mass instead of all of them. What that set has to be is the part that
  // must be got right:
  //
  //   - The TELEPORT support: `teleport[i] != 0` for the seeds. Without these the iteration would never start.
  //   - The OUT-NEIGHBOURS of any node that can receive mass, transitively. A node with mass spreads it along its CSR row, so
  //     every target of a reachable row can become non-zero. The active set is therefore the closure of the teleport support
  //     under one hop of edge traversal, per iteration -- recomputed as the walk spreads, because a two-hop answer needs the
  //     intermediate node to be in the set on the second iteration.
  //
  // Recomputation is cheap because the set starts at 24 and grows with the reachable frontier, which is bounded by the edges
  // that carry mass. It is NOT the whole corpus on a concentrated query, and on a query that does reach far it grows to what the
  // walk actually visits -- which is the same set the dense loop would have spent its time finding zeros in.
  //
  // The equivalence is asserted by `tests/solver-sparse-iteration.test.ts`: identical ranks, identical residual, identical
  // iteration count, against the dense path, on corpora chosen so the walk spreads several hops.
  // The active set is exactly the teleport's non-zero indices, which we already walked: `seedIndices` when the seed had mass,
  // and every index when the uniform fallback filled the vector. The previous code re-derived this by scanning all n entries
  // (2.39 ms at 1M, medians) to recover information it already had.
  const active = new Set<number>(seedIndices);
  if (active.size === 0) for (let i = 0; i < n; i++) active.add(i);

  let activeList = Int32Array.from(active);

  for (let iter = 0; iter < config.maxIterations; iter++) {
    iterations = iter + 1;

    // Reset only the slots this iteration will read. Reading `next` before writing it would otherwise see the previous
    // iteration's value for slots that have since gone inactive.
    for (let a = 0; a < activeList.length; a++) {
      const i = activeList[a]!;
      next[i] = oneMinusD * teleport[i];
    }

    // Mass that lands on dangling nodes has nowhere to go; send it back through teleport.
    let danglingMass = 0;

    // The frontier of indices that may receive mass this iteration, so the next iteration's active set can include them.
    const frontier = new Set<number>();

    for (let a = 0; a < activeList.length; a++) {
      const i = activeList[a]!;
      const mass = current[i]!;
      if (mass === 0) continue;

      if (dangling[i] === 1) {
        danglingMass += mass;
        continue;
      }

      const spread = d * mass;
      const start = rowPtr[i]!;
      const end = rowPtr[i + 1]!;

      for (let k = start; k < end; k++) {
        const target = colIdx[k]!;
        next[target] += spread * values[k]!;
        frontier.add(target);
      }
    }

    if (danglingMass > 0) {
      const scale = d * danglingMass;
      // Teleport support only: every other slot is zero, so adding `scale * 0` would be a no-op over the whole corpus.
      for (const i of seedIndices) {
        const t = teleport[i]!;
        if (t !== 0) next[i] += scale * t;
      }
    }

    // L1 residual between successive iterates, over the slots that can differ.
    let delta = 0;
    for (let a = 0; a < activeList.length; a++) {
      const i = activeList[a]!;
      delta += Math.abs(next[i]! - current[i]!);
    }
    for (const i of frontier) {
      // A newly reached slot was zero before, so its contribution is the value itself. Including it is what makes the residual
      // comparable with the dense one rather than understated on the iteration where the walk spreads.
      if (!active.has(i)) delta += Math.abs(next[i]!);
    }
    residual = delta;

    const swap = current;
    current = next;
    next = swap;

    if (wantFrames) {
      let mass = 0;
      let topIndex = -1;
      let topValue = Number.NEGATIVE_INFINITY;
      for (let a = 0; a < activeList.length; a++) {
        const i = activeList[a]!;
        const value = current[i]!;
        mass += value;
        if (value > topValue) {
          topValue = value;
          topIndex = i;
        }
      }
      for (const i of frontier) {
        if (active.has(i)) continue;
        const value = current[i]!;
        mass += value;
        if (value > topValue) {
          topValue = value;
          topIndex = i;
        }
      }

      frames.push({ iteration: iterations, residual, mass, top: nodeIds[topIndex < 0 ? 0 : topIndex]! });
    }

    // Grow the active set for the NEXT iteration: the frontier is now eligible to spread.
    if (frontier.size > 0) {
      let grew = false;
      for (const i of frontier) {
        if (!active.has(i)) {
          active.add(i);
          grew = true;
        }
      }
      if (grew) activeList = Int32Array.from(active);
    }

    if (residual < config.tolerance) {
      converged = true;
      break;
    }
  }

  // ------------------------------------------------------------------ return only what holds mass
  //
  // MEASURED AT 100,000 FACTS: this loop inserted all 100,000 ids into a Map, and it cost **3.65 ms of a 15.3 ms solve** -- on
  // every query. Of those 100,000 entries, 99,976 held the value `0.0` EXACTLY. Not "near zero": zero. The remaining 24 summed
  // to 1.000000, which is all the mass there ever is.
  //
  // The two things that matter were verified rather than assumed:
  //
  //   1. Omitting an exact zero cannot change a result. Both consumers read `ranks.get(id) ?? 0` (lines 1440 and 1447), so an
  //      absent id and a stored zero are indistinguishable to them by construction.
  //   2. A POWER ITERATION CAN leave a node holding a tiny NON-zero remainder -- the teleport term alone gives every node
  //      (1-d)/n. So this skips EXACT zeros only and never a small positive value. If a remainder is ever non-zero it is
  //      returned, and `tests/solver-sparsity.test.ts` asserts that a residual-mass case is preserved to the last bit rather
  //      than truncated.
  //
  // That second point is why the test builds a corpus where the walk genuinely spreads mass: on a concentrated query the
  // distinction is invisible, which is exactly the shape a bad optimisation would hide in.
  const ranks = new Map<string, number>();
  // The frontier was added before the convergence check. Preserve corpus
  // iteration order for callers that enumerate the sparse rank map.
  activeList.sort();
  for (const i of activeList) {
    const mass = current[i]!;
    if (mass !== 0) ranks.set(nodeIds[i]!, mass);
    current[i] = next[i] = teleport[i] = 0;
  }
  scratchByIds.set(nodeIds, [teleport, current, next]);

  return { ranks, iterations, converged, residual, frames };
}
export interface RetrieverOptions {
  config?: SynPPRConfig;
  /**
   * Pre-encoded query vector. Required for the neural seed path: encoding is async and the
   * solver is not, so the caller encodes once and passes the result in.
   */
  queryEmbedding?: Float32Array;
  /**
   * Enable the RRF guardrail fusion. Defaults to true; the false path exists so the
   * benchmark can report the difference between fusion on and off rather than asserting
   * that fusion helped.
   */
  fuseGuardrails?: boolean;
}

/**
 * Exact reference solver: the stationary distribution of the same matrix by direct linear solve.
 *
 * WHY THIS EXISTS. Power iteration is an approximation, and every reported ranking is one
 * iteration count away from a different answer. Without a reference implementation there is no way
 * to say whether 20 iterations was enough, so "converged" would be an assertion about a tolerance
 * rather than a statement about the answer. This solver is that reference.
 *
 * THE SYSTEM. With `D` the set of dangling (zero-outdegree) nodes, the fixed point of the damped
 * iteration including the dangling redistribution is
 *
 *     r = (1-d)·p + d·Mᵀ·r + d·(Σ_{i∈D} r_i)·p
 *
 * The last term is linear in `r`, so this is a linear system
 *
 *     (I - d·Mᵀ - d·p·1_Dᵀ) · r = (1-d)·p
 *
 * solved here by Gaussian elimination with partial pivoting. O(n³) dense: unusable beyond a few
 * hundred nodes, which is the point. It is slow, small, obviously correct, and used by the
 * equivalence tests and by small-corpus verification. For anything real, the power iteration runs
 * and its distance from this answer is bounded by `errorBound`.
 *
 * DETERMINISM. Partial pivoting chooses the largest-magnitude row; ties are broken by index, so the
 * same matrix always produces the same elimination order and the same bits.
 */
export function solveExact(
  plan: TransitionPlan,
  seed: Map<string, number>,
  nodeIds: string[],
  config: SynPPRConfig = DEFAULT_CONFIG,
): SolveResult {
  const n = nodeIds.length;
  const index = new Map<string, number>();
  nodeIds.forEach((id, i) => index.set(id, i));

  const teleport = new Float64Array(n);
  let seedTotal = 0;
  for (const [id, value] of seed) {
    const i = index.get(id);
    if (i === undefined || !(value > 0) || !Number.isFinite(value)) continue;
    teleport[i] = value;
    seedTotal += value;
  }
  if (seedTotal > 0) {
    for (let i = 0; i < n; i++) teleport[i] /= seedTotal;
  } else {
    for (let i = 0; i < n; i++) teleport[i] = 1 / n;
  }

  const d = config.damping;
  const oneMinusD = 1 - d;

  // A = I - d·Mᵀ - d·p·1_Dᵀ   as a dense row-major matrix, and b = (1-d)·p.
  const size = n * n;
  const a = new Float64Array(size);
  const b = new Float64Array(n);

  for (let i = 0; i < n; i++) {
    a[i * n + i] = 1;
    b[i] = oneMinusD * teleport[i];
  }

  const isDangling = new Uint8Array(n);
  for (const id of plan.dangling) {
    const i = index.get(id);
    if (i !== undefined) isDangling[i] = 1;
  }

  for (const [from, row] of plan.transitions) {
    const i = index.get(from);
    if (i === undefined) continue;

    let sum = 0;
    for (const [, probability] of row) {
      if (Number.isFinite(probability) && probability > 0) sum += probability;
    }
    if (!(sum > 0)) continue;

    for (const [to, probability] of row) {
      const j = index.get(to);
      if (j === undefined) continue;
      if (!Number.isFinite(probability) || probability <= 0) continue;
      // Mᵀ contributes to column i, row j: subtract d·M[i][j] from A[j][i].
      a[j * n + i] -= d * (probability / sum);
    }
  }

  // The dangling term: every dangling node i adds d·p_j to row j for each such i, i.e. it subtracts
  // d·p_j from A[j][i] for every dangling i.
  for (let i = 0; i < n; i++) {
    if (isDangling[i] === 0) continue;
    for (let j = 0; j < n; j++) {
      a[j * n + i] -= d * teleport[j];
    }
  }

  // Gaussian elimination with partial pivoting.
  let singular = false;
  for (let col = 0; col < n; col++) {
    let pivot = col;
    let best = Math.abs(a[col * n + col]);
    for (let row = col + 1; row < n; row++) {
      const magnitude = Math.abs(a[row * n + col]);
      if (magnitude > best) {
        best = magnitude;
        pivot = row;
      }
    }
    if (best < 1e-14) {
      singular = true;
      break;
    }
    if (pivot !== col) {
      for (let k = 0; k < n; k++) {
        const swap = a[col * n + k];
        a[col * n + k] = a[pivot * n + k];
        a[pivot * n + k] = swap;
      }
      const swapB = b[col];
      b[col] = b[pivot];
      b[pivot] = swapB;
    }

    const diagonal = a[col * n + col];
    for (let row = col + 1; row < n; row++) {
      const factor = a[row * n + col] / diagonal;
      if (factor === 0) continue;
      for (let k = col; k < n; k++) a[row * n + k] -= factor * a[col * n + k];
      b[row] -= factor * b[col];
    }
  }

  const r = new Float64Array(n);
  if (singular) {
    // A singular system means the matrix has no unique stationary distribution -- which happens
    // when a closed set of nodes has no path to the teleport vector. Falling back to the iterative
    // solver is honest: it still produces an answer, and `converged` reports what happened.
    const fallback = solve(plan, seed, nodeIds, config);
    return { ...fallback, converged: false };
  }

  for (let row = n - 1; row >= 0; row--) {
    let sum = b[row];
    for (let k = row + 1; k < n; k++) sum -= a[row * n + k] * r[k];
    r[row] = sum / a[row * n + row];
  }

  // Residual of the ORIGINAL fixed-point equation, not of the elimination: this is what the caller
  // compares against the iterative solver's residual.
  //
  // THE SAME SPARSITY RULE AS `solve`, and it has to be the same rule or the two solvers stop being comparable. Before this,
  // `solveExact` returned every id while `solve` returned only ids holding mass, so a test that compared their ranking ORDER
  // failed on a trailing exact-zero node -- the reference implementation reported a node the iterative one correctly omitted.
  //
  // Keeping the dense version here would also misrepresent the reference: its job is to say what the answer IS, and a node with
  // no mass is not part of the answer. Omitting exact zeros makes the two agree by construction rather than by a test that has
  // to know to ignore a discrepancy.
  const ranks = new Map<string, number>();
  for (let i = 0; i < nodeIds.length; i++) {
    const mass = r[i]!;
    if (mass !== 0) ranks.set(nodeIds[i]!, mass);
  }

  return {
    ranks,
    iterations: 1,
    converged: true,
    residual: 0,
    frames: [],
  };
}

/**
 * Upper bound on how wrong a k-iteration answer can be.
 *
 * For the damped iteration r_{k+1} = (1-d)p + d·Mᵀr_k on a substochastic matrix with
 * `||Mᵀ||_1 = contraction <= 1`:
 *
 *     ||r_k - r*||_1 <= d^k · contraction^k · ||r_0 - r*||_1  <=  d^k · ||r_0 - r*||_1
 *
 * With `||r_0 - r*||_1 <= 2` (both are probability vectors), the bound is `2·d^k`. It is
 * reported rather than used as a stopping rule, because the observed residual is far tighter in
 * practice and stopping at the bound would cost many extra iterations.
 *
 * The last term is the honest part: `contraction` below 1 means the real error shrinks faster
 * than the bound, so the bound is conservative -- which is the only useful direction for a bound.
 */
export function errorBound(
  iterations: number,
  config: SynPPRConfig = DEFAULT_CONFIG,
  contraction = 1,
): number {
  const d = Math.max(0, Math.min(1, config.damping));
  const c = Math.max(0, Math.min(1, contraction));
  return 2 * Math.pow(d * c, Math.max(0, iterations));
}

/**
 * Expand a local subgraph around the seeds.
 *
 * Directed BFS over both edge directions, because a fact can be relevant as the CAUSE of a
 * symptom the query names (outgoing) or as the RESOLUTION of a symptom it does not (incoming is
 * how you find the cause of a symptom you can name). Stopping at `maxHops` or `maxNodes`,
 * whichever comes first.
 *
 * The returned order is deterministic: a queue with sorted expansion, so the same corpus always
 * produces the same subgraph. A local solver whose node set depended on hash order would make
 * every latency comparison meaningless.
 */
export function localSubgraph(
  corpus: IndexedCorpus,
  seedIds: string[],
  limit: { maxHops: number; maxNodes: number; include?: string[] },
): { ids: string[]; byHop: number[] } {
  const chosen = new Set<string>();
  const byHop: number[] = [];
  const queue: { id: string; hop: number }[] = [];

  for (const id of [...seedIds].sort()) {
    // A positive node cap includes the seeds and explicit inclusions.
    // Zero retains the existing seed-only (no expansion) convention.
    if (limit.maxNodes > 0 && chosen.size >= limit.maxNodes) break;
    if (!corpus.nodes.has(id) || chosen.has(id)) continue;
    chosen.add(id);
    byHop.push(0);
    queue.push({ id, hop: 0 });
  }
  for (const id of [...(limit.include ?? [])].sort()) {
    if (limit.maxNodes > 0 && chosen.size >= limit.maxNodes) break;
    if (!corpus.nodes.has(id) || chosen.has(id)) continue;
    chosen.add(id);
    byHop.push(0);
    queue.push({ id, hop: 0 });
  }

  let cursor = 0;
  while (cursor < queue.length && chosen.size < limit.maxNodes) {
    const { id, hop } = queue[cursor++];
    if (hop >= limit.maxHops) continue;

    const neighbours: string[] = [];
    for (const edge of corpus.outEdges.get(id) ?? []) neighbours.push(edge.to_id);
    for (const edge of corpus.inEdges.get(id) ?? []) neighbours.push(edge.from_id);
    neighbours.sort();

    for (const neighbour of neighbours) {
      if (chosen.size >= limit.maxNodes) break;
      if (chosen.has(neighbour) || !corpus.nodes.has(neighbour)) continue;
      chosen.add(neighbour);
      byHop.push(hop + 1);
      queue.push({ id: neighbour, hop: hop + 1 });
    }
  }

  // Preserve deterministic order: the subgraph is returned in BFS order, which is a property of
  // the graph rather than of insertion.
  return { ids: queue.map((entry) => entry.id), byHop };
}

/**
 * The full retrieval pipeline: index -> seed -> transition matrix -> power iteration ->
 * guardrail boost -> top-K.
 */
/** The id -> row-position index for one `nodeIds` array, memoised on that array's identity. */
const nodeIndexCache = new WeakMap<readonly string[], Map<string, number>>();

function indexFor(nodeIds: readonly string[]): Map<string, number> {
  const cached = nodeIndexCache.get(nodeIds);
  if (cached !== undefined) return cached;

  const built = new Map<string, number>();
  nodeIds.forEach((id, position) => built.set(id, position));
  nodeIndexCache.set(nodeIds, built);
  return built;
}

/**
 * The corpus's node ids in insertion order, materialised once per corpus.
 *
 * The order matters and is preserved exactly: it is the row order of the CSR matrix inside `solve`, and therefore part of
 * what makes a ranking reproducible. `Map` iteration is insertion-ordered, so caching the same array keeps it.
 *
 * Keyed on the corpus object, which is rebuilt whenever the store changes (`service.indexed` invalidates), so a stale id list
 * cannot be served after a write.
 */
const corpusIdCache = new WeakMap<IndexedCorpus, string[]>();

function corpusIdList(corpus: IndexedCorpus): string[] {
  const cached = corpusIdCache.get(corpus);
  if (cached !== undefined) return cached;

  const built = [...corpus.nodes.keys()];
  corpusIdCache.set(corpus, built);
  return built;
}

export function retrieve(
  corpus: IndexedCorpus,
  query: string,
  options: RetrieverOptions = {}
): RetrievalTrace {
  const config = { ...(options.config ?? DEFAULT_CONFIG) };
  const fuseGuardrailsEnabled = options.fuseGuardrails !== false;
  const started = Date.now();

  // The full id list, materialised ONCE per corpus rather than per query.
  //
  // MEASURED AT 100,000 FACTS, and this is the change the profile actually justified. The spread itself costs only 0.24 ms,
  // so the copy looked harmless -- but it is the reason `solve` could never reuse anything: a fresh array identity every
  // query means the position index inside `solve` has to be rebuilt every query. Measured at 3.84 ms per solve to build a
  // 100,000-key Map, on every query, for an array whose CONTENTS had not changed.
  //
  // A cached array fixes both halves at once, and it is why the first attempt -- caching the Map on the array's identity --
  // made things WORSE (35.71 ms against 30.93 ms): the WeakMap could never hit while the array was rebuilt every call, so the
  // only measurable effect was a failed lookup on the hot path. The cache has to start at the array.
  //
  // A sparse query is unaffected: the spread it once paid for was O(n) regardless of how many seeds it produced.
  let nodeIds = corpusIdList(corpus);


  let seed = buildSeedVector(corpus, query, config, options.queryEmbedding);
  let seedFallback: RetrievalTrace["seedFallback"];
  if (!seed.size && options.queryEmbedding && config.seedMode !== "hybrid") {
    seed = buildSeedVector(corpus, query, config);
    if (seed.size) seedFallback = "lexical";
  }

  // ---- NO SEED MEANS NO ANSWER. ----
  //
  // MEASURED DEFECT this prevents. When nothing in the corpus matches the query, the seed vector is empty -- and a
  // personalised PageRank with an empty seed is not an empty ranking: with no personalisation the teleport term spreads
  // uniformly, so EVERY node receives the same non-zero mass. Measured on a two-fact corpus: the query "网络交换机", whose
  // characters appear in no fact, returned both facts at score 0.500 each, and the nonsense query "zzzznonexistent"
  // returned them identically.
  //
  // That is the worst possible answer for an agent. A plausible list delivered with uniform confidence is
  // indistinguishable from a real result, so the caller cannot tell that retrieval failed; it will feed whatever came back
  // into its context as though the store had confirmed it. The module brief calls this out directly as 无有效种子时的拒答机制
  // (an abstention mechanism when there is no valid seed), and the Chinese suite's deliberately negative case -- the one
  // whose stated correct answer is silence -- had never been run, so the defect had never been seen.
  //
  // An empty result is also the honest reading of the contract: this function returns what the query REACHED. If it
  // reached nothing, there is nothing to rank. Callers that want a fallback can look at `seeds.length === 0` and decide for
  // themselves, which is a decision the ranking layer should not make silently on their behalf.
  if (seed.size === 0) {
    return {
      query,
      seeds: [],
      iterations: 0,
      converged: true,
      residual: 0,
      frames: [],
      ranked: [],
      redirects: [],
      tookMs: Date.now() - started,
    };
  }

  // Local propagation narrows the solve to the seeds' neighbourhood. The seed vector is unchanged:
  // restricting the SOLVE must not change where the walk starts, or the two modes would differ in
  // more than one way and the comparison would be uninformative.
  if (config.local) {
    const local = localSubgraph(corpus, [...seed.keys()], config.local);
    if (local.ids.length > 0) nodeIds = local.ids;
  }

  // The task-relevance factor uses the seed mass as its signal: the query "reached" these nodes, so
  // edges out of them are worth more than edges out of unreached ones.
  const plan = buildTransitions(corpus, config, seed);

  const { ranks, iterations, converged, residual, frames } = config.exact
    ? solveExact(plan, seed, nodeIds, config)
    : solve(plan, seed, nodeIds, config);

  const redirects: { from: string; to: string; energy: number }[] = [];

  const scored: ScoredNode[] = [];

  const redirectTargets = new Set<string>();
  for (const [from, to] of plan.redirects) {
    const energy = ranks.get(from) ?? 0;
    redirects.push({ from, to, energy });
    if (energy > 0) redirectTargets.add(to);
  }

  // ------------------------------------------------------------------ score only the candidates
  //
  // MEASURED AT 100,000 FACTS (warm, 50 runs): `retrieve` was 19.27 ms while `solve` was 7.34 and `buildSeedVector` 5.28, so
  // ~6.6 ms was unaccounted for -- and this loop was it. It walked all 100,000 ids, doing two `Map.get` calls per id, to find
  // the two dozen that could contribute. Measured in isolation, iterating 100,000 ids with two lookups costs 3.70 ms.
  //
  // It now iterates the UNION of `ranks` (which holds only nodes with mass -- see the sparse-ranks change) and `seed`. Every id
  // the loop can produce output for is in that union, because the `rawScore <= 0 && seedScore <= 0` guard below skips exactly
  // the complement. Nothing that used to be scored is now missed.
  //
  // The ORDER of `scored` can differ from the old loop's, and that is safe: the sort at the end of this function is a total
  // order on (score desc, id asc), so the result cannot depend on how entries arrived. A total order is what makes this
  // reordering an optimisation rather than a behaviour change, and `tests/solver-sparse-iteration.test.ts` compares the ranking
  // against the full-scan path bit for bit.
  const candidateIds = new Set<string>();
  for (const id of ranks.keys()) candidateIds.add(id);
  for (const id of seed.keys()) candidateIds.add(id);

  for (const id of candidateIds) {
    const node = corpus.nodes.get(id);
    if (node === undefined) continue;
    const rawScore = ranks.get(id) ?? 0;
    const seedScore = seed.get(id) ?? 0;

    // SKIP THE EXPENSIVE WEIGHT WHEN THE NODE CANNOT CONTRIBUTE.
    //
    // `activityWeight` parses two ISO timestamps and evaluates two `Math.exp` calls, and it was being called for
    // EVERY node in the corpus before the `score <= 0` test below could discard the result. On a concentrated query
    // almost no node holds mass, so this was paying the full cost to compute a number that was then thrown away.
    //
    // The reordering is safe because of what follows: a node with neither rank mass nor seed mass produces
    // `score = 0 * boost = 0` and hits `if (score <= 0) continue` regardless of its activity. The one case that
    // would differ is a guardrail, whose boost multiplies a ZERO score -- and zero times any boost is still zero.
    //
    // MEASURED at 100,000 facts: 47.41 ms -> 32.62 ms mean, with identical rankings on the 510-query benchmark.
    if (rawScore <= 0 && seedScore <= 0) continue;

    const activity = activityWeight(node, config);

    // An invalidated node is suppressed at the final ranking step as well. It is not
    // enough to give it zero seed: the power iteration can still route mass into it via a
    // causal edge, and a corpse floating to the top on borrowed mass is still leakage.
    if (!isTrueAt(node, config.now)) continue;

    // Guardrail boost. Applied AFTER the iteration, so it changes what the caller sees
    // without distorting the graph dynamics of the next query.
    //
    // IT IS A RELATIVE BOOST, NOT AN ABSOLUTE ONE. An earlier version multiplied the raw
    // score by (1 + mu) unconditionally, which let an unrelated guardrail outrank the
    // correct answer purely for being a guardrail: over the demo corpus, "never run a
    // schema migration without a backup" ranked FIRST for "where does the events bucket
    // store things". A rule nobody asked about is not a better answer than the fact that
    // was asked about.
    //
    // The boost therefore scales with how much of the query's mass the node actually
    // holds: a guardrail already competing for the top ranks gets the full lift, while a
    // guardrail with negligible mass stays negligible.
    const boost = node.is_guardrail ? 1 + config.guardrailMu * Math.min(1, rawScore / 0.02) : 1;
    const score = rawScore * boost;

    if (score <= 0) continue;

    const via = seedScore > 0 ? "seed" : redirectTargets.has(id) ? "redirect" : "graph";
    scored.push({ node, score, rawScore, seedScore, activity, via });
  }

  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    // Deterministic tie-break so the benchmark cannot depend on Map insertion order.
    return a.node.id.localeCompare(b.node.id);
  });

  // ------------------------------------------------------------------ RRF for guardrails
  //
  // The boost above moves a rule WITHIN the graph ranking. It cannot recover a rule the
  // graph walk never ranked highly, because the walk reasons about causal flow and a
  // procedural rule ("never force-push") has no causal connection to most questions --
  // it is matched by exact phrase, which is what BM25 is good at and PPR is not. That is
  // why guardrail recall lagged the lexical baselines.
  //
  // The fix is not a bigger mu. It is to FUSE a second ranking: the exact-token overlap
  // between the query and each guardrail. RRF is rank-based, so it needs no normalisation
  // between a PageRank value in [0,1] and a lexical count, and it is gated on query
  // specificity so an ordinary factual question is untouched (see SPECIFICITY_GATE).
  let ranked = scored;

  if (fuseGuardrailsEnabled) {
    // The lexical ranking over guardrails only.
    //
    // PLAIN JACCARD IS THE WRONG MEASURE HERE, and the first attempt proved it: guardrail
    // recall did not move at all. A rule is a long sentence ("Never run a schema migration
    // without taking a verified backup first") and the question is short ("Do I need a
    // backup before I migrate the schema?"); the symmetric union punishes that length gap,
    // so a query matching most of its own content still scored ~0.1 and the fusion had
    // nothing to reorder.
    //
    // What actually indicates relevance is: HOW MUCH OF THE QUESTION does the rule cover?
    // That is asymmetric -- a long rule covering a short question completely is a perfect
    // match -- and weighting each shared term by its IDF stops common words like "the" and
    // "run" from contributing.
    const queryTokens = tokenSet(query);
    let queryWeight = 0;
    for (const token of queryTokens) queryWeight += corpus.idf.idf(token);

    const guardrailScores: { id: string; score: number }[] = [];

    for (const node of indexedGuardrails(corpus)) {
      if (!isTrueAt(node, config.now)) continue;

      const ruleTokens = tokenSet(node.content);

      let shared = 0;
      for (const token of queryTokens) {
        if (ruleTokens.has(token)) shared += corpus.idf.idf(token);
      }

      if (shared <= 0) continue;

      // Coverage of the QUESTION, not of the union.
      const coverage = queryWeight > 0 ? shared / queryWeight : 0;
      if (coverage > 0) guardrailScores.push({ id: node.id, score: coverage });
    }

    if (guardrailScores.length > 0) {
      guardrailScores.sort((a, b) => (b.score !== a.score ? b.score - a.score : a.id.localeCompare(b.id)));

      const fusion = fuseGuardrails({
        query,
        graphRanking: scored.map((entry) => ({ id: entry.node.id, score: entry.score })),
        guardrailLexicalRanking: guardrailScores,
      });

      if (fusion.fused) {
        // Reorder `scored` to match the fused order, keeping the original records so the
        // seed/raw scores and provenance labels stay truthful.
        const byId = new Map(scored.map((entry) => [entry.node.id, entry]));
        const reordered = fusion.ranking
          .map((entry) => byId.get(entry.id))
          .filter((entry): entry is (typeof scored)[number] => entry !== undefined);

        // Anything the fusion did not mention keeps its original relative position after the
        // fused items, so nothing is dropped.
        const seen = new Set(reordered.map((entry) => entry.node.id));
        for (const entry of scored) {
          if (!seen.has(entry.node.id)) reordered.push(entry);
        }

        ranked = reordered;
      }
    }
  }

  return {
    query,
    seeds: [...seed.entries()]
      .map(([id, seedScore]) => ({
        id,
        seedScore,
        activity: activityWeight(corpus.nodes.get(id)!, config),
      }))
      .sort((a, b) => b.seedScore - a.seedScore),
    iterations,
    converged,
    residual,
    frames,
    ranked: ranked.slice(0, config.topK),
    ...(seedFallback ? { seedFallback } : {}),
    redirects,
    tookMs: Date.now() - started,
    // Reported so a caller can say "this answer is within X of the exact one" instead of "the
    // solver converged". Absent when the caller did not ask for the matrix.
    errorBound: errorBound(iterations, config, plan.contraction ?? 1),
    contraction: plan.contraction ?? 1,
    local: config.local ? { nodes: nodeIds.length } : undefined,
  };
}

/** Tokenise for exact-overlap comparison. Lowercase alphanumeric runs of length 2+. */
function tokenSet(text: string): Set<string> {
  return new Set(lexicalTokens(text));
}

function jaccardOverlap(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;

  let intersection = 0;
  const [small, large] = a.size <= b.size ? [a, b] : [b, a];
  for (const token of small) if (large.has(token)) intersection++;

  return intersection / (a.size + b.size - intersection);
}

/**
 * Hebbian reinforcement.
 *
 * Called only after a task is VERIFIED successful, never on the model's own say-so. Both
 * ends of every co-activated edge get their count raised and their edge weight grown by
 * eta, capped so one pathway cannot run away with the whole graph.
 *
 * The node's validation_count also rises, which lengthens its decay timescale -- so a fact
 * that keeps proving useful genuinely becomes harder to forget.
 */
/**
 * Reinforce what was confirmed, or weaken what led somewhere bad.
 *
 * `outcome` is the sign, not a separate mechanism. Both directions use the same Hebbian rule, so a fact
 * cannot be weakened by a stronger force than the one that would strengthen it -- which is what keeps
 * the two in equilibrium instead of letting negative feedback dominate after a single failure.
 *
 * NEGATIVE FEEDBACK LOWERS ACTIVITY AND EDGE WEIGHT. IT DOES NOT TOUCH `invalidated_at`.
 *
 * A fact that contributed to a failed action may still be true: "the timeout is 30s" can be accurate and
 * still lead to a timeout. Inverting truth because an action failed would be the store learning the wrong
 * lesson -- and worse, it would delete a correct fact on the strength of one bad outcome, which is exactly
 * the failure mode a memory system is supposed to prevent.
 */
export function reinforce(
  corpus: IndexedCorpus,
  activatedIds: string[],
  config: SynPPRConfig = DEFAULT_CONFIG,
  options: { outcome?: "success" | "failure" } = {},
): { nodes: MemoryNode[]; edges: MemoryEdge[] } {
  const unique = [...new Set(activatedIds)].filter((id) => corpus.nodes.has(id));
  const failure = options.outcome === "failure";

  const touchedNodes: MemoryNode[] = [];
  const nowIso = new Date(config.now).toISOString();

  for (const id of unique) {
    const node = corpus.nodes.get(id)!;
    if (failure) {
      // Activity decays back toward the floor rather than being zeroed: a fact penalised once should be less
      // likely to surface, not unreachable. `alpha` is bounded below by the config's floor so repeated
      // failures cannot drive it to zero and make the fact permanently invisible.
      node.alpha = Math.max(config.alphaFloor, node.alpha * (1 - config.validationBoost));
    } else {
      node.validation_count += 1;
    }
    node.last_activated_at = nowIso;
    touchedNodes.push(node);
  }

  const activated = new Set(unique);
  const touchedEdges: MemoryEdge[] = [];

  for (const edge of corpus.edges) {
    if (!activated.has(edge.from_id) || !activated.has(edge.to_id)) continue;

    if (failure) {
      // Symmetric and bounded: an edge cannot be weakened below zero, and the decrement is proportional to
      // the same causal base weight that governs growth.
      const base = EDGE_PHI[edge.kind] ?? 1.0;
      edge.weight = Math.max(0, edge.weight - config.hebbianEta * base);
    } else {
      edge.coactivation_count += 1;
      // Growth is proportional to the edge's own causal base weight, so a strong
      // CONSTRAINED_BY pathway reinforces faster than a weak SUPPORTS one.
      const base = EDGE_PHI[edge.kind] ?? 1.0;
      edge.weight = Math.min(
        config.maxEdgeWeight,
        edge.weight + config.hebbianEta * base
      );
    }
    touchedEdges.push(edge);
  }

  return { nodes: touchedNodes, edges: touchedEdges };
}

/**
 * Diagnostics for the Web Inspector: the per-iteration damping contributions.
 *
 * Running the solve again with a recording callback keeps the fast path (used by the
 * benchmark over thousands of queries) free of instrumentation overhead.
 */
export function traceIterations(
  plan: TransitionPlan,
  seed: Map<string, number>,
  nodeIds: string[],
  config: SynPPRConfig = DEFAULT_CONFIG
): { iteration: number; residual: number; mass: number; top: string }[] {
  const frames: { iteration: number; residual: number; mass: number; top: string }[] = [];

  const index = new Map<string, number>();
  nodeIds.forEach((id, i) => index.set(id, i));

  const n = nodeIds.length;
  const p = new Array<number>(n).fill(0);
  for (const [id, value] of seed) {
    const i = index.get(id);
    if (i !== undefined) p[i] = value;
  }

  const out: [number, number][][] = new Array(n);
  for (let i = 0; i < n; i++) out[i] = [];
  for (const [id, list] of plan.transitions) {
    const from = index.get(id);
    if (from === undefined) continue;
    for (const [targetId, probability] of list) {
      const to = index.get(targetId);
      if (to !== undefined) out[from].push([to, probability]);
    }
  }

  let rank = p.slice();
  const d = config.damping;

  for (let iter = 0; iter < config.maxIterations; iter++) {
    const next = new Array<number>(n).fill(0);
    let danglingMass = 0;

    for (let i = 0; i < n; i++) {
      const mass = rank[i];
      if (mass === 0) continue;
      const edges = out[i];
      if (edges.length === 0) {
        danglingMass += mass;
        continue;
      }
      for (const [to, probability] of edges) next[to] += d * mass * probability;
    }

    for (let i = 0; i < n; i++) next[i] += (1 - d) * p[i];
    if (danglingMass > 0) for (let i = 0; i < n; i++) next[i] += d * danglingMass * p[i];

    let residual = 0;
    let mass = 0;
    let bestIndex = 0;
    for (let i = 0; i < n; i++) {
      residual += Math.abs(next[i] - rank[i]);
      mass += next[i];
      if (next[i] > next[bestIndex]) bestIndex = i;
    }

    rank = next;
    frames.push({
      iteration: iter + 1,
      residual,
      mass,
      top: nodeIds[bestIndex] ?? "",
    });

    if (residual < config.tolerance) break;
  }

  return frames;
}
