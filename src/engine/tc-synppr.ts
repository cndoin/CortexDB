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
import {
  buildTermCounts,
  cosine,
  IdfTable,
  weigh,
  type WeightedVector,
} from "./text.js";

/**
 * Instantaneous activity weight for one node.
 *
 *   w_i = 1[never invalidated] * alpha_i * (0.15 + 0.85 * exp(-dt / (tau0 * (1 + gamma*ln(1+c)))))
 *
 * The 0.15 floor matters: an old fact decays toward 15% of its authority, not to zero.
 * A decay that reaches zero means a fact that is merely old becomes unreachable, and
 * "old" is not the same as "wrong".
 *
 * This function returns 0 for an invalidated node, which is the correct weight for
 * RANKING: a superseded fact must never be returned. It is the WRONG weight for SEEDING,
 * which is what seedWeight below exists for.
 */
export function activityWeight(
  node: MemoryNode,
  config: SynPPRConfig = DEFAULT_CONFIG
): number {
  if (node.invalidated_at !== null) {
    // A superseded fact scores zero in the output ranking. Keeping a residual amount here
    // would reintroduce exactly the stale-leakage this algorithm exists to remove.
    return 0;
  }

  return decayWeight(node, config);
}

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

  const timescale =
    config.tau0 * (1 + config.gamma * Math.log(1 + Math.max(0, node.validation_count)));

  const decay = Math.exp(-deltaSeconds / timescale);
  return node.alpha * (0.15 + 0.85 * decay);
}

export interface IndexedCorpus {
  nodes: Map<string, MemoryNode>;
  edges: MemoryEdge[];
  /** Adjacency in both directions, built once when the corpus changes. */
  outEdges: Map<string, MemoryEdge[]>;
  inEdges: Map<string, MemoryEdge[]>;
  idf: IdfTable;
  vectors: Map<string, WeightedVector>;
}

/**
 * Build the search structures for a corpus.
 *
 * The IDF table is built over ALL node contents, including invalidated ones. That is
 * deliberate: if IDF were computed only over live nodes, invalidating a fact would shift
 * every other term's weight and the same query would rank differently for a reason that
 * has nothing to do with retrieval quality.
 */
export function indexCorpus(nodes: MemoryNode[], edges: MemoryEdge[]): IndexedCorpus {
  const byId = new Map<string, MemoryNode>();
  for (const node of nodes) byId.set(node.id, node);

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

  const contents = nodes.map((node) => node.content);
  const idf = new IdfTable(contents);

  const vectors = new Map<string, WeightedVector>();
  for (const node of nodes) {
    vectors.set(node.id, weigh(buildTermCounts(node.content), idf));
  }

  return { nodes: byId, edges, outEdges, inEdges, idf, vectors };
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

export function buildSeedVector(
  corpus: IndexedCorpus,
  query: string,
  config: SynPPRConfig = DEFAULT_CONFIG
): Map<string, number> {
  const queryVector = weigh(buildTermCounts(query), corpus.idf);

  // Collect every node with real lexical evidence first, so the floor can be computed from
  // the distribution rather than guessed before it.
  const scored: { id: string; similarity: number; weight: number; score: number }[] = [];

  for (const node of corpus.nodes.values()) {
    // Seed weight WITHOUT the invalidation zeroing, so stale vocabulary can still land on
    // the dead node and be redirected. See seedWeight().
    const weight = seedWeight(node, config);
    if (weight === 0) continue;

    const vector = corpus.vectors.get(node.id);
    const similarity = vector ? cosine(queryVector, vector) : 0;
    if (similarity <= 0) continue;

    scored.push({ id: node.id, similarity, weight, score: similarity * weight });
  }

  if (scored.length === 0) return new Map();

  const bestSimilarity = Math.max(...scored.map((entry) => entry.similarity));
  const floor = Math.max(SEED_ABSOLUTE_FLOOR, bestSimilarity * SEED_RELATIVE_FLOOR);

  const candidates = scored.filter((entry) => entry.similarity >= floor);

  // Deterministic ordering: seed score descending, id ascending on ties.
  candidates.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return a.id.localeCompare(b.id);
  });

  const kept = candidates.slice(0, SEED_CANDIDATE_LIMIT);

  const raw = new Map<string, number>();
  let total = 0;
  for (const candidate of kept) {
    raw.set(candidate.id, candidate.score);
    total += candidate.score;
  }

  // L1 normalise into a probability distribution.
  if (total > 0) {
    for (const [id, value] of raw) raw.set(id, value / total);
  }

  return raw;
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
  redirects: Map<string, string>;
  /** Nodes with no outgoing edges; their mass is redistributed to the seed vector. */
  dangling: Set<string>;
}

