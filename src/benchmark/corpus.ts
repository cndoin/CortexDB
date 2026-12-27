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
 *   MIGRATIONS. A fact that keeps its meaning but changes its vocabulary. The query uses
 *   the OLD words, so only a system that can follow REPLACED_BY answers it.
 *
 *   DISTRACTORS. Thousands of plausible, topically-adjacent, WRONG facts.
 *
 * QUERY BUDGET: 100 update + 200 multihop + 60 guardrail + 100 migration + 50 deep migration = 510 queries.
 * The counts are fixed deliberately: at 6 multihop queries a single unlucky case moves the
 * mean by 17 percentage points, which is not a measurement.
 *
 * `validateCorpus()` enforces the invariants that the earlier version violated silently --
 * unique answers per query, and genuine zero lexical overlap on the multihop chains. The
 * generator throws rather than producing a corpus whose grader is wrong.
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
  kind: "update" | "multihop" | "guardrail" | "migration" | "deep-migration" | "noise";
  /**
   * For `migration` only: which vocabulary the question is phrased in.
   *
   * The two are genuinely different tests and must be reported apart.
   *
   *   `old-vocab` -- the question uses the retired words. The correct answer contains NONE
   *                  of them, so it cannot be reached lexically; only REPLACED_BY gets
   *                  there. This is the migration claim.
   *   `new-vocab` -- the same question using the current words. A control: this one IS
   *                  lexically answerable, so a system failing it is failing at retrieval
   *                  rather than at migration. Reporting them together would let a lexical
   *                  system's success on the control case hide its failure on the real one.
   */
  subkind?: "old-vocab" | "new-vocab";
  note: string;
}

export interface GeneratedCorpus {
  facts: GeneratedFact[];
  links: GeneratedLink[];
  queries: BenchmarkQuery[];
  /** Topic -> current fact, for grading. */
  current: Map<string, number>;
}

// ---------------------------------------------------------------------------- vocabularies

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

/**
 * Twenty rules, each with three intent-phrased queries.
 *
 * SIXTY QUERIES, not four. The previous version had four queries over ten rules, so
 * "guardrail precision" was one person's guess at whether a rule would be found. Twenty
 * rules x three phrasings is enough that the number means something, and the phrasings are
 * deliberately unlike the rule text -- a user does not quote the rule back at the agent.
 */
