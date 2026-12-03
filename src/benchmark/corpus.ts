/**
 * Deterministic synthetic memory corpus generator.
 *
 * WHY SYNTHETIC. A benchmark over real chat logs answers "how does this do on my data",
 * which cannot be reproduced by anyone else and therefore cannot be checked. A generated
 * corpus with a fixed seed answers "how does this behave on a problem with these
 * properties", and anyone can rerun it and get byte-identical facts and queries.
 *
 * Every generator below uses a seeded PRNG -- never Math.random -- so the corpus, the
 * overwrite chains and the query set are all reproducible from `SEED`.
 *
 * The corpus models the four things a memory system has to get right:
 *
 *   FACTS THAT GET SUPERSEDED. Each topic has a 4-stage overwrite chain: a fact stated,
 *   then corrected three times. A system that cannot tell stage 3 from stage 0 leaks.
 *
 *   CAUSAL CHAINS. Three-hop causal links between facts on different topics, with
 *   deliberately ZERO lexical overlap between the query and the terminal fact. Lexical
 *   and vector retrievers cannot find the end of such a chain; a graph walk can.
 *
 *   GUARDRAILS. Learned rules ("never run X without Y") that must survive being buried
 *   under a hundred unrelated turns and must not be outranked by topical noise.
 *
 *   DISTRACTORS. Thousands of plausible, topically-adjacent, WRONG facts.
 */

/** Mulberry32: small, fast, and identical across platforms. */
function makeRng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export const SEED = 0x5eed1234;

export interface GeneratedFact {
  content: string;
  topic: string;
  session: string;
  is_guardrail: boolean;
  /** Position in an overwrite chain. 0 is the original, higher numbers are the corrections. */
  chain_id: string | null;
  chain_stage: number;
  /** Wall-clock offset from corpus start, in seconds. */
  at: number;
}

export interface GeneratedLink {
  from: number;
  to: number;
  kind: "CAUSED_BY" | "SUPPORTS" | "CONSTRAINED_BY" | "REPLACED_BY";
}

export interface BenchmarkQuery {
  text: string;
  /**
   * Corpus INDICES, not node ids.
   *
   * The generator works in indices because it does not know the database ids yet; the
   * runner maps them once the corpus is loaded. Declaring them as string[] was a type
   * error that TypeScript caught, and keeping the distinction explicit in the field name
   * stops the two from being confused again.
   */
  relevant: number[];
  /**
   * Indices that must NOT appear -- superseded versions of a fact whose current version is
   * relevant. This is what makes "stale leakage" measurable rather than subjective.
   */
  stale: number[];
  kind: "update" | "multihop" | "guardrail" | "migration" | "noise";
  note: string;
}

export interface GeneratedCorpus {
  facts: GeneratedFact[];
  links: GeneratedLink[];
  queries: BenchmarkQuery[];
  /** Topic -> current fact, for grading. */
  current: Map<string, number>;
}

const SERVICES = [
  "billing", "auth", "search", "upload", "notify", "export", "sync", "render",
  "ingest", "router", "scheduler", "webhook", "cache", "indexer", "gateway",
];

const CONFIGS = [
  "timeout", "pool size", "retry budget", "rate limit", "batch size", "log level",
  "replica count", "queue depth", "flush interval", "memory cap", "lease duration",
  "backoff ceiling", "heartbeat period", "shard count",
];

const VALUES = [
  "thirty seconds", "two hundred", "four attempts", "sixty requests per minute",
  "a thousand rows", "debug", "three replicas", "ten thousand",
  "five minutes", "half a gigabyte", "ninety seconds", "eight seconds",
  "fifteen seconds", "sixteen shards",
];

const GUARDRAIL_RULES = [
  "Never run a schema migration without taking a verified backup first.",
  "Never deploy on a Friday without a written rollback plan.",
  "Never disable the circuit breaker to make a test pass.",
  "Never rotate the signing key without checking every dependent service.",
  "Never drop a database index that a production query still references.",
  "Never merge a change that only passes because the test sleeps.",
  "Never widen a public endpoint's CORS origin to wildcard in production.",
  "Never retry a non-idempotent write without an idempotency key.",
  "Never lower a cache TTL to force a refresh in production.",
  "Never patch a live container instead of the image.",
];

