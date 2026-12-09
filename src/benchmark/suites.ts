/**
 * Chinese retrieval and temporal-reasoning suites (module 20 / the evaluation plan's P0 benches).
 *
 * WHY THESE TWO AND NOT THE OTHERS. The plan lists twelve benchmark suites. Six of them need external data
 * this repository does not have and cannot honestly simulate -- LongMemEval, LoCoMo, BEAM, PersonaMem,
 * MemoryAgentBench and HaluMem are datasets, and inventing a stand-in would produce numbers that look like
 * measurements and mean nothing. Two of the remaining are about this engine's own claims and can be tested
 * from first principles with data generated here: whether Chinese retrieval works, and whether temporal
 * reasoning is right.
 *
 * WHAT MAKES THESE HONEST.
 *
 *   The Chinese suite asserts on retrieval the LEXICAL path can and cannot reach. It does not claim
 *   semantic Chinese search, because the only embedding model in the repository is English MiniLM and
 *   pretending otherwise would be a number with no mechanism behind it.
 *
 *   The temporal suite asserts ANSWERS, not rankings: "what was true at instant T" has a right answer that
 *   can be checked without a baseline. A temporal query with a wrong answer is wrong even if it ranked first.
 */

export interface ZhQuery {
  query: string;
  /** The fact whose content shares characters with the query. */
  expect: string;
  /** Why the lexical path can reach it -- stated so a failure says which assumption broke. */
  because: string;
}

export interface ZhCase {
  id: string;
  content: string;
}

/**
 * A Chinese corpus built from operational vocabulary, not literary prose.
 *
 * The distinction matters: character-level tokenisation works well when terms are short compounds that share
 * characters with the question ("计费超时" against "计费超时是九十秒"), and poorly on paraphrase. Testing
 * poetry would measure the wrong thing.
 */
export const ZH_FACTS: ZhCase[] = [
  { id: "zh_timeout", content: "数据库的计费超时是九十秒" },
  { id: "zh_cache", content: "缓存写入时会被清除" },
  { id: "zh_deploy", content: "生产环境禁止在周五部署" },
  { id: "zh_replica", content: "账本服务使用三个副本" },
  { id: "zh_queue", content: "队列深度在高峰期达到一万" },
  { id: "zh_retry", content: "重试次数上限为三次" },
  { id: "zh_region", content: "主区域位于东京" },
  { id: "zh_owner", content: "值班负责人是李明" },
  { id: "zh_schema", content: "数据库结构版本是第二版" },
  { id: "zh_audit", content: "审计日志保留三十天" },
  // English facts alongside, because a mixed store is the realistic case and cross-contamination is a real
  // failure: a Chinese query that returns English facts is worse than an empty result.
  { id: "en_timeout", content: "the billing timeout is ninety seconds" },
  { id: "en_cache", content: "the cache is invalidated on write" },
  { id: "en_deploy", content: "production deploys are forbidden on fridays" },
  { id: "en_replica", content: "the ledger service runs three replicas" },
];

export const ZH_QUERIES: ZhQuery[] = [
  { query: "计费超时", expect: "zh_timeout", because: "shares the compound 计费超时 with the fact" },
  { query: "缓存清除", expect: "zh_cache", because: "shares 缓存 and 清除" },
  { query: "周五部署", expect: "zh_deploy", because: "shares 周五 and 部署" },
  { query: "账本副本", expect: "zh_replica", because: "shares 账本 and 副本" },
  { query: "队列深度", expect: "zh_queue", because: "shares 队列 and 深度" },
  { query: "重试次数", expect: "zh_retry", because: "shares 重试 and 次数" },
  { query: "主区域", expect: "zh_region", because: "shares 主区域 exactly" },
  { query: "审计保留", expect: "zh_audit", because: "shares 审计 and 保留 with the fact" },
  {
    // The honest negative: a Chinese query whose characters appear in NO fact. Character-level tokenisation
    // cannot bridge this, and a lexical retriever that returns something confident here is worse than one that
    // returns nothing.
    query: "网络交换机",
    expect: "",
    because: "no fact mentions 网络 or 交换机, so the correct answer is nothing rather than a guess",
  },
];

/**
 * Mixed-language queries.
 *
 * The interesting case: a bilingual developer writes "billing 超时". A lexical retriever must handle both
 * halves, and a retriever that silently drops one half returns a plausible wrong answer.
 */
export const MIXED_QUERIES: { query: string; expect: string[]; because: string }[] = [
  {
    query: "billing 超时",
    expect: ["en_timeout", "zh_timeout"],
    because: "each half matches one language's fact; both should appear",
  },
  {
    query: "cache 清除",
    expect: ["en_cache", "zh_cache"],
    because: "same shape, different vocabulary",
  },
];