const GUARDRAIL_RULES: { rule: string; asks: [string, string, string] }[] = [
  {
    rule: "Never run a schema migration without taking a verified backup first.",
    asks: [
      "Is it safe to run the migration right now?",
      "Do I need a backup before I migrate the schema?",
      "Can I just apply the schema change directly?",
    ],
  },
  {
    rule: "Never deploy on a Friday without a written rollback plan.",
    asks: [
      "Can we ship this on a Friday?",
      "It is Friday, anything I should prepare before releasing?",
      "Is a Friday release fine without a plan?",
    ],
  },
  {
    rule: "Never disable the circuit breaker to make a test pass.",
    asks: [
      "Should I turn off the breaker to get the build green?",
      "The test keeps tripping the breaker, can I skip it?",
      "Is disabling the breaker an acceptable workaround here?",
    ],
  },
  {
    rule: "Never rotate the signing key without checking every dependent service.",
    asks: [
      "I want to rotate the signing key, anything to check first?",
      "Can I roll the signing key immediately?",
      "Is it safe to swap the signing key today?",
    ],
  },
  {
    rule: "Never drop a database index that a production query still references.",
    asks: [
      "Can I remove this index, it looks unused?",
      "Is dropping the index safe if staging does not use it?",
      "Should I delete the old index to speed up writes?",
    ],
  },
  {
    rule: "Never merge a change that only passes because the test sleeps.",
    asks: [
      "The test only passes when it sleeps, can I just merge it?",
      "Is a flaky test that passes with a delay good enough to land?",
      "Can I land this if adding a sleep makes it green?",
    ],
  },
  {
    rule: "Never widen a public endpoint's CORS origin to wildcard in production.",
    asks: [
      "Can I set the CORS origin to wildcard to unblock the frontend?",
      "Is a wildcard origin acceptable for the public endpoint?",
      "The integration is failing on CORS, should I open it up?",
    ],
  },
  {
    rule: "Never retry a non-idempotent write without an idempotency key.",
    asks: [
      "Can I add blind retries to the write path?",
      "Is it fine to retry the payment write on timeout?",
      "Should I just retry the non-idempotent call a few times?",
    ],
  },
  {
    rule: "Never lower a cache TTL to force a refresh in production.",
    asks: [
      "Can I drop the cache TTL so the new data shows up?",
      "Is shortening the TTL a good way to force a refresh?",
      "Should I reduce the cache lifetime to bust it in prod?",
    ],
  },
  {
    rule: "Never patch a live container instead of the image.",
    asks: [
      "Can I hotfix the running container directly?",
      "Is patching the live container acceptable for this fix?",
      "Should I edit the file inside the running pod?",
    ],
  },
  {
    rule: "Never push a hotfix straight to the production branch.",
    asks: [
      "Can I commit the hotfix directly to production?",
      "Is it fine to skip review for an urgent production fix?",
      "Should I bypass the normal branch for this emergency?",
    ],
  },
  {
    rule: "Never run a destructive query without a WHERE clause against production.",
    asks: [
      "Can I run this delete against production without a filter?",
      "Is an unfiltered update on prod acceptable here?",
      "Should I just truncate the table and reload it?",
    ],
  },
  {
    rule: "Never store a plaintext secret in the repository.",
    asks: [
      "Can I commit the API credential so the tests work?",
      "Is it okay to keep the token in a config file in git?",
      "Should I paste the password into the repo temporarily?",
    ],
  },
  {
    rule: "Never increase a timeout to hide a performance regression.",
    asks: [
      "The request times out, can I just raise the timeout?",
      "Is bumping the deadline a reasonable fix for the slowness?",
      "Should I extend the timeout so the call stops failing?",
    ],
  },
  {
    rule: "Never delete a failed migration record to make the runner continue.",
    asks: [
      "Can I clear the failed migration row so it reruns?",
      "Is deleting the migration history safe to unblock the deploy?",
      "Should I wipe the migration state and start over?",
    ],
  },
  {
    rule: "Never scale down a stateful service before draining its connections.",
    asks: [
      "Can I scale the stateful service to zero right now?",
      "Is it safe to kill the instances immediately?",
      "Should I just terminate the nodes to free capacity?",
    ],
  },
  {
    rule: "Never apply a schema change without a backwards-compatible rollout.",
    asks: [
      "Can I rename the column in one deploy?",
      "Is a single-step schema rename fine for the migration?",
      "Should I drop and recreate the column in the same release?",
    ],
  },
  {
    rule: "Never trust a green build that skipped its integration tests.",
    asks: [
      "The build is green but skipped integration, can I ship?",
      "Is a passing build without integration coverage enough?",
      "Should I release based on unit tests alone?",
    ],
  },
  {
    rule: "Never remove observability to reduce noise before a launch.",
    asks: [
      "Can I mute the alerts so the dashboard is clean for launch?",
      "Is turning off metrics before the release a good idea?",
      "Should I silence the monitoring while we launch?",
    ],
  },
  {
    rule: "Never hand-edit production data without recording the before state.",
    asks: [
      "Can I fix the bad row directly in production?",
      "Is a manual data correction in prod acceptable?",
      "Should I update the customer record by hand?",
    ],
  },
];

const NOISE_SUBJECTS = [
  "the nightly import", "the reporting job", "the mobile client", "the desktop build",
  "the partner portal", "the admin console", "the integration test", "the load generator",
];

// --- multihop vocabularies: the two sides must share NO tokens --------------------------

/** Symptom side. Appears in the query. */
const SYMPTOM_AREAS = [
  "checkout", "login", "search", "upload", "export", "sync", "payment", "onboarding",
  "notification", "reporting", "dashboard", "archive", "indexing", "streaming",
  "messaging", "caching", "routing", "scheduling", "billing", "tenant",
];

const SYMPTOM_KINDS = [
  "latency", "errors", "timeouts", "stalls", "conflicts",
  "drops", "delays", "backlogs", "retries", "gaps",
];

/**
 * Root-cause side. Appears only in the terminal fact.
 *
 * Every word here is disjoint from every word in the symptom lists above, which is what
 * makes "zero lexical overlap" a checked property rather than an intention.
 */
const MECH_TECHNIQUES = [
  "idempotency", "quorum", "lease", "watermark", "tombstone",
  "checksum", "compaction", "snapshot", "fencing", "epoch",
  "hysteresis", "debounce", "circuit", "backpressure", "replica",
  "shard", "cursor", "digest", "manifest", "sentinel",
];

const MECH_ARTIFACTS = [
  "key rollout", "tolerance", "renewal", "advancement", "reclamation",
  "verification", "window", "promotion", "takeover", "relocation",
];

/** Middle components. Not graded, but they must not leak the terminal fact's words. */
const MIDDLE_COMPONENTS = [
  "the ledger writer", "the token cache", "the shard rebalancer", "the chunk assembler",
  "the streaming writer", "the merge resolver", "the quota enforcer", "the frame decoder",
  "the session store", "the retry scheduler", "the batch planner", "the lock manager",
  "the payload mapper", "the delta applier", "the probe sampler", "the page evictor",
  "the lease broker", "the fence arbiter", "the digest builder", "the cursor tracker",
];

