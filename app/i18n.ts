/**
 * Bilingual UI strings for the Inspector (module 19: 中英文界面).
 *
 * WHY A TABLE AND NOT AN i18n LIBRARY. The Inspector is one page with a fixed vocabulary. `react-i18next` would add a
 * runtime, a provider, a suspense boundary and a dependency to translate about ninety strings -- and the project's whole
 * premise is that it installs and runs locally with nothing extra. A record and a function is the honest size of this
 * problem.
 *
 * THE RULE THAT IS EASY TO GET WRONG: a missing translation must be VISIBLE, not silent. A key that falls back to
 * English in the Chinese UI is a bug someone should see during review, not something to paper over with a default --
 * so `translate` returns a marked string rather than the key, and a test asserts the two tables have the same keys.
 *
 * What is deliberately NOT translated: status codes, JSON field names, memory ids, edge kind names, and the `DENY` /
 * `UNDECIDED` verdicts. Those are values an operator greps for in a log or types into a query. Translating them would
 * make the UI disagree with the API it is inspecting, which is the one thing an inspector must never do.
 */

export type Locale = "en" | "zh";

export const LOCALES: readonly Locale[] = ["en", "zh"] as const;

/** Every string the Inspector renders, keyed so a missing entry is a type error rather than a blank panel. */
export interface Strings {
  // Shell
  readonly appTitle: string;
  readonly appSubtitle: string;
  readonly localeLabel: string;
  readonly themeLight: string;
  readonly themeDark: string;
  readonly refresh: string;
  readonly loading: string;
  readonly error: string;
  readonly empty: string;

  // Tabs
  readonly tabGraph: string;
  readonly tabContext: string;
  readonly tabTimeline: string;
  readonly tabCommits: string;
  readonly tabConflicts: string;
  readonly tabBenchmark: string;
  readonly tabVerify: string;
  readonly tabDiff: string;
  readonly tabComparison: string;

  // Stats
  readonly statFacts: string;
  readonly statLive: string;
  readonly statInvalidated: string;
  readonly statEdges: string;
  readonly statCommits: string;

  // Retrieval
  readonly retrieveHeading: string;
  readonly retrievePlaceholder: string;
  readonly retrieveButton: string;
  readonly retrieveWalking: string;
  readonly rankedHeading: string;
  readonly seedsHeading: string;
  readonly redirectsHeading: string;
  readonly redirectsNone: string;
  readonly convergenceHeading: string;
  readonly iterationsLabel: string;
  readonly residualLabel: string;

  // Compiler
  readonly compileHeading: string;
  readonly compilePlaceholder: string;
  readonly compileButton: string;
  readonly budgetLabel: string;
  readonly tokenCountLabel: string;
  readonly omittedHeading: string;
  readonly omittedHint: string;

  // Timeline
  readonly timelineHeading: string;
  readonly timelineLive: string;
  readonly timelineDead: string;
  readonly timelineEdges: string;
  readonly timelineRollback: string;

  // Commits
  readonly commitsHeading: string;
  readonly commitsEmpty: string;

  // Conflicts
  readonly conflictsHeading: string;
  readonly conflictsRefresh: string;
  readonly conflictsEmpty: string;

  // Benchmark
  readonly benchmarkHeading: string;
  readonly benchmarkMissing: string;

  // Verify
  readonly verifyHeading: string;
  readonly verifyPlaceholder: string;
  readonly verifyButton: string;
  readonly verifyVerdictLabel: string;

  // Diff
  readonly diffHeading: string;
  readonly diffBefore: string;
  readonly diffAfter: string;
  readonly diffRun: string;
  readonly diffAdded: string;
  readonly diffRemoved: string;
  readonly diffChanged: string;
  readonly diffUnchanged: string;
}

const EN: Strings = {
  appTitle: "CortexDB Inspector",
  appSubtitle: "Local-first temporal memory for AI agents",
  localeLabel: "Language",
  themeLight: "Light",
  themeDark: "Dark",
  refresh: "Refresh",
  loading: "Loading",
  error: "Error",
  empty: "Nothing to show",

  tabGraph: "Graph",
  tabContext: "Context",
  tabTimeline: "Timeline",
  tabCommits: "Commits",
  tabConflicts: "Conflicts",
  tabBenchmark: "Benchmark",
  tabVerify: "Guardrail",
  tabDiff: "Diff",
  tabComparison: "Retrieval",

  statFacts: "Facts",
  statLive: "Live",
  statInvalidated: "Invalidated",
  statEdges: "Edges",
  statCommits: "Commits",

  retrieveHeading: "Retrieval",
  retrievePlaceholder: "Ask the memory a question",
  retrieveButton: "Retrieve",
  retrieveWalking: "walking",
  rankedHeading: "Ranked",
  seedsHeading: "Seeds",
  redirectsHeading: "Invalidated nodes that received mass",
  redirectsNone: "None. No invalidated node received mass from this query.",
  convergenceHeading: "Convergence",
  iterationsLabel: "iterations",
  residualLabel: "residual",

  compileHeading: "Context compiler",
  compilePlaceholder: "Task for the compiler",
  compileButton: "Compile",
  budgetLabel: "Token budget",
  tokenCountLabel: "tokens",
  omittedHeading: "Omitted",
  omittedHint: "Raise the budget or page the omissions to see these.",

  timelineHeading: "Two clocks",
  timelineLive: "Valid now",
  timelineDead: "No longer valid",
  timelineEdges: "Relations",
  timelineRollback: "Rollback preview",

  commitsHeading: "Commit ledger",
  commitsEmpty: "No commits recorded yet.",

  conflictsHeading: "Fact conflicts",
  conflictsRefresh: "Refresh",
  conflictsEmpty: "No conflicting facts on the same subject and property.",

  benchmarkHeading: "Benchmark",
  benchmarkMissing: "Run npm run benchmark to produce BENCHMARK_RESULTS.json.",

  verifyHeading: "Policy verification",
  verifyPlaceholder: "Action to verify, e.g. reorder the imports in main.ts",
  verifyButton: "Verify",
  verifyVerdictLabel: "Verdict",

  diffHeading: "Compare two points in time",
  diffBefore: "Before",
  diffAfter: "After",
  diffRun: "Compare",
  diffAdded: "Added",
  diffRemoved: "Removed",
  diffChanged: "Changed",
  diffUnchanged: "Unchanged",
};