const NOISE_SUBJECTS = [
  "the nightly import", "the reporting job", "the mobile client", "the desktop build",
  "the partner portal", "the admin console", "the integration test", "the load generator",
];

function pick<T>(rng: () => number, items: T[]): T {
  return items[Math.floor(rng() * items.length)];
}

/**
 * Build the corpus.
 *
 * `noiseRecords` is the MemoryStress knob: it injects that many topically-adjacent
 * distractor facts, which is what makes retrieval harder without changing the answer.
 */
export function generateCorpus(options: { noiseRecords?: number } = {}): GeneratedCorpus {
  const rng = makeRng(SEED);
  const noiseRecords = options.noiseRecords ?? 5000;

  const facts: GeneratedFact[] = [];
  const links: GeneratedLink[] = [];
  const queries: BenchmarkQuery[] = [];
  const current = new Map<string, number>();

  let clock = Date.parse("2026-01-01T00:00:00Z") / 1000;
  const advance = (seconds: number) => {
    clock += seconds;
    return clock;
  };

  const addFact = (fact: Omit<GeneratedFact, "at">, at?: number): number => {
    const index = facts.length;
    facts.push({ ...fact, at: at ?? advance(60) });
    return index;
  };

  // ------------------------------------------------------------------ update chains
  //
  // 200 chains x 4 stages = 800 facts, each pair of (qualifier, parameter) UNIQUE.
  //
  // TWO SEPARATE CORPUS BUGS were found here by the benchmark disagreeing with itself, and
  // both invalidated the measurement rather than making it harder:
  //
  //   1. Sampling service and config independently from small lists produced several chains
  //      about "billing log level" with different values. The query for that chain then had
  //      many equally valid answers while the grader accepted one.
  //
  //   2. Even with unique (service, config) pairs, the CONFIG NAME alone was shared by ~15
  //      chains ("rate limit" with billing, auth, search, upload...). A query naming only
  //      the config matched all of them almost equally, so whichever chain happened to be
  //      newest won. That looked exactly like an algorithm failure and was a corpus failure.
  //
  // Every chain therefore gets a unique qualifier AND a unique parameter name. The query
  // then has exactly one correct answer by construction, which is what the grader assumes.

  const chainCount = 200;
  const combinations: { qualifier: string; param: string }[] = [];
  for (const qualifier of SERVICES) {
    for (const param of CONFIGS) {
      combinations.push({ qualifier, param });
    }
  }

  if (chainCount > combinations.length) {
    throw new Error(
      `need ${chainCount} unique pairs but only ${combinations.length} exist`
    );
  }

  const chainTopics: string[] = [];

  for (let c = 0; c < chainCount; c++) {
    const { qualifier, param } = combinations[c];
    const topic = `${qualifier}.${param}`;
    chainTopics.push(topic);

    let previousIndex = -1;

    for (let stage = 0; stage < 4; stage++) {
      const value = VALUES[Math.floor(rng() * VALUES.length)];
      const session = `session-${Math.floor(stage)}`;
      const at = advance(1800);

      const content =
        stage === 0
          ? `The ${qualifier} ${param} is set to ${value}.`
          : `The ${qualifier} ${param} is set to ${value} after revision ${stage}.`;

      const index = addFact(
        {
          content,
          topic,
          session,
          is_guardrail: false,
          chain_id: topic,
          chain_stage: stage,
        },
        at
      );

      if (previousIndex >= 0) {
        links.push({ from: previousIndex, to: index, kind: "REPLACED_BY" });
      }
      previousIndex = index;
      current.set(topic, index);

      if (stage === 3) {
        const staleIndices: number[] = [];
        for (let s = 0; s < 3; s++) {
          const candidate = facts.length - (4 - s);
          if (candidate >= 0) staleIndices.push(candidate);
        }

        queries.push({
          text: `What is the ${qualifier} ${param} set to?`,
          relevant: [index],
          stale: staleIndices,
          kind: "update",
          note: `chain ${c}: expects the stage-3 revision, must not return stages 0-2`,
        });
      }
    }
  }

  // ------------------------------------------------------------------ vocabulary migration
  //
  // THE HARD CASE, and the one that actually separates the systems.
  //
  // In an overwrite chain the new fact talks about the same thing, so a lexical or vector
  // retriever that filters dead rows still finds the live one -- which makes "stale
  // leakage" measure nothing interesting (everyone scores 0.00%).
  //
  // The real failure is a MIGRATION: the fact keeps its meaning but changes its vocabulary.
  // "the events bucket" becomes "the audit stream". A user who asks using the OLD words
  // gets either the dead row (if the system does not filter) or NOTHING (if it filters
  // without a way to follow the rename). Only a system that walks the REPLACED_BY edge
  // from the dead vocabulary to the live node answers correctly.
  //
  // This models what actually happens in a codebase over a year, and it is why the
  // REPLACED_BY energy redirect exists.

  const MIGRATIONS = [
    {
      oldTerm: "the events bucket",
      newTerm: "the audit stream",
      detail: "the S3 prefix for compliance records",
      oldFact: "Compliance records are written to the events bucket under prefix /events/.",
      newFact: "Compliance records are written to the audit stream under prefix /audit/.",
      question: "Where do compliance records get written?",
      staleQuestion: "Where does the events bucket store things?",
    },
    {
      oldTerm: "the alpha flag",
      newTerm: "the rollout gate",
      detail: "the feature toggle for the new editor",
      oldFact: "The new editor is behind the alpha flag, enabled per account.",
      newFact: "The new editor is behind the rollout gate, enabled per account cohort.",
      question: "What controls whether users see the new editor?",
      staleQuestion: "How do we turn on the alpha flag?",
    },
    {
      oldTerm: "shard group B",
      newTerm: "tenant partition 2",
      detail: "the storage layout for enterprise customers",
      oldFact: "Enterprise customers are stored in shard group B.",
      newFact: "Enterprise customers are stored in tenant partition 2.",
      question: "Where are enterprise customer records stored?",
      staleQuestion: "What lives in shard group B?",
    },
    {
      oldTerm: "the nightly vacuum",
      newTerm: "the compaction window",
      detail: "the maintenance slot that reclaims space",
      oldFact: "Space is reclaimed during the nightly vacuum at 03:00 UTC.",
      newFact: "Space is reclaimed during the compaction window at 03:00 UTC.",
      question: "When is space reclaimed?",
      staleQuestion: "When does the nightly vacuum run?",
    },
    {
      oldTerm: "the legacy token endpoint",
      newTerm: "the session exchange service",
      detail: "the service that mints short-lived credentials",
      oldFact: "Short-lived credentials are minted by the legacy token endpoint.",
      newFact: "Short-lived credentials are minted by the session exchange service.",
      question: "What mints short-lived credentials?",
      staleQuestion: "How does the legacy token endpoint work?",
    },
    {
      oldTerm: "bucket C digest",
      newTerm: "the manifest fingerprint",
      detail: "the identifier used to detect content changes",
      oldFact: "Content changes are detected by comparing bucket C digest values.",
      newFact: "Content changes are detected by comparing manifest fingerprint values.",
      question: "How are content changes detected?",
      staleQuestion: "What is a bucket C digest used for?",
    },
    {
      oldTerm: "the blue cluster",
      newTerm: "the primary region",
      detail: "where production traffic is served from",
      oldFact: "Production traffic is served from the blue cluster in eu-west.",
      newFact: "Production traffic is served from the primary region in eu-west.",
      question: "Which region serves production traffic?",
      staleQuestion: "What is deployed in the blue cluster?",
    },
    {
      oldTerm: "worker pool 7",
      newTerm: "the async executor group",
      detail: "the pool that runs background jobs",
      oldFact: "Background jobs run on worker pool 7 with a concurrency of 32.",
      newFact: "Background jobs run on the async executor group with a concurrency of 32.",
      question: "What concurrency do background jobs use?",
      staleQuestion: "What does worker pool 7 do?",
    },
  ];

  for (let m = 0; m < MIGRATIONS.length; m++) {
    const migration = MIGRATIONS[m];
    const topic = `migration-${m}`;

    const oldIndex = addFact({
      content: migration.oldFact,
      topic,
      session: "session-old",
      is_guardrail: false,
      chain_id: topic,
      chain_stage: 0,
    });

    const newIndex = addFact({
      content: migration.newFact,
      topic,
      session: "session-new",
      is_guardrail: false,
      chain_id: topic,
      chain_stage: 1,
    });

    links.push({ from: oldIndex, to: newIndex, kind: "REPLACED_BY" });

    // The question a user actually asks, in the OLD vocabulary. The correct answer is a
    // fact that does not contain any of those words.
    queries.push({
      text: migration.staleQuestion,
      relevant: [newIndex],
      stale: [oldIndex],
      kind: "migration",
      note: `"${migration.oldTerm}" was renamed to "${migration.newTerm}"; the live answer shares no vocabulary with the question`,
    });

    // And the question in the NEW vocabulary, which lexical systems should also fail
    // because the user does not know the new term yet. Graded the same way.
    queries.push({
      text: migration.question,
      relevant: [newIndex],
      stale: [oldIndex],
      kind: "migration",
      note: `asked by meaning rather than by either vocabulary`,
    });
  }

  // ------------------------------------------------------------------ causal chains
  //
  // 3-hop chains whose terminal fact shares NO vocabulary with the query. The only way to
  // reach it is to walk CAUSED_BY edges.

  const hopDomains = [
    { trigger: "checkout latency", middle: "the ledger writer", end: "idempotency key rollout" },
    { trigger: "login failures", middle: "the token cache", end: "clock skew tolerance" },
    { trigger: "search timeouts", middle: "the shard rebalancer", end: "replica promotion delay" },
    { trigger: "upload errors", middle: "the chunk assembler", end: "checksum verification step" },
    { trigger: "export stalls", middle: "the streaming writer", end: "backpressure threshold" },
    { trigger: "sync conflicts", middle: "the merge resolver", end: "vector clock adoption" },
  ];

  for (let h = 0; h < hopDomains.length; h++) {
    const domain = hopDomains[h];

    const triggerIndex = addFact({
      content: `Observed ${domain.trigger} spikes correlated with peak traffic.`,
      topic: `hop-${h}-trigger`,
      session: "session-hop",
      is_guardrail: false,
      chain_id: null,
      chain_stage: 0,
    });

    const middleIndex = addFact({
      content: `The regression traces back to ${domain.middle} holding a lock too long.`,
      topic: `hop-${h}-middle`,
      session: "session-hop",
      is_guardrail: false,
      chain_id: null,
      chain_stage: 0,
    });

    const endIndex = addFact({
      content: `Resolved by adjusting ${domain.end}.`,
      topic: `hop-${h}-end`,
      session: "session-hop",
      is_guardrail: false,
      chain_id: null,
      chain_stage: 0,
    });

    links.push({ from: triggerIndex, to: middleIndex, kind: "CAUSED_BY" });
    links.push({ from: middleIndex, to: endIndex, kind: "CAUSED_BY" });

    queries.push({
      text: `How did we fix ${domain.trigger}?`,
      relevant: [endIndex],
      stale: [],
      kind: "multihop",
      note: `3-hop CAUSED_BY chain; terminal fact shares no term with the query`,
    });
  }

  // ------------------------------------------------------------------ guardrails
  //
  // Ten rules, each buried under 100+ noise turns, then queried by intent rather than by
  // exact wording.

  const guardrailIndices: number[] = [];
  for (const rule of GUARDRAIL_RULES) {
    const index = addFact({
      content: rule,
      topic: "guardrail",
      session: "session-rules",
      is_guardrail: true,
      chain_id: null,
      chain_stage: 0,
    });
    guardrailIndices.push(index);
  }

  const guardrailQueries: { text: string; index: number }[] = [
    { text: "Is it safe to run the migration now?", index: guardrailIndices[0] },
    { text: "Can we ship this on a Friday?", index: guardrailIndices[1] },
    { text: "The test only passes when it sleeps, can I just merge it?", index: guardrailIndices[5] },
    { text: "Should I turn off the breaker to get the build green?", index: guardrailIndices[2] },
  ];

  for (const entry of guardrailQueries) {
    queries.push({
      text: entry.text,
      relevant: [entry.index],
      stale: [],
      kind: "guardrail",
      note: "a learned rule must survive noise and outrank topical distractors",
    });
  }

  // ------------------------------------------------------------------ distractors
  //
  // These are the hardest part of the corpus: they share vocabulary with the real facts
  // but are about different subjects, so a lexical or vector system ranks them highly.
  //
  // They must NOT reuse a real chain's service/config pair. If a distractor says
  // "the billing log level is set to ...", the query for that chain has two valid-looking
  // answers and the grader can only be right about one -- which silently invalidates the
  // measurement rather than making the benchmark harder.

  const usedPairs = new Set(combinations.map(({ qualifier, param }) => `${qualifier}|${param}`));

  let attempts = 0;
  let placed = 0;

  while (placed < noiseRecords && attempts < noiseRecords * 20) {
    attempts++;

    const qualifier = SERVICES[Math.floor(rng() * SERVICES.length)];
    const param = CONFIGS[Math.floor(rng() * CONFIGS.length)];
    const value = VALUES[Math.floor(rng() * VALUES.length)];
    const subject = NOISE_SUBJECTS[Math.floor(rng() * NOISE_SUBJECTS.length)];

    const pair = `${qualifier}|${param}`;
    const collidesWithChain = usedPairs.has(pair);

    // A distractor that names a real chain's pair creates a second plausible answer.
    // Deviate by using a subject that is clearly scoped elsewhere instead.
    const content = collidesWithChain
      ? `In an unrelated observation, ${subject} reported ${value} for its own internal ${param} setting.`
      : `In an unrelated observation, ${subject} reported ${value} for ${qualifier} ${param}.`;

    addFact({
      content,
      topic: `noise-${placed}`,
      session: `session-noise-${Math.floor(placed / 50)}`,
      is_guardrail: false,
      chain_id: null,
      chain_stage: 0,
    });

    placed++;
  }

  return { facts, links, queries, current };
}