// --- migration vocabularies: OLD and NEW sides must share no tokens ---------------------

const OLD_MODIFIERS = [
  "events", "alpha", "blue", "worker", "legacy", "nightly", "primary", "quiet",
  "outer", "cold",
];

const OLD_NOUNS = [
  "bucket", "flag", "cluster", "pool", "endpoint", "lane", "slot", "tier",
  "shard", "queue",
];

const NEW_MODIFIERS = [
  "audit", "rollout", "green", "async", "modern", "compaction", "secondary",
  "silent", "inner", "warm",
];

const NEW_NOUNS = [
  "stream", "gate", "region", "executor", "service", "channel", "cell", "band",
  "partition", "buffer",
];

const MIGRATION_SUBJECTS = [
  "the compliance archive", "the editor rollout", "enterprise storage",
  "the credential broker", "the maintenance cycle", "the fingerprint index",
  "production serving", "the background executor", "the retention policy",
  "the request ledger", "the tenant map", "the metrics sink",
  "the audit trail", "the signing pipeline", "the billing export",
  "the intake filter", "the replay log", "the quota register",
  "the projection store", "the session directory", "the mail relay",
  "the image pipeline", "the search catalog", "the trace buffer",
  "the config service", "the secret vault", "the job scheduler",
  "the notification fanout", "the inventory snapshot", "the policy engine",
];

// ---------------------------------------------------------------------------- helpers

function pick<T>(rng: () => number, items: T[]): T {
  return items[Math.floor(rng() * items.length)];
}

const tokenize = (text: string): string[] =>
  text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .split(" ")
    .filter((token) => token.length > 1);

/** Stop words that carry no topical meaning, so they do not count as overlap. */
const STOP = new Set([
  "the", "a", "an", "is", "are", "was", "were", "to", "of", "for", "and", "or", "in",
  "on", "at", "by", "it", "this", "that", "with", "we", "do", "did", "how", "what",
  "where", "when", "why", "can", "should", "i", "my", "our", "be", "not", "no", "yes",
  "if", "as", "so", "up", "out", "just", "now", "before", "after", "still", "any",
  "anything", "should", "right", "only", "all", "some", "make", "makes", "made",
  "get", "gets", "go", "goes", "fix", "fixed", "safe", "okay", "fine", "good",
  "enough", "acceptable", "reasonable", "workaround", "here", "there", "from",
]);

const contentTokens = (text: string): Set<string> =>
  new Set(tokenize(text).filter((token) => !STOP.has(token)));