export function buildTransitions(
  corpus: IndexedCorpus,
  config: SynPPRConfig = DEFAULT_CONFIG
): TransitionPlan {
  const transitions = new Map<string, [string, number][]>();
  const redirects = new Map<string, string>();
  const dangling = new Set<string>();

  for (const [id, node] of corpus.nodes) {
    const outgoing = corpus.outEdges.get(id) ?? [];

    // Rule 1: a superseded node with a successor hands over everything.
    if (node.invalidated_at !== null) {
      const replacement = outgoing.find((edge) => {
        if (edge.kind !== "REPLACED_BY") return false;
        const target = corpus.nodes.get(edge.to_id);
        // Only redirect to a node that is itself current. Redirecting to another corpse
        // would just move the staleness one hop.
        return target !== undefined && target.invalidated_at === null;
      });

      if (replacement) {
        transitions.set(id, [[replacement.to_id, 1]]);
        redirects.set(id, replacement.to_id);
        continue;
      }
    }

    if (outgoing.length === 0) {
      dangling.add(id);
      transitions.set(id, []);
      continue;
    }

    // Rule 2: weight surviving edges by causal kind and learned Hebbian strength.
    const weighted: [string, number][] = [];
    let sum = 0;

    for (const edge of outgoing) {
      const phi = EDGE_PHI[edge.kind] ?? 1.0;
      const weight = phi * Math.max(0, edge.weight);
      if (weight <= 0) continue;
      weighted.push([edge.to_id, weight]);
      sum += weight;
    }

    if (sum <= 0) {
      dangling.add(id);
      transitions.set(id, []);
      continue;
    }

    for (const pair of weighted) pair[1] = pair[1] / sum;
    transitions.set(id, weighted);
  }

  return { transitions, redirects, dangling };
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
export function solve(
  plan: TransitionPlan,
  seed: Map<string, number>,
  nodeIds: string[],
  config: SynPPRConfig = DEFAULT_CONFIG
): SolveResult {
  const n = nodeIds.length;
  const index = new Map<string, number>();
  nodeIds.forEach((id, i) => index.set(id, i));

  const p = new Array<number>(n).fill(0);
  for (const [id, value] of seed) {
    const i = index.get(id);
    if (i !== undefined) p[i] = value;
  }

  // Pre-resolve transitions into index space so the inner loop has no map lookups.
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
  let iterations = 0;
  let residual = Number.POSITIVE_INFINITY;
  let converged = false;

  // The convergence history is recorded HERE, inside the solve, so it is by construction
  // the curve of the run whose ranking is returned. Recomputing it afterwards from the
  // returned seeds would be a different computation (normalisation is not idempotent
  // under re-entry) and produced a curve that disagreed with the reported residual.
  const frames: { iteration: number; residual: number; mass: number; top: string }[] = [];

  const d = config.damping;

  for (let iter = 0; iter < config.maxIterations; iter++) {
    iterations = iter + 1;

    const next = new Array<number>(n).fill(0);

    // Mass that lands on dangling nodes has nowhere to go; send it back through p.
    let danglingMass = 0;

    for (let i = 0; i < n; i++) {
      const mass = rank[i];
      if (mass === 0) continue;

      const edges = out[i];
      if (edges.length === 0) {
        danglingMass += mass;
        continue;
      }

      const spread = d * mass;
      for (const [to, probability] of edges) {
        next[to] += spread * probability;
      }
    }

    for (let i = 0; i < n; i++) {
      next[i] += (1 - d) * p[i];
    }

    if (danglingMass > 0) {
      for (let i = 0; i < n; i++) {
        next[i] += d * danglingMass * p[i];
      }
    }

    // L1 residual between successive iterates.
    residual = 0;
    for (let i = 0; i < n; i++) residual += Math.abs(next[i] - rank[i]);

    rank = next;

    let mass = 0;
    let topIndex = 0;
    for (let i = 0; i < n; i++) {
      mass += rank[i];
      if (rank[i] > rank[topIndex]) topIndex = i;
    }

    frames.push({
      iteration: iterations,
      residual,
      mass,
      top: nodeIds[topIndex],
    });

    if (residual < config.tolerance) {
      converged = true;
      break;
    }
  }

  const ranks = new Map<string, number>();
  nodeIds.forEach((id, i) => ranks.set(id, rank[i]));

  return { ranks, iterations, converged, residual, frames };
}

export interface RetrieverOptions {
  config?: SynPPRConfig;
}

/**
 * The full retrieval pipeline: index -> seed -> transition matrix -> power iteration ->
 * guardrail boost -> top-K.
 */
export function retrieve(
  corpus: IndexedCorpus,
  query: string,
  options: RetrieverOptions = {}
): RetrievalTrace {
  const config = { ...(options.config ?? DEFAULT_CONFIG) };
  const started = Date.now();

  const nodeIds = [...corpus.nodes.keys()];

  const seed = buildSeedVector(corpus, query, config);
  const plan = buildTransitions(corpus, config);
  const { ranks, iterations, converged, residual, frames } = solve(plan, seed, nodeIds, config);

  const redirects: { from: string; to: string; energy: number }[] = [];

  const scored: ScoredNode[] = [];

  for (const id of nodeIds) {
    const node = corpus.nodes.get(id)!;
    const rawScore = ranks.get(id) ?? 0;
    const seedScore = seed.get(id) ?? 0;
    const activity = activityWeight(node, config);

    // An invalidated node is suppressed at the final ranking step as well. It is not
    // enough to give it zero seed: the power iteration can still route mass into it via a
    // causal edge, and a corpse floating to the top on borrowed mass is still leakage.
    if (node.invalidated_at !== null) continue;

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

    let via = seedScore > 0 ? "seed" : "graph";

    // Explain the provenance HONESTLY: a node is "via redirect" only when the mass it
    // received actually came from a redirect, not merely when such an edge exists.
    //
    // The earlier version tested only for the existence of an incoming REPLACED_BY edge
    // from a dead node. Every stage-3 revision in an overwrite chain has such an edge, so
    // EVERY result was labelled "redirect" -- including nodes the query matched directly.
    // A provenance label that is always true carries no information and made the diagnostic
    // output actively misleading while I was chasing a different bug.
    if (seedScore <= 0) {
      const incomingRedirect = corpus.inEdges.get(id)?.find((edge) => {
        if (edge.kind !== "REPLACED_BY") return false;
        const source = corpus.nodes.get(edge.from_id);
        return source !== undefined && source.invalidated_at !== null;
      });
      if (incomingRedirect) via = "redirect";
    }

    scored.push({ node, score, rawScore, seedScore, activity, via });
  }

  for (const [from, to] of plan.redirects) {
    redirects.push({ from, to, energy: ranks.get(from) ?? 0 });
  }

  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    // Deterministic tie-break so the benchmark cannot depend on Map insertion order.
    return a.node.id.localeCompare(b.node.id);
  });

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
    ranked: scored.slice(0, config.topK),
    redirects,
    tookMs: Date.now() - started,
  };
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
export function reinforce(
  corpus: IndexedCorpus,
  activatedIds: string[],
  config: SynPPRConfig = DEFAULT_CONFIG
): { nodes: MemoryNode[]; edges: MemoryEdge[] } {
  const unique = [...new Set(activatedIds)].filter((id) => corpus.nodes.has(id));

  const touchedNodes: MemoryNode[] = [];
  const nowIso = new Date(config.now).toISOString();

  for (const id of unique) {
    const node = corpus.nodes.get(id)!;
    node.validation_count += 1;
    node.last_activated_at = nowIso;
    touchedNodes.push(node);
  }

  const activated = new Set(unique);
  const touchedEdges: MemoryEdge[] = [];

  for (const edge of corpus.edges) {
    if (!activated.has(edge.from_id) || !activated.has(edge.to_id)) continue;

    edge.coactivation_count += 1;
    // Growth is proportional to the edge's own causal base weight, so a strong
    // CONSTRAINED_BY pathway reinforces faster than a weak SUPPORTS one.
    const base = EDGE_PHI[edge.kind] ?? 1.0;
    edge.weight = Math.min(
      config.maxEdgeWeight,
      edge.weight + config.hebbianEta * base
    );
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