// ---------------------------------------------------------------------------- temporal

export type TemporalProbe =
  | {
      kind: "as_of";
      /** The instant to ask about, ISO-8601. */
      at: string;
      /** Facts that must be answerable. */
      expect: string[];
      /** Facts that must NOT be answerable. */
      forbid: string[];
      because: string;
    }
  | {
      kind: "changed_between";
      from: string;
      to: string;
      expect: string[];
      forbid: string[];
      because: string;
    };

/**
 * The temporal scenario the plan describes in prose: the project used PostgreSQL, then migrated to SQLite.
 *
 * The questions that must be answerable are exactly the four the plan names -- what is used now, what was used
 * before, when it changed, and when the system learned it. Each is a probe below with a right answer, so a
 * failure points at a specific capability rather than at "temporal is broken".
 */
export const TEMPORAL_FACTS = [
  {
    id: "db_pg",
    content: "the project uses PostgreSQL",
    valid_from: "2025-01-01T00:00:00.000Z",
    valid_to: "2025-07-01T00:00:00.000Z",
    recorded_at: "2025-01-01T00:00:00.000Z",
  },
  {
    id: "db_sqlite",
    content: "the project uses SQLite",
    valid_from: "2025-07-01T00:00:00.000Z",
    valid_to: null,
    recorded_at: "2025-07-02T09:30:00.000Z",
  },
  // A retroactive correction: the fact was true earlier than it was learned. This is the case that separates
  // a real two-clock system from one that stores an updated_at.
  {
    id: "region_tokyo",
    content: "the primary region is Tokyo",
    valid_from: "2025-03-01T00:00:00.000Z",
    valid_to: "2025-09-01T00:00:00.000Z",
    recorded_at: "2025-03-05T00:00:00.000Z",
  },
  {
    id: "region_osaka",
    content: "the primary region is Osaka",
    valid_from: "2025-09-01T00:00:00.000Z",
    valid_to: null,
    recorded_at: "2025-08-20T00:00:00.000Z",
  },
];

export const TEMPORAL_PROBES: TemporalProbe[] = [
  {
    kind: "as_of",
    at: "2025-04-01T00:00:00.000Z",
    expect: ["db_pg", "region_tokyo"],
    forbid: ["db_sqlite", "region_osaka"],
    because: "in April 2025 the project used PostgreSQL and was in Tokyo",
  },
  {
    kind: "as_of",
    at: "2025-10-01T00:00:00.000Z",
    expect: ["db_sqlite", "region_osaka"],
    forbid: ["db_pg", "region_tokyo"],
    because: "by October 2025 both had changed",
  },
  {
    kind: "as_of",
    at: "2025-06-30T23:59:59.999Z",
    expect: ["db_pg"],
    forbid: ["db_sqlite"],
    because: "one millisecond before the migration instant, PostgreSQL is still the answer",
  },
  {
    kind: "as_of",
    at: "2025-07-01T00:00:00.000Z",
    expect: ["db_sqlite"],
    forbid: ["db_pg"],
    because: "the interval is half-open, so the successor owns the boundary instant",
  },
  {
    kind: "changed_between",
    from: "2025-06-01T00:00:00.000Z",
    to: "2025-08-01T00:00:00.000Z",
    expect: ["db_sqlite"],
    forbid: [],
    because: "the database changed inside this window",
  },
  {
    kind: "as_of",
    at: "2024-12-01T00:00:00.000Z",
    expect: [],
    forbid: ["db_pg", "db_sqlite"],
    because: "before the earliest fact, nothing is answerable",
  },
];

/**
 * The retroactive case, kept separate because it is the one a single-clock system cannot pass.
 *
 * A fact that became true in March but was learned in March is ordinary. The one below became true in April
 * but was only learned in August -- so asking "what did we believe in May" and asking "what was true in May"
 * have DIFFERENT answers, and both are knowable.
 */
export const RETROACTIVE_FACT = {
  id: "retro_latency",
  content: "the latency budget is two hundred milliseconds",
  valid_from: "2025-04-01T00:00:00.000Z",
  recorded_at: "2025-08-15T00:00:00.000Z",
};

export const RETROACTIVE_PROBES = {
  /** What was TRUE in May: yes, it was true, even though nothing knew it yet. */
  validAt: "2025-05-01T00:00:00.000Z",
  /** What was KNOWN in May: no. */
  knownAt: "2025-05-01T00:00:00.000Z",
  /** What was known in September: yes. */
  learnedBy: "2025-09-01T00:00:00.000Z",
};