const ZH: Strings = {
  appTitle: "CortexDB 检视台",
  appSubtitle: "面向 AI Agent 的本地优先时间记忆",
  localeLabel: "语言",
  themeLight: "浅色",
  themeDark: "深色",
  refresh: "刷新",
  loading: "加载中",
  error: "错误",
  empty: "暂无内容",

  tabGraph: "图谱",
  tabContext: "上下文",
  tabTimeline: "时间线",
  tabCommits: "提交",
  tabConflicts: "冲突",
  tabBenchmark: "基准",
  tabVerify: "策略",
  tabDiff: "对比",
  tabComparison: "检索对比",

  statFacts: "事实",
  statLive: "有效",
  statInvalidated: "已失效",
  statEdges: "关系",
  statCommits: "提交",

  retrieveHeading: "检索",
  retrievePlaceholder: "向记忆提问",
  retrieveButton: "检索",
  retrieveWalking: "传播中",
  rankedHeading: "排序结果",
  seedsHeading: "种子",
  redirectsHeading: "收到概率质量的失效节点",
  redirectsNone: "没有。本次查询没有把概率质量传给任何失效节点。",
  convergenceHeading: "收敛",
  iterationsLabel: "次迭代",
  residualLabel: "残差",

  compileHeading: "上下文编译器",
  compilePlaceholder: "交给编译器的任务",
  compileButton: "编译",
  budgetLabel: "Token 预算",
  tokenCountLabel: "个 token",
  omittedHeading: "被省略",
  omittedHint: "提高预算或分页取回被省略的内容。",

  timelineHeading: "双时钟",
  timelineLive: "当前有效",
  timelineDead: "已不再有效",
  timelineEdges: "关系",
  timelineRollback: "回滚预览",

  commitsHeading: "提交账本",
  commitsEmpty: "尚未记录任何提交。",

  conflictsHeading: "事实冲突",
  conflictsRefresh: "刷新",
  conflictsEmpty: "同一主语与属性上没有被保留的冲突事实。",

  benchmarkHeading: "基准",
  benchmarkMissing: "运行 npm run benchmark 以生成 BENCHMARK_RESULTS.json。",

  verifyHeading: "策略验证",
  verifyPlaceholder: "待验证的动作，例如 reorder the imports in main.ts",
  verifyButton: "验证",
  verifyVerdictLabel: "裁决",

  diffHeading: "对比两个时间点",
  diffBefore: "之前",
  diffAfter: "之后",
  diffRun: "对比",
  diffAdded: "新增",
  diffRemoved: "移除",
  diffChanged: "变更",
  diffUnchanged: "未变",
};

const TABLES: Record<Locale, Strings> = { en: EN, zh: ZH };

/**
 * Read the locale from a raw value, defaulting to English.
 *
 * Accepts the forms a browser actually produces (`zh-CN`, `zh-Hans-CN`) by taking the primary subtag, because a user's
 * `navigator.language` is never the bare `zh` this table is keyed on.
 */
export function localeOf(raw: string | undefined | null): Locale {
  if (raw === undefined || raw === null) return "en";
  const primary = raw.trim().toLowerCase().split(/[-_]/)[0];
  return primary === "zh" ? "zh" : "en";
}

/** Every key, in the order the interface declares them. Used by the parity test. */
export function stringKeys(): ReadonlyArray<keyof Strings> {
  return Object.keys(EN) as Array<keyof Strings>;
}

/** The table for a locale. Exported so a caller can destructure once instead of calling `translate` per string. */
export function stringsFor(locale: Locale): Strings {
  return TABLES[locale];
}

/**
 * One string by key.
 *
 * A MISSING KEY RETURNS A MARKED VALUE rather than the key or an empty string. Rendering `⟦missing:tabGraph⟧` in the UI
 * is a bug a reviewer sees; rendering nothing, or the raw key, hides it. Since `Strings` is a closed interface a missing
 * key is a compile error in the tables themselves -- this guard is for the case where a locale is loaded from outside
 * the type system, which is exactly when it would otherwise go unnoticed.
 */
export function translate(locale: Locale, key: keyof Strings): string {
  // `unknown` first, deliberately: this is the one place that reaches around the closed `Strings` interface, and the
  // cast should look as suspicious as it is. Every other caller is checked against the interface.
  const table = TABLES[locale] as unknown as Record<string, string | undefined>;
  const value = table[key];
  if (value === undefined) {
    // FAIL LOUDLY IN THE VALUE, not by throwing: a UI that blanks a panel because one label is missing is worse than
    // one that shows a marked label a reviewer will notice.
    return "[missing:" + String(key) + "]";
  }
  return value;
}

/**
 * The other locale. Used by the toggle, which must always be able to switch rather than cycling through a list.
 */
export function otherLocale(locale: Locale): Locale {
  return locale === "en" ? "zh" : "en";
}