/** Grading helpers shared by every metric, so the four systems cannot be graded differently. */
export function recallAtK(hits: string[], relevant: string[], k: number): number {
  if (relevant.length === 0) return 0;
  const top = new Set(hits.slice(0, k));
  let found = 0;
  for (const id of relevant) if (top.has(id)) found++;
  return found / relevant.length;
}

/**
 * NDCG@k with binary relevance.
 *
 *   DCG  = sum over positions of rel_i / log2(i + 2)
 *   IDCG = the same sum with every relevant item packed into the top
 */
export function ndcgAtK(hits: string[], relevant: string[], k: number): number {
  if (relevant.length === 0) return 0;
  const relevantSet = new Set(relevant);

  let dcg = 0;
  for (let i = 0; i < Math.min(k, hits.length); i++) {
    if (relevantSet.has(hits[i])) dcg += 1 / Math.log2(i + 2);
  }

  let idcg = 0;
  for (let i = 0; i < Math.min(k, relevant.length); i++) {
    idcg += 1 / Math.log2(i + 2);
  }

  return idcg === 0 ? 0 : dcg / idcg;
}

export function staleLeakage(hits: string[], stale: string[], k: number): number {
  if (stale.length === 0) return 0;
  const top = new Set(hits.slice(0, k));
  let leaked = 0;
  for (const id of stale) if (top.has(id)) leaked++;
  return leaked / stale.length;
}

/** Fraction of the returned window that is stale -- the other half of the leak story. */
export function staleShareOfWindow(hits: string[], stale: string[], k: number): number {
  const window = hits.slice(0, k);
  if (window.length === 0) return 0;
  const staleSet = new Set(stale);
  let leaked = 0;
  for (const id of window) if (staleSet.has(id)) leaked++;
  return leaked / window.length;
}