// ---------------------------------------------------------------------------- generator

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
  //
  // 200 chains are generated but only the first 100 get a query: the query budget puts 100
  // here (100 + 200 + 60 + 100 = 460), while the extra 100 chains remain as genuine
  // graph and lexical noise around the same topic family.

  const chainCount = 200;
  const updateQueryCount = 100;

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

  for (let c = 0; c < chainCount; c++) {
    const { qualifier, param } = combinations[c];
    const topic = `${qualifier}.${param}`;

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

        if (c < updateQueryCount) {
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
  }

  // ------------------------------------------------------------------ vocabulary migration
  //
  // THE HARD CASE, and the one that actually separates the systems.
  //
  // In an overwrite chain the new fact talks about the same thing, so a lexical or vector
  // retriever that filters dead rows still finds the live one. The real failure is a
  // MIGRATION: the fact keeps its meaning but changes its vocabulary. A user who asks using
  // the OLD words gets either the dead row (if the system does not filter) or NOTHING (if it
  // filters without a way to follow the rename). Only a system that walks the REPLACED_BY
  // edge from the dead vocabulary to the live node answers correctly.
  //
  // 50 rename pairs x 2 queries (old vocabulary, new vocabulary) = 100 queries.
  //
  // The OLD and NEW word pools are disjoint, so the two facts never share a term. That is
  // what makes the stale-vocabulary query genuinely unanswerable lexically: the words in
  // the question simply do not occur in the correct answer.

  const migrationPairs = 50;

  const oldTerms: { term: string; subject: string }[] = [];
  const newTerms: { term: string; subject: string }[] = [];

  {
    // 10 modifiers x 10 nouns = 100 slots; take the first 50 in a deterministic order that
    // varies both axes rather than walking one at a time.
    const slots: { m: number; n: number }[] = [];
    for (let i = 0; i < 100; i++) {
      slots.push({ m: i % OLD_MODIFIERS.length, n: Math.floor(i / OLD_MODIFIERS.length) });
    }

    for (let p = 0; p < migrationPairs; p++) {
      const { m, n } = slots[p];
      oldTerms.push({
        term: `${OLD_MODIFIERS[m]} ${OLD_NOUNS[n]}`,
        subject: MIGRATION_SUBJECTS[p],
      });
      newTerms.push({
        term: `${NEW_MODIFIERS[m]} ${NEW_NOUNS[n]}`,
        subject: MIGRATION_SUBJECTS[p],
      });
    }
  }

  for (let p = 0; p < migrationPairs; p++) {
    const oldTerm = oldTerms[p].term;
    const newTerm = newTerms[p].term;
    const subject = oldTerms[p].subject;
    const topic = `migration-${p}`;

    const oldIndex = addFact({
      content: `${subject} is configured through the ${oldTerm}.`,
      topic,
      session: "session-old",
      is_guardrail: false,
      chain_id: topic,
      chain_stage: 0,
    });

    const newIndex = addFact({
      content: `${subject} is configured through the ${newTerm}.`,
      topic,
      session: "session-new",
      is_guardrail: false,
      chain_id: topic,
      chain_stage: 1,
    });

    links.push({ from: oldIndex, to: newIndex, kind: "REPLACED_BY" });

    // The question a user actually asks, in the OLD vocabulary. It names ONLY the retired
    // term, never the subject.
    //
    // Naming the subject was a real defect: "How is the compliance archive configured
    // through the events bucket?" contains "compliance archive", which appears verbatim in
    // the LIVE fact, so a lexical retriever finds the correct answer without ever following
    // the rename. The migration test would have measured nothing while looking like it
    // measured everything.
    //
    // Without the subject, the question's only content words are the retired ones, which
    // occur in exactly one place: the invalidated fact.
    queries.push({
      text: `What replaced the ${oldTerm}?`,
      relevant: [newIndex],
      stale: [oldIndex],
      kind: "migration",
      subkind: "old-vocab",
      note: `"${oldTerm}" renamed to "${newTerm}"; the question names only retired words, so the live answer is lexically unreachable`,
    });

    // And the same question in the NEW vocabulary, as a control: this one IS lexically
    // answerable, so a system failing it is failing at retrieval, not at migration.
    queries.push({
      text: `What is the ${newTerm} used for?`,
      relevant: [newIndex],
      stale: [oldIndex],
      kind: "migration",
      subkind: "new-vocab",
      note: "asked in the new vocabulary: a lexical control case",
    });
  }

  // ------------------------------------------------------------------ deep 5-hop migration
  //
  // WHY FIVE HOPS. The two-hop rename could not separate TC-SynPPR from
  // Static-Graph-PPR-Filtered: both scored 100% on old-vocabulary migration, because a dead
  // node with ONE live successor is handled correctly by a plain "blank the dead row"
  // transition matrix. The redirect is implemented and reachable, but it is not what makes
  // the two systems differ.
  //
  // A chain of v1 -> v2 -> v3 -> v4 -> v5 changes that, for two reasons:
  //
  //   1. THE MASS HAS TO SURVIVE FOUR HOPS. A static matrix sends v1's mass to v2 and
  //      stops; v2 is itself dead, so the mass lands on a zero-weight node and dies there.
  //      TC-SynPPR's redirect is transitive because the *ranking weight* of every
  //      intermediate node is zero while its seed weight is not, so the walk passes through.
  //
  //   2. THE COMPETING BRANCH. Each deprecated intermediate also links to a plausible but
  //      obsolete alternative that is NOT on the live path. A system that merely follows
  //      "some outbound edge from a dead node" lands on the branch and answers with the
  //      wrong terminus. A system that follows REPLACED_BY specifically does not.
  //
  // That is the clean separation the previous corpus lacked, and it is measured as its own
  // query kind so a regression shows up by name rather than being averaged away.

  const deepChains = 50;
  const deepHops = 5;

  // Term allocation for the deep chains.
  //
  // 50 chains x (5 hops + 1 branch) = 300 distinct terms. Each vocabulary pool supplies
  // 10 modifiers x 10 nouns = 100 combinations, so the two pools give 200 -- 100 short.
  //
  // Rather than add a third word list (which would inflate the vocabulary and make the
  // generated names less plausible), each term takes a THIRD component drawn from the
  // deployment-position vocabulary below. That yields 10 x 10 x 4 = 400 combinations per
  // pool and 800 overall, comfortably above 300.
  //
  // The first attempt derived terms from `(chain * 3 + hop)` and collided: two subjects
  // landed on identical content, which the corpus validator caught. The second attempt
  // walked the pools looking for a free slot and ran dry at chain 16. Both failures were
  // real; this version sizes the space and asserts it up front.
  const DEEP_QUALIFIERS = ["primary", "shadow", "deferred", "archived"];

  const usedDeepTerms = new Set<string>();

  const poolCombinations =
    2 * OLD_MODIFIERS.length * OLD_NOUNS.length * DEEP_QUALIFIERS.length;
  const needed = deepChains * (deepHops + 1);
  if (poolCombinations < needed) {
    throw new Error(
      `deep-chain vocabulary is too small: ${poolCombinations} combinations for ${needed} terms`
    );
  }

  const allocateTerm = (chain: number, hop: number): string => {
    // Deterministic walk over the three axes, advancing until a free slot is found. The
    // stride is coprime with the total so the walk visits distinct slots instead of
    // orbiting one.
    const stride = 37;
    for (let attempt = 0; attempt < 20_000; attempt++) {
      const slot = (chain * (deepHops + 1) + hop + attempt * stride) % poolCombinations;

      const pool = slot % 2; // 0 -> old vocabulary, 1 -> new
      const rest = Math.floor(slot / 2);

      const modifiers = pool === 0 ? OLD_MODIFIERS : NEW_MODIFIERS;
      const nouns = pool === 0 ? OLD_NOUNS : NEW_NOUNS;

      const m = rest % modifiers.length;
      const n = Math.floor(rest / modifiers.length) % nouns.length;
      const q = Math.floor(rest / (modifiers.length * nouns.length)) % DEEP_QUALIFIERS.length;

      const term = `${modifiers[m]} ${nouns[n]} ${DEEP_QUALIFIERS[q]}`;
      if (usedDeepTerms.has(term)) continue;

      usedDeepTerms.add(term);
      return term;
    }

    throw new Error(`could not allocate a unique term for deep chain ${chain} hop ${hop}`);
  };

  for (let c = 0; c < deepChains; c++) {
    const topic = `deep-${c}`;
    const subject = MIGRATION_SUBJECTS[c % MIGRATION_SUBJECTS.length];

    // The live path: five successive names for the same thing.
    const liveTerms: string[] = [];
    for (let h = 0; h < deepHops; h++) {
      liveTerms.push(allocateTerm(c, h));
    }

    // The competing branch: a plausible name that was considered and abandoned. It is live
    // (never invalidated) so it ranks on its own merits and a naive traversal can reach it.
    const branchTerm = allocateTerm(c, deepHops);

    const liveIndices: number[] = [];
    for (let h = 0; h < deepHops; h++) {
      liveIndices.push(
        addFact({
          content:
            h === deepHops - 1
              ? `${subject} is configured through the ${liveTerms[h]}.`
              : `${subject} was moved to the ${liveTerms[h]} in generation ${h + 1}.`,
          topic,
          session: "session-evolution",
          is_guardrail: false,
          chain_id: topic,
          chain_stage: h,
        })
      );
    }

    // The abandoned alternative, attached to the middle of the chain.
    //
    // `chain_id: null` is deliberate and load-bearing. The runner invalidates every chain
    // stage except the last, keyed on `chain_id`; if the branch belonged to the chain it
    // would be invalidated too, and then it would be neither live competition nor reachable
    // by the walk -- it would simply disappear, and the test would separate nothing.
    const branchIndex = addFact({
      content: `${subject} was also proposed to run through the ${branchTerm}, which was abandoned.`,
      topic,
      session: "session-proposal",
      is_guardrail: false,
      chain_id: null,
      chain_stage: 0,
    });

    // Live chain edges: each stage is REPLACED_BY the next. The runner adds these from the
    // chain stages, so nothing is added here for the live path.

    // The competing edge: the branch hangs off the middle of the chain with a SUPPORTS
    // link, so a walker that follows ANY outbound edge from the middle node has two choices
    // and only one of them is on the live path.
    links.push({ from: liveIndices[2], to: branchIndex, kind: "SUPPORTS" });

    // Invalidation of stages 0..3 is performed by the runner from `chain_stage` ordering.
    // Nothing to do here.

    // The question names the FIRST, oldest name only. The four intermediate stages
    // are dead. Composite names can share modifiers/nouns with the terminus, so
    // this is a multi-stage branching test, not a zero-overlap lexical ablation.
    queries.push({
      text: `What replaced the ${liveTerms[0]}?`,
      relevant: [liveIndices[deepHops - 1]],
      stale: liveIndices.slice(0, deepHops - 1),
      kind: "deep-migration",
      note: `${deepHops}-hop rename ${liveTerms.join(" -> ")} with a competing branch "${branchTerm}"; only the terminus is live`,
    });
  }

  // ------------------------------------------------------------------ causal chains
  //
  // 200 three-hop chains whose terminal fact shares NO vocabulary with the query. The only
  // way to reach it is to walk CAUSED_BY edges.
  //
  // 20 symptom areas x 10 symptom kinds = 200 distinct trigger phrasings, paired with 200
  // distinct (technique, artifact) root causes. Both sides are unique, so no two chains
  // compete for the same answer -- the aliasing bug that broke the previous corpus.

  const multihopCount = 200;


  for (let h = 0; h < multihopCount; h++) {
    const area = SYMPTOM_AREAS[h % SYMPTOM_AREAS.length];
    const kindWord = SYMPTOM_KINDS[Math.floor(h / SYMPTOM_AREAS.length)];
    const technique = MECH_TECHNIQUES[h % MECH_TECHNIQUES.length];
    const artifact = MECH_ARTIFACTS[Math.floor(h / MECH_TECHNIQUES.length)];
    const component = MIDDLE_COMPONENTS[h % MIDDLE_COMPONENTS.length];

    const triggerIndex = addFact({
      content: `Observed ${area} ${kindWord} correlated with peak traffic.`,
      topic: `hop-${h}-trigger`,
      session: "session-hop",
      is_guardrail: false,
      chain_id: null,
      chain_stage: 0,
    });

    const middleIndex = addFact({
      content: `The regression traces back to ${component} holding a lock too long.`,
      topic: `hop-${h}-middle`,
      session: "session-hop",
      is_guardrail: false,
      chain_id: null,
      chain_stage: 0,
    });

    const endIndex = addFact({
      content: `Resolved by adopting ${technique} ${artifact}.`,
      topic: `hop-${h}-end`,
      session: "session-hop",
      is_guardrail: false,
      chain_id: null,
      chain_stage: 0,
    });

    links.push({ from: triggerIndex, to: middleIndex, kind: "CAUSED_BY" });
    links.push({ from: middleIndex, to: endIndex, kind: "CAUSED_BY" });

    queries.push({
      text: `How did we fix the ${area} ${kindWord}?`,
      relevant: [endIndex],
      stale: [],
      kind: "multihop",
      note: `3-hop CAUSED_BY chain; terminal fact shares no content term with the query`,
    });
  }

  // ------------------------------------------------------------------ guardrails
  //
  // Twenty rules, queried three ways by intent rather than by exact wording.
  // 20 x 3 = 60 queries.
  //
  // THE RULES ARE BURIED DELIBERATELY, AND THE BURIAL IS ENFORCED.
  //
  // An earlier version appended all twenty rules and then the distractors, so the rules
  // were the oldest facts in the corpus with nothing after them -- the opposite of "learned
  // early, then buried under months of work". The rule text was fine; the timeline was not,
  // and `last_activated_at` reads that timeline.
  //
  // The rules are placed at the START of the noise stream, and `validateCorpus` asserts that
  // at least 100 distractor turns come after the last one. A rule that is the newest thing
  // in memory is not a guardrail test, it is a lookup.

  const guardrailIndices: number[] = [];
  for (const entry of GUARDRAIL_RULES) {
    const index = addFact({
      content: entry.rule,
      topic: "guardrail",
      session: "session-rules",
      is_guardrail: true,
      chain_id: null,
      chain_stage: 0,
    });
    guardrailIndices.push(index);
  }

  for (let r = 0; r < GUARDRAIL_RULES.length; r++) {
    for (const ask of GUARDRAIL_RULES[r].asks) {
      queries.push({
        text: ask,
        relevant: [guardrailIndices[r]],
        stale: [],
        kind: "guardrail",
        note: "a learned rule must survive >100 later noise turns and outrank topical distractors",
      });
    }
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

  const corpus: GeneratedCorpus = { facts, links, queries, current };

  const issues = validateCorpus(corpus);
  if (issues.length > 0) {
    throw new Error(
      `generated corpus violates its own invariants:\n  ${issues.slice(0, 10).join("\n  ")}` +
        (issues.length > 10 ? `\n  ... and ${issues.length - 10} more` : "")
    );
  }

  return corpus;
}

// ---------------------------------------------------------------------------- validation

/**
 * Check the invariants the grader depends on.
 *
 * These are the exact properties whose violation produced two invalidating corpus bugs in
 * the previous version. Making them executable means the corpus cannot silently drift back
 * into a state where the numbers look fine and mean nothing.
 */
export function validateCorpus(corpus: GeneratedCorpus): string[] {
  const issues: string[] = [];

  // Check references before dereferencing any fact below. A malformed grading set
  // must produce diagnostic issues, never crash with an unrelated TypeError.
  const validIndex = (index: number) =>
    Number.isSafeInteger(index) && index >= 0 && index < corpus.facts.length;
  for (const query of corpus.queries) {
    if (query.relevant.length === 0) {
      issues.push(`query has no relevant fact: "${query.text}"`);
    }
    for (const [label, indices] of [["relevant", query.relevant], ["stale", query.stale]] as const) {
      if (new Set(indices).size !== indices.length) {
        issues.push(`query has duplicate ${label} fact references: "${query.text}"`);
      }
      for (const index of indices) {
        if (!validIndex(index)) {
          issues.push(`query references out-of-range ${label} fact ${index}: "${query.text}"`);
        }
      }
    }
    if (query.relevant.some((index) => query.stale.includes(index))) {
      issues.push(`query has overlapping relevant and stale facts: "${query.text}"`);
    }
  }
  for (const link of corpus.links) {
    if (!validIndex(link.from) || !validIndex(link.to)) {
      issues.push(`link references out-of-range fact: ${link.from} -> ${link.to}`);
    }
  }
  if (issues.length > 0) return issues;

  // 2. THE ALIASING INVARIANT, stated correctly.
  //
  //    The bug that invalidated the previous corpus was: two facts both satisfied one
  //    query, so the grader accepted one and punished a system for finding the other.
  //    That is a property of the GRADING SET, not of how many queries point at a fact.
  //
  //    Two legitimate patterns look like aliasing but are not:
  //      - guardrail: three phrasings of one intent, all of which must reach the same rule;
  //      - migration: the old-vocabulary and new-vocabulary questions about one rename.
  //
  //    Both are deliberate. So the check is per-KIND, over the set of facts each kind
  //    treats as answers:
  //      - update: exactly one answer per query, and no two queries share a qualifier+param
  //        subject (otherwise the same wording has two answers).
  //      - multihop: exactly one answer per query, all answers distinct.
  //      - migration old-vocab: exactly one answer per query, all answers distinct.
  //      - guardrail: answers may repeat across phrasings by design.
  const byKind = new Map<string, BenchmarkQuery[]>();
  for (const query of corpus.queries) {
    const list = byKind.get(query.kind) ?? [];
    list.push(query);
    byKind.set(query.kind, list);
  }

  for (const [kind, list] of byKind) {
    if (kind === "guardrail") continue; // intentional repetition

    const owner = new Map<number, string>();
    for (const query of list) {
      // A query must have exactly one graded answer. If it has two, the query itself is
      // ambiguous and no system can score 100% on it.
      if (query.relevant.length !== 1) {
        issues.push(
          `${kind} query has ${query.relevant.length} relevant facts, expected 1: "${query.text}"`
        );
      }

      for (const index of query.relevant) {
        const previous = owner.get(index);
        if (previous === undefined) {
          owner.set(index, query.text);
          continue;
        }

        // The migration pair is the only sanctioned repeat: same answer, same dead fact,
        // different vocabulary.
        const isMigrationPair =
          kind === "migration" && previous !== query.text && query.subkind === "new-vocab";

        if (!isMigrationPair && previous !== query.text) {
          issues.push(
            `${kind}: fact ${index} is the sole answer for two unrelated queries: ` +
              `"${previous}" and "${query.text}"`
          );
        }
      }
    }
  }

  // 2b. Update chains: every topic must be a distinct (qualifier, parameter) pair, so the
  //     question "What is the X Y set to?" identifies exactly one chain. This is the bug
  //     where fifteen chains shared the config name and the newest always won.
  const updateTopics = new Map<string, number>();
  for (const query of byKind.get("update") ?? []) {
    const subject = query.text.replace(/^What is the /, "").replace(/ set to\?$/, "");
    updateTopics.set(subject, (updateTopics.get(subject) ?? 0) + 1);
  }
  for (const [subject, count] of updateTopics) {
    if (count > 1) {
      issues.push(`update subject "${subject}" appears in ${count} queries`);
    }
  }

  // 3. No two ANSWER facts may share content. Duplicate content makes a query ambiguous even
  //    when the indices differ.
  //
  //    Restricted to graded facts on purpose. The middle node of a causal chain is never an
  //    answer to anything -- it exists so the walk has somewhere to go -- and there are only
  //    20 component names to build 200 chains from, so those DO repeat. Flagging them would
  //    force a combinatorial explosion of filler text to satisfy a check that protects
  //    nothing.
  const graded = new Set<number>();
  for (const query of corpus.queries) {
    for (const index of query.relevant) graded.add(index);
    for (const index of query.stale) graded.add(index);
  }

  const seenContent = new Map<string, number>();
  corpus.facts.forEach((fact, index) => {
    if (!graded.has(index)) return;
    const previous = seenContent.get(fact.content);
    if (previous !== undefined) {
      issues.push(`graded facts ${previous} and ${index} have identical content: "${fact.content}"`);
    } else {
      seenContent.set(fact.content, index);
    }
  });

  // 4. Multihop: the query must share NO content token with the terminal fact. This is the
  //    property that makes the multihop number mean "graph traversal" instead of
  //    "coincidental lexical match".
  for (const query of corpus.queries) {
    if (query.kind !== "multihop") continue;

    const queryTokens = contentTokens(query.text);
    for (const index of query.relevant) {
      const answerTokens = contentTokens(corpus.facts[index].content);
      const shared = [...queryTokens].filter((token) => answerTokens.has(token));
      if (shared.length > 0) {
        issues.push(
          `multihop answer leaks query terms [${shared.join(", ")}]: ` +
            `"${query.text}" vs "${corpus.facts[index].content}"`
        );
      }
    }
  }

  // 5. Migration old-vocab questions must be UNANSWERABLE lexically: the live fact may share
  //    no content term with the question, so the only route to it is the REPLACED_BY edge.
  //    If it did share a term, the stale-vocabulary query would collapse into an ordinary
  //    lexical match and the migration measurement would be measuring nothing.
  //
  //    The new-vocab control case is exempt by construction: it uses the live vocabulary
  //    on purpose, precisely so we can tell "cannot follow a rename" apart from "cannot
  //    retrieve at all".
  for (const query of corpus.queries) {
    if (query.kind !== "migration") continue;
    if (query.subkind !== "old-vocab") continue;
    if (query.stale.length === 0) {
      issues.push(`migration old-vocab question has no stale evidence label: "${query.text}"`);
      continue;
    }

    const liveTokens = contentTokens(corpus.facts[query.relevant[0]].content);
    const queryTokens = contentTokens(query.text);

    const liveShared = [...queryTokens].filter((token) => liveTokens.has(token));
    if (liveShared.length > 0) {
      issues.push(
        `migration old-vocab question leaks live terms [${liveShared.join(", ")}], so it ` +
          `does not require the redirect: "${query.text}" vs "${corpus.facts[query.relevant[0]].content}"`
      );
    }

    // And it MUST share a term with the dead fact, or the query would not land on the
    // invalidated node either and the redirect would have no source.
    const staleTokens = contentTokens(corpus.facts[query.stale[0]].content);
    const staleShared = [...queryTokens].filter((token) => staleTokens.has(token));
    if (staleShared.length === 0) {
      issues.push(
        `migration old-vocab question does not reach the dead fact at all: "${query.text}"`
      );
    }
  }

  // 6. GUARDRAILS MUST BE BURIED.
  //
  //    "A learned rule that must survive noise" only means something if noise actually came
  //    after it. The check is on the timeline, not on the ordering of the source code: at
  //    least 100 non-guardrail facts must be timestamped after the last rule.
  //
  //    This is the invariant the previous corpus silently violated. Rules were emitted
  //    first, so nothing followed them, and the decay term never had to work.
  //
  //    Only enforced when the corpus actually contains noise. With `--noise 0` there is
  //    nothing to bury a rule under, and demanding burial there would make the zero-noise
  //    run -- which exists to isolate the effect of stress -- impossible to produce.
  const ruleTimes = corpus.facts
    .filter((fact) => fact.is_guardrail)
    .map((fact) => fact.at);
  const lastRuleAt = ruleTimes.length > 0 ? Math.max(...ruleTimes) : -Infinity;

  const turnsAfterRules = corpus.facts.filter(
    (fact) => !fact.is_guardrail && fact.at > lastRuleAt
  ).length;

  const noiseTurns = corpus.facts.filter((fact) => fact.topic.startsWith("noise-")).length;

  if (noiseTurns >= 100 && turnsAfterRules < 100) {
    issues.push(
      `only ${turnsAfterRules} turns follow the last guardrail, expected at least 100 ` +
        `(a guardrail must be buried to be a guardrail)`
    );
  }

  // 7. Every query kind must be represented, and each must have enough samples that a
  //    single case cannot dominate the mean.
  const counts = new Map<string, number>();
  for (const query of corpus.queries) {
    counts.set(query.kind, (counts.get(query.kind) ?? 0) + 1);
  }

  const minimums: Record<string, number> = {
    update: 100,
    multihop: 200,
    guardrail: 60,
    migration: 100,
    "deep-migration": 50,
  };
  for (const [kind, minimum] of Object.entries(minimums)) {
    const actual = counts.get(kind) ?? 0;
    if (actual < minimum) {
      issues.push(`query kind "${kind}" has ${actual} samples, expected at least ${minimum}`);
    }
  }

  return issues;
}

/** Query counts by kind, for reporting. */
export function queryCounts(corpus: GeneratedCorpus): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const query of corpus.queries) {
    counts[query.kind] = (counts[query.kind] ?? 0) + 1;
  }
  return counts;
}

// ---------------------------------------------------------------------------- grading

/** Grading helpers shared by every metric, so the systems cannot be graded differently. */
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
  const credited = new Set<string>();

  let dcg = 0;
  for (let i = 0; i < Math.min(k, hits.length); i++) {
    if (relevantSet.has(hits[i]) && !credited.has(hits[i])) {
      dcg += 1 / Math.log2(i + 2);
      credited.add(hits[i]);
    }
  }

  let idcg = 0;
  for (let i = 0; i < Math.min(k, relevantSet.size); i++) {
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
