"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import {
  Network,
  Search,
  GitCommitVertical,
  Package,
  BarChart3,
  CircleDot,
  CircleSlash,
  ShieldAlert,
  ArrowRight,
  RotateCcw,
  AlertTriangle,
  Check,
  ShieldCheck,
  ShieldX,
  Play,
  GitCompareArrows,
  Settings,
} from "lucide-react";

import { localeOf, otherLocale, stringsFor, type Locale } from "./i18n.js";
import { otherMode, resolveMode, type ThemeMode } from "./theme.js";
import RetrievalComparison from "./retrieval-comparison";
import PortabilityPanel from "./portability-panel";
import PolicyPanel from "./policy-panel";
import ModelPanel from "./model-panel";
import DatabaseStatusPanel from "./database-status-panel";
import TokenUsagePanel from "./token-usage-panel";
import CandidateReviewPanel from "./candidate-review-panel";
import GraphExplorer from "./graph-explorer";

/** Short local time for a timeline label: date plus minute, no seconds. */
function shortTime(iso: string): string {
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return iso;
  return at.toLocaleString(undefined, {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
}

type Tab = "graph" | "timeline" | "commits" | "context" | "conflicts" | "benchmark" | "verify" | "diff" | "comparison" | "management";
type ManagementTab = "portability" | "policies" | "models" | "tokens" | "database" | "candidates";

interface RollbackPreview {
  commitId: number;
  commits: { id: number; message: string }[];
  changes: { target: string; summary: string }[];
  receipt: string;
}

interface MemoryNode {
  id: string;
  content: string;
  valid_from: string;
  invalidated_at: string | null;
  topic: string;
  is_guardrail: boolean;
  activity: number;
}

interface Edge {
  id: number;
  from: string;
  to: string;
  kind: string;
  weight: number;
  coactivation_count: number;
}

interface Ranked {
  position: number;
  id: string;
  content: string;
  score: number;
  rawScore: number;
  seedScore: number;
  activity: number;
  via: string;
  is_guardrail: boolean;
}

interface Frame {
  iteration: number;
  residual: number;
  mass: number;
  top: string;
}

interface RetrieveResult {
  query: string;
  iterations: number;
  converged: boolean;
  residual: number;
  took_ms: number;
  frames: Frame[];
  seeds: { id: string; seedScore: number; activity: number; content: string }[];
  redirects: { from: string; to: string; energy: number; from_content: string; to_content: string }[];
  ranked: Ranked[];
}

interface Commit {
  id: number;
  hash: string;
  message: string;
  created_at: string;
  parent_id: number | null;
  op_count: number;
}

interface CompiledBlock {
  kind: string;
  tokens: number;
  items: { id: string; content: string; score: number }[];
}

interface CompileResult {
  text: string;
  tokens: number;
  count_mode: "tokenizer" | "estimated";
  max_tokens: number;
  blocks: CompiledBlock[];
  omitted: { id: string; content: string; reason: string }[];
  deduplicated: string[];
}

interface BenchKindEntry {
  recall_at_5: number;
  recall_at_10: number;
  ndcg_at_10: number;
  mrr: number;
  stale_leakage_pct: number;
  count: number;
}

interface BenchSystem {
  name: string;
  description: string;
  tier: "fair" | "unfiltered" | "ours";
  recall_at_5: number;
  recall_at_10: number;
  ndcg_at_10: number;
  mrr: number;
  stale_leakage_pct: number;
  stale_share_of_window_pct: number;
  /** A rule taking the top rank on a non-guardrail query. Zero is the only acceptable value. */
  guardrail_hijack_rate_pct: number;
  mean_ms: number;
  p50_ms: number;
  p95_ms: number;
  p99_ms: number;
  by_kind: Record<string, BenchKindEntry>;
}

interface VerdictEntry {
  tier: "fair" | "unfiltered" | "all";
  metric: string;
  winner: string;
  margin_vs_next: number;
  outcome: "win" | "tie" | "loss";
  beats_all_baselines: boolean;
}

interface BenchPayload {
  available: boolean;
  message?: string;
  corpus?: Record<string, unknown>;
  cutoffs?: { shallow: number; primary: number };
  systems?: BenchSystem[];
  verdict?: VerdictEntry[];
}

const EDGE_COLOR: Record<string, string> = {
  CAUSED_BY: "text-blue-400",
  SUPPORTS: "text-emerald-400",
  CONSTRAINED_BY: "text-amber-400",
  REPLACED_BY: "text-rose-400",
};

export default function Inspector() {
  const [verifyAction_, setVerifyAction_] = useState("git push --force origin main");
  const [verifyScope, setVerifyScope] = useState({ project: "", environment: "", principal: "" });
  const [verifyResult, setVerifyResult] = useState<{
    verdict: "PASS" | "WARN" | "BLOCKED" | "REQUIRE_CONFIRMATION" | "UNDECIDED";
    enforced: boolean;
    interpretation: string;
    action: string;
    violations: {
      ruleId: string;
      ruleText: string;
      severity: "block" | "warn" | "info";
      kind: string;
      matched: string;
      pattern: string;
      explanation: string;
    }[];
    notices: string[];
    skippedScopedRules: number;
  } | null>(null);
  const [verifyRules, setVerifyRules] = useState<
    {
      id: string;
      text: string;
      severity: "block" | "warn" | "info";
      enforceable: boolean;
    }[]
  >([]);
  const [verifyBusy, setVerifyBusy] = useState(false);

  // Version diff state (module 19). Both bounds start empty so the route applies its own defaults; a hardcoded
  // range here would silently disagree with the server about what "last week" means.
  interface DiffSummary {
    id: string;
    content: string;
    topic: string;
    is_guardrail: boolean;
    valid_from: string;
    valid_to: string | null;
  }
  interface DiffResult {
    before: string;
    after: string;
    counts: {
      before: number;
      after: number;
      added: number;
      removed: number;
      changed: number;
      unchanged: number;
    };
    added: DiffSummary[];
    removed: DiffSummary[];
    changed: { from: DiffSummary; to: DiffSummary; topic: string; content_changed: boolean }[];
    unchanged: DiffSummary[];
  }
  const [diffBefore, setDiffBefore] = useState("");
  const [diffAfter, setDiffAfter] = useState("");
  const [diffBusy, setDiffBusy] = useState(false);
  const [diffResult, setDiffResult] = useState<DiffResult | null>(null);

  const runDiff = useCallback(async () => {
    if (diffBusy) return;
    setDiffBusy(true);
    setDiffResult(null);
    setError(null);
    try {
      const params = new URLSearchParams();
      // A datetime-local input yields "2026-06-01T12:00" with no zone. `new Date()` parses that as LOCAL time,
      // which is what the user picked, so converting through Date is the correct reading rather than an accident.
      if (diffBefore !== "") params.set("before", new Date(diffBefore).toISOString());
      if (diffAfter !== "") params.set("after", new Date(diffAfter).toISOString());
      const response = await fetch(`/api/diff?${params.toString()}`, { cache: "no-store" });
      const body = (await response.json()) as DiffResult & { error?: string };
      if (!response.ok || body.error) {
        setError(body.error ?? "Version comparison failed. Try again.");
      } else {
        setDiffResult(body);
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setDiffBusy(false);
    }
  }, [diffBefore, diffAfter, diffBusy]);

  const runVerify = useCallback(async () => {
    if (verifyBusy || !verifyAction_.trim()) return;
    setVerifyBusy(true);
    setVerifyResult(null);
    setError(null);
    try {
      const response = await fetch("/api/verify", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: verifyAction_,
          ...Object.fromEntries(Object.entries(verifyScope).filter(([, value]) => value.trim())),
        }),
      });
      const data = await response.json();
      if (response.ok) {
        setVerifyResult(data);
        if (Array.isArray(data.rules)) setVerifyRules(data.rules);
      } else {
        setError(data.error ?? "Verification failed. Try again.");
      }
    } catch {
      setError("Verification failed. No current verdict. Try again.");
    } finally {
      setVerifyBusy(false);
    }
  }, [verifyAction_, verifyScope, verifyBusy]);

  const [conflicts, setConflicts] = useState<{
    conflicts: {
      kind: string;
      severity: "critical" | "warning" | "info";
      subject: string;
      because: string;
      overlap_start: string;
      overlap_end: string | null;
      left: { nodeId: string; attribute: string; value: string; negated: boolean; authority: string };
      right: { nodeId: string; attribute: string; value: string; negated: boolean; authority: string };
      suggestion: { action: string; keep?: string; rationale: string; confidence: number };
    }[];
    undecided: { left: string; right: string; subject: string | null; reason: string }[];
    unparsed: string[];
    counts: { critical: number; warning: number; info: number };
    examined: number;
    note?: string;
  } | null>(null);
  const [conflictsBusy, setConflictsBusy] = useState(false);

  const [aliasRows, setAliasRows] = useState("");
  const [scanError, setScanError] = useState("");
  const [directoryRevision, setDirectoryRevision] = useState<number | null>(null);
  // The editor mounts one render before its initial fetch starts. Keep the
  // draft locked until a persisted revision has actually been loaded.
  const aliasesLocked = conflictsBusy || directoryRevision === null || (conflicts === null && !scanError);
  const loadConflicts = useCallback(async (mode: "reload" | "preview" | "save" = "reload") => {
    setConflictsBusy(true);
    try {
      setScanError("");
      const entities = aliasRows.split(/\r?\n/).filter(row => row.trim()).map(row => {
        const [id, ...aliases] = row.split(/[,，]/).map(name => name.trim());
        return { id, aliases };
      });
      const response = await fetch("/api/conflicts", mode !== "reload" ? {
        method: mode === "save" ? "PUT" : "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify(mode === "save" ? { entities, revision: directoryRevision } : entities),
      } : undefined);
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || "Scan failed");
      if (data.directory) {
        setDirectoryRevision(data.directory.revision);
        setAliasRows(data.directory.entities.map((item: { id: string; aliases: string[] }) =>
          [item.id, ...item.aliases].join(", ")).join("\n"));
      }
      setConflicts(data);
    } catch (error) {
      setScanError(error instanceof Error ? error.message : "Scan failed");
      setConflicts(null);
    } finally {
      setConflictsBusy(false);
    }
  }, [aliasRows, directoryRevision]);
  const [tab, setTab] = useState<Tab>("graph");
  // The locale starts from the browser's own value rather than defaulting to English: a Chinese user opening this page
  // should not have to find a toggle first. It is read once on mount because a client component cannot read
  // `navigator` during the server render, and re-reading it on every render would fight the user's choice.
  const [locale, setLocale] = useState<Locale>("en");
  useEffect(() => {
    setLocale(localeOf(typeof navigator === "undefined" ? undefined : navigator.language));
  }, []);
  const t = stringsFor(locale);

  // Match the server render during hydration. Browser preferences can change
  // button text and icon labels, not just <html> styling, so reading storage in
  // the initial render causes a React hydration mismatch. Only persist after
  // the mount-time preference has been read; otherwise the default overwrites it.
  const [mode, setMode] = useState<ThemeMode>("dark");
  const [themeReady, setThemeReady] = useState(false);
  useEffect(() => {
    let stored: string | null = null;
    try {
      stored = localStorage.getItem("cortexdb.theme");
    } catch {
      // Storage can be disabled, in which case use the browser preference.
    }
    const systemPrefersDark = typeof window.matchMedia === "function"
      ? window.matchMedia("(prefers-color-scheme: dark)").matches : undefined;
    setMode(resolveMode(stored, systemPrefersDark));
    setThemeReady(true);
  }, []);

  useEffect(() => {
    if (!themeReady) return;
    document.documentElement.dataset.theme = mode;
    try {
      localStorage.setItem("cortexdb.theme", mode);
    } catch {
      // A browser with storage disabled is not a reason to fail to render.
    }
  }, [mode, themeReady]);

  const [inventoryState, setInventoryState] = useState<"loading" | "ready" | "error">("loading");
  const inventoryRequest = useRef(0);
  const [nodes, setNodes] = useState<MemoryNode[]>([]);
  const [edges, setEdges] = useState<Edge[]>([]);
  const [stats, setStats] = useState({ nodes: 0, live: 0, invalidated: 0, edges: 0, commits: 0 });
  const [error, setError] = useState<string | null>(null);

  const [query, setQuery] = useState("Where do compliance records get written?");
  const [result, setResult] = useState<RetrieveResult | null>(null);
  const [busy, setBusy] = useState(false);

  const [context, setContext] = useState<CompileResult | null>(null);
  const [budget, setBudget] = useState(300);
  const [managementTab, setManagementTab] = useState<ManagementTab>("portability");

  const [commitsState, setCommitsState] = useState<"loading" | "ready" | "error">("loading");
  const commitsRequest = useRef(0);
  const [commits, setCommits] = useState<Commit[]>([]);
  const [rollbackMessage, setRollbackMessage] = useState<string | null>(null);
  const [rollbackPreview, setRollbackPreview] = useState<RollbackPreview | null>(null);
  const [rollbackBusy, setRollbackBusy] = useState(false);
  const [correction, setCorrection] = useState<MemoryNode | null>(null);
  const [correctedText, setCorrectedText] = useState("");
  const [correcting, setCorrecting] = useState(false);
  const [corrected, setCorrected] = useState(false);

  const [bench, setBench] = useState<BenchPayload | null>(null);

  const loadMemories = useCallback(async () => {
    const request = ++inventoryRequest.current;
    setInventoryState("loading");
    try {
      const response = await fetch("/api/memories", { cache: "no-store" });
      if (!response.ok) throw new Error("Memory inventory unavailable");
      const data = await response.json();
      if (!Array.isArray(data.nodes) || !Array.isArray(data.edges) || !data.stats ||
          !["nodes", "live", "invalidated", "edges", "commits"].every(key =>
            Number.isSafeInteger(data.stats[key]) && data.stats[key] >= 0)) {
        throw new Error("Invalid memory inventory");
      }
      if (request !== inventoryRequest.current) return;
      setNodes(data.nodes);
      setEdges(data.edges);
      setStats(data.stats);
      setInventoryState("ready");
    } catch {
      if (request !== inventoryRequest.current) return;
      setNodes([]);
      setEdges([]);
      setInventoryState("error");
    }
  }, []);

  const loadCommits = useCallback(async () => {
    const request = ++commitsRequest.current;
    setCommitsState("loading");
    try {
      const response = await fetch("/api/commits?limit=40", { cache: "no-store" });
      if (!response.ok) throw new Error("Commit history unavailable");
      const data = await response.json();
      if (!Array.isArray(data.commits)) throw new Error("Invalid commit history");
      if (request !== commitsRequest.current) return;
      setCommits(data.commits);
      setCommitsState("ready");
    } catch {
      if (request !== commitsRequest.current) return;
      setCommits([]);
      setRollbackPreview(null);
      setCommitsState("error");
    }
  }, []);

  useEffect(() => {
    // Loaded on first open rather than on mount: the detector parses every live node, and a
    // visitor who never opens this panel should not pay for it.
    if (tab === "conflicts" && conflicts === null && !conflictsBusy && !scanError) loadConflicts();
  }, [tab, conflicts, conflictsBusy, loadConflicts, scanError]);

  useEffect(() => {
    loadMemories();
    loadCommits();
    fetch("/api/verify", { cache: "no-store" })
      .then((r) => r.json())
      .then((data) => {
        if (Array.isArray(data.rules)) setVerifyRules(data.rules);
      })
      .catch(() => undefined);
    fetch("/api/benchmark", { cache: "no-store" })
      .then((r) => r.json())
      .then(setBench)
      .catch(() => undefined);
  }, [loadMemories, loadCommits]);

  async function runRetrieve() {
    if (busy) return;
    setBusy(true);
    setResult(null);
    setError(null);
    try {
      const response = await fetch("/api/retrieve", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ query, topK: 10 }),
      });
      const data = await response.json();
      if (!response.ok) {
        setError(data.error ?? "retrieval failed");
        return;
      }
      setResult(data);
    } catch {
      setError(isChinese ? "检索失败，请重试。" : "Retrieval failed. Try again.");
    } finally {
      setBusy(false);
    }
  }

  async function runCompile() {
    if (busy) return;
    setBusy(true);
    setContext(null);
    setError(null);
    try {
      const response = await fetch("/api/compile", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ query, max_tokens: budget }),
      });
      const data = await response.json();
      if (!response.ok) {
        setError(data.error ?? "compilation failed");
        return;
      }
      setContext(data);
    } catch {
      setError(isChinese ? "编译上下文失败，请重试。" : "Context compilation failed. Try again.");
    } finally {
      setBusy(false);
    }
  }

  async function doRollback(commitId: number, receipt?: string) {
    setRollbackMessage(null);
    setRollbackPreview(null);
    setError(null);
    setRollbackBusy(true);
    try {
      const response = await fetch("/api/commits", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: receipt ? "rollback" : "rollback-preview", commit_id: commitId, receipt }),
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error);
      if (receipt) {
        setRollbackMessage(isChinese ? `已回滚 ${data.undone} 个提交，逆序执行 ${data.ops} 项操作。` : `Reverted ${data.undone} commit(s), replaying ${data.ops} operation(s) in reverse.`);
        refreshManagementData();
      } else {
        setRollbackPreview(data);
      }
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setRollbackBusy(false);
    }
  }

  function beginCorrection(node: MemoryNode) {
    setError(null);
    setCorrected(false);
    setCorrection(node);
    setCorrectedText(node.content);
    setTab("timeline");
  }

  async function applyCorrection() {
    if (!correction) return;
    setError(null);
    setCorrecting(true);
    try {
      const response = await fetch("/api/memories", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "correct", id: correction.id, original: correction.content, content: correctedText }),
      });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error);
      setCorrection(null);
      setCorrected(true);
      refreshManagementData();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setCorrecting(false);
    }
  }

  const refreshManagementData = () => {
    setConflicts(null);
    void loadMemories();
    void loadCommits();
  };
  const isChinese = locale === "zh";
  const managementTabs = [
    ["portability", isChinese ? "导入导出" : "Import & export"],
    ["policies", isChinese ? "策略" : "Policies"],
    ["candidates", isChinese ? "候选审批" : "Candidate review"],
    ["models", isChinese ? "模型" : "Models"],
    ["tokens", isChinese ? "Token 统计" : "Token usage"],
    ["database", isChinese ? "数据库状态" : "Database status"],
  ] as const;

  const liveNodes = nodes.filter((node) => node.invalidated_at === null);
  const deadNodes = nodes.filter((node) => node.invalidated_at !== null);

  return (
    <div className="flex h-screen w-full flex-col overflow-hidden">
      <header className="flex shrink-0 flex-wrap items-center gap-2 border-b border-line px-4 py-2.5 sm:gap-3">
        <span className="flex h-6 w-6 items-center justify-center rounded-md border border-blue-500/30 bg-blue-500/15 text-blue-400 shadow-sm">
          <Network size={13} />
        </span>
        <span className="text-xs font-bold uppercase tracking-[0.12em] text-text" title={t.appSubtitle}>
          CortexDB
        </span>
        <span className="rounded-full border border-blue-500/30 bg-blue-500/10 px-2 py-0.5 text-[10px] font-medium tracking-wide text-blue-400">
          TC-SynPPR · 2.0 Beta
        </span>
        {/*
          The toggle shows the language it switches TO, not the current one -- a button labelled with what it already is
          reads as a status, and users click it expecting nothing to happen. The `lang` attribute is set so a screen
          reader pronounces the new strings correctly rather than in the previous language's voice.
        */}
        <button
          data-testid="locale-toggle"
          lang={otherLocale(locale)}
          onClick={() => setLocale(otherLocale(locale))}
          title={t.localeLabel}
          className="rounded-md border border-line/60 bg-panel/60 px-2 py-0.5 text-[10px] font-medium uppercase tracking-wide text-muted hover:border-accent hover:text-text"
        >
          {otherLocale(locale) === "zh" ? "中文" : "EN"}
        </button>
        {/* Labelled with the mode it switches TO, for the same reason as the language toggle above. */}
        <button
          data-testid="theme-toggle"
          disabled={!themeReady}
          onClick={() => setMode(otherMode(mode))}
          title={mode === "dark" ? t.themeLight : t.themeDark}
          aria-label={mode === "dark" ? t.themeLight : t.themeDark}
          className="rounded-md border border-line/60 bg-panel/60 px-2 py-0.5 text-[10px] font-medium uppercase tracking-wide text-muted hover:border-accent hover:text-text"
        >
          {mode === "dark" ? t.themeLight : t.themeDark}
        </button>

        <span data-testid="stats" className="flex basis-full flex-wrap items-center gap-2 text-[11px] font-mono text-muted sm:ml-auto sm:basis-auto">
          {inventoryState === "ready" ? <>
          <span className="flex items-center gap-1.5 rounded-full border border-emerald-500/25 bg-emerald-500/10 px-2.5 py-0.5 text-emerald-400">
            <CircleDot size={9} />
            {stats.live} {t.statLive.toLowerCase()}
          </span>
          <span className="flex items-center gap-1.5 rounded-full border border-rose-500/25 bg-rose-500/10 px-2.5 py-0.5 text-rose-400">
            <CircleSlash size={9} />
            {stats.invalidated} {t.statInvalidated.toLowerCase()}
          </span>
          <span className="rounded-full border border-line/40 bg-panel/70 px-2.5 py-0.5">
            {stats.edges} {t.statEdges.toLowerCase()}
          </span>
          <span className="rounded-full border border-line/40 bg-panel/70 px-2.5 py-0.5">
            {stats.commits} {t.statCommits.toLowerCase()}
          </span>
          </> : inventoryState === "loading"
            ? <span role="status">{isChinese ? "正在读取数据库…" : "Loading inventory…"}</span>
            : <span role="alert" className="flex flex-wrap items-center gap-2">
              {isChinese ? "无法读取数据库统计。" : "Memory inventory unavailable."}
              <button data-testid="inventory-retry" type="button" onClick={() => void loadMemories()} className="rounded border border-line px-2 py-1">
                {isChinese ? "重试" : "Retry"}
              </button>
            </span>}
        </span>
      </header>

      <nav className="flex shrink-0 gap-1 overflow-x-auto whitespace-nowrap border-b border-line bg-panel px-4 py-1.5">
        {(
          [
            ["graph", t.tabGraph, Network],
            ["context", t.tabContext, Package],
            ["timeline", t.tabTimeline, CircleDot],
            ["commits", t.tabCommits, GitCommitVertical],
            ["conflicts", t.tabConflicts, AlertTriangle],
            ["benchmark", t.tabBenchmark, BarChart3],
            ["comparison", t.tabComparison, Search],
            ["management", isChinese ? "管理" : "Management", Settings],
            ["verify", t.tabVerify, ShieldCheck],
            ["diff", t.tabDiff, GitCompareArrows],
          ] as [Tab, string, typeof Network][]
        ).map(([key, label, Icon]) => (
          <button
            key={key}
            data-testid={`tab-${key}`}
            onClick={() => setTab(key)}
            aria-pressed={tab === key}
            className={`flex items-center gap-1.5 rounded-md px-3 py-1.5 text-[11px] font-medium ${
              tab === key
                ? "bg-accent/15 text-accent shadow-xs ring-1 ring-accent/35"
                : "text-muted hover:bg-panel hover:text-text"
            }`}
          >
            <Icon size={11} />
            {label}
          </button>
        ))}
      </nav>

      {error ? (
        <div
          data-testid="error-banner"
          className="flex shrink-0 items-center gap-2 border-b border-red-900/50 bg-red-950/40 px-3 py-1 text-xs text-red-700"
        >
          <span className="font-semibold uppercase">{t.error}</span>
          <AlertTriangle size={11} /> {error}
          <button className="ml-auto underline" onClick={() => setError(null)}>
            dismiss
          </button>
        </div>
      ) : null}

      <main className="min-h-0 flex-1 overflow-y-auto p-3">
        {tab === "comparison" ? <RetrievalComparison locale={locale} /> : null}
        {tab === "management" && <div className="space-y-4">
          <nav aria-label={isChinese ? "管理面板" : "Management panels"} className="flex flex-wrap gap-2">
            {managementTabs.map(([key, label]) => <button key={key} aria-pressed={key === managementTab}
              data-testid={`management-${key}`} onClick={() => setManagementTab(key)}
              className={`rounded border border-line px-3 py-2 text-sm ${key === managementTab ? "bg-panel text-text font-semibold" : "text-muted"}`}>
              {label}
            </button>)}
          </nav>
          {managementTab === "portability" && <PortabilityPanel locale={locale} onImported={refreshManagementData} />}
          {managementTab === "policies" && <PolicyPanel locale={locale} onChanged={refreshManagementData} />}
          {managementTab === "candidates" && <CandidateReviewPanel locale={locale} onChanged={refreshManagementData} />}
          {managementTab === "models" && <ModelPanel locale={locale} />}
          {managementTab === "database" && <DatabaseStatusPanel locale={locale} />}
          {managementTab === "tokens" && <TokenUsagePanel locale={locale} />}
        </div>}
        {tab === "graph" ? (
          <div className="mx-auto max-w-6xl">
            <GraphExplorer locale={locale} mode={mode} />
            <div className="mb-3 flex gap-2">
              <input
                data-testid="query-input"
                disabled={busy}
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") runRetrieve();
                }}
                placeholder="Ask the memory a question"
                className="min-w-0 flex-1 rounded border border-line bg-panel px-3 py-1.5 text-[12px] text-text placeholder:text-faint outline-none focus:border-blue-600"
              />
              <button
                data-testid="run-retrieve"
                onClick={runRetrieve}
                disabled={busy}
                className="flex items-center gap-1.5 rounded bg-blue-600 px-4 py-1.5 text-[11px] font-medium text-white disabled:opacity-50"
              >
                <Search size={11} /> {busy ? "walking" : "Retrieve"}
              </button>
            </div>

            {!result ? (
              <div className="mt-16 text-center text-faint">
                <Network size={30} className="mx-auto mb-2 opacity-30" />
                <p className="text-xs">
                  Run a query to see the graph walk, the seeds it landed on, and why each
                  memory ranked where it did.
                </p>
              </div>
            ) : (
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                <div className="space-y-3 sm:col-span-2">
                  <section className="rounded border border-line bg-panel p-3">
                    <h3 className="mb-2 text-[10px] uppercase tracking-wider text-muted">
                      Ranked memories
                    </h3>
                    <ul data-testid="ranked-list" className="space-y-1">
                      {result.ranked.map((entry) => (
                        <li
                          key={entry.id}
                          data-testid={`ranked-${entry.id}`}
                          className="flex items-start gap-2 rounded border border-line/60 bg-ink px-2 py-1.5"
                        >
                          <span className="w-5 shrink-0 text-right text-[10px] font-medium text-faint">
                            {entry.position}
                          </span>
                          <span className="min-w-0 flex-1">
                            <span className="block text-[11px] leading-4 text-text">
                              {entry.content}
                            </span>
                            <span className="mt-0.5 flex items-center gap-2 text-[9px] text-faint">
                              <span className="font-mono">{entry.id}</span>
                              <span className="text-blue-500">via {entry.via}</span>
                              {entry.is_guardrail ? (
                                <span className="flex items-center gap-0.5 text-amber-500">
                                  <ShieldAlert size={7} /> guardrail
                                </span>
                              ) : null}
                            </span>
                          </span>
                          <span className="shrink-0 text-right">
                            <span className="block font-mono text-[10px] text-muted">
                              {entry.score.toFixed(5)}
                            </span>
                            <span className="block text-[8px] text-faint">
                              raw {entry.rawScore.toFixed(5)}
                            </span>
                          </span>
                        </li>
                      ))}
                    </ul>
                  </section>

                  <section className="rounded border border-line bg-panel p-3">
                    <h3 className="mb-2 flex items-center gap-1 text-[10px] uppercase tracking-wider text-muted">
                      <ArrowRight size={8} /> REPLACED_BY redirects that fired
                    </h3>
                    {result.redirects.length === 0 ? (
                      <p className="text-[10px] text-faint">
                        None. No invalidated node received mass from this query.
                      </p>
                    ) : (
                      <ul data-testid="redirect-list" className="space-y-1">
                        {result.redirects.map((redirect) => (
                          <li
                            key={`${redirect.from}-${redirect.to}`}
                            className="rounded border border-rose-900/40 bg-rose-950/20 px-2 py-1"
                          >
                            <div className="flex items-center gap-1.5 text-[10px]">
                              <span className="font-mono text-rose-400">{redirect.from}</span>
                              <ArrowRight size={8} className="text-faint" />
                              <span className="font-mono text-emerald-400">{redirect.to}</span>
                              <span className="ml-auto font-mono text-muted">
                                energy {redirect.energy.toFixed(6)}
                              </span>
                            </div>
                            <p className="mt-0.5 text-[9px] leading-3 text-faint">
                              {redirect.from_content} → {redirect.to_content}
                            </p>
                          </li>
                        ))}
                      </ul>
                    )}
                  </section>
                </div>

                <div className="space-y-3">
                  <section className="rounded border border-line bg-panel p-3">
                    <h3 className="mb-2 text-[10px] uppercase tracking-wider text-muted">
                      Power iteration
                    </h3>
                    <dl className="mb-2 space-y-0.5 text-[10px]">
                      <div className="flex justify-between">
                        <dt className="text-muted">iterations</dt>
                        <dd data-testid="iterations" className="font-mono text-text">
                          {result.iterations}
                        </dd>
                      </div>
                      <div className="flex justify-between">
                        <dt className="text-muted">converged</dt>
                        <dd
                          className={result.converged ? "text-emerald-400" : "text-amber-400"}
                        >
                          {result.converged ? "yes" : "no (max iterations)"}
                        </dd>
                      </div>
                      <div className="flex justify-between">
                        <dt className="text-muted">residual</dt>
                        <dd className="font-mono text-text">
                          {result.residual.toExponential(2)}
                        </dd>
                      </div>
                      <div className="flex justify-between">
                        <dt className="text-muted">took</dt>
                        <dd className="font-mono text-text">{result.took_ms} ms</dd>
                      </div>
                    </dl>

                    <div data-testid="residual-curve" className="space-y-0.5">
                      {result.frames.map((frame) => {
                        const max = Math.max(...result.frames.map((f) => f.residual), 1e-9);
                        const width = Math.max(2, (frame.residual / max) * 100);
                        return (
                          <div key={frame.iteration} className="flex items-center gap-1">
                            <span className="w-4 text-right text-[8px] text-faint">
                              {frame.iteration}
                            </span>
                            <div className="h-1.5 flex-1 rounded-sm bg-ink">
                              <div
                                className="h-full rounded-sm bg-blue-600"
                                style={{ width: `${width}%` }}
                              />
                            </div>
                            <span className="w-14 text-right font-mono text-[8px] text-faint">
                              {frame.residual.toExponential(1)}
                            </span>
                          </div>
                        );
                      })}
                    </div>
                  </section>

                  <section className="rounded border border-line bg-panel p-3">
                    <h3 className="mb-2 text-[10px] uppercase tracking-wider text-muted">
                      Seed vector
                    </h3>
                    <ul data-testid="seed-list" className="space-y-1">
                      {result.seeds.map((seed) => (
                        <li key={seed.id} className="text-[9px]">
                          <div className="flex items-center gap-1">
                            <span className="font-mono text-blue-400">{seed.id}</span>
                            <span className="ml-auto font-mono text-muted">
                              {seed.seedScore.toFixed(5)}
                            </span>
                          </div>
                          <div className="truncate text-faint">{seed.content}</div>
                        </li>
                      ))}
                    </ul>
                    <p className="mt-2 text-[9px] leading-3 text-faint">
                      Invalidated nodes CAN seed a query, so stale vocabulary lands on the
                      dead fact and its mass is redirected to current truth. They are never
                      returned.
                    </p>
                  </section>
                </div>
              </div>
            )}
          </div>
        ) : null}

        {tab === "context" ? (
          <div className="mx-auto max-w-5xl">
            <div className="mb-3 flex gap-2">
              <input
                data-testid="compile-query"
                disabled={busy}
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                className="min-w-0 flex-1 rounded border border-line bg-panel px-3 py-1.5 text-[12px] text-text outline-none focus:border-blue-600"
              />
              <div className="flex items-center gap-1 rounded border border-line bg-panel px-2">
                <span className="text-[9px] text-muted">max tokens</span>
                <input
                  data-testid="budget-input"
                  disabled={busy}
                  type="number"
                  value={budget}
                  onChange={(e) => setBudget(Number(e.target.value))}
                  className="w-16 bg-transparent text-[11px] text-text outline-none"
                />
              </div>
              <button
                data-testid="run-compile"
                onClick={runCompile}
                disabled={busy}
                className="rounded bg-blue-600 px-4 py-1.5 text-[11px] font-medium text-white disabled:opacity-50"
              >
                {busy ? "compiling" : "Compile"}
              </button>
            </div>

            {!context ? (
              <div className="mt-16 text-center text-faint">
                <Package size={30} className="mx-auto mb-2 opacity-30" />
                <p className="text-xs">
                  Compile a query into a token-bounded context fragment.
                </p>
              </div>
            ) : (
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <section className="min-w-0 rounded border border-line bg-panel p-3">
                  <h3 className="mb-2 flex items-center gap-2 text-[10px] uppercase tracking-wider text-muted">
                    Compiled output
                    <span
                      data-testid="token-count"
                      className={`ml-auto rounded px-1.5 py-0.5 text-[9px] ${
                        context.tokens <= context.max_tokens
                          ? "bg-emerald-950 text-emerald-400"
                          : "bg-red-950 text-red-400"
                      }`}
                    >
                      {context.tokens} / {context.max_tokens} {context.count_mode === "estimated"
                        ? (isChinese ? "估算 Token" : "estimated tokens")
                        : "tokens"}
                    </span>
                  </h3>
                  <pre
                    data-testid="compiled-text"
                    className="max-h-[520px] overflow-auto whitespace-pre-wrap rounded bg-ink p-2 font-mono text-[9px] leading-4 text-muted"
                  >
                    {context.text}
                  </pre>
                </section>

                <div className="space-y-3">
                  <section className="rounded border border-line bg-panel p-3">
                    <h3 className="mb-2 text-[10px] uppercase tracking-wider text-muted">
                      Blocks
                    </h3>
                    {context.blocks.map((block) => (
                      <div key={block.kind} className="mb-2">
                        <div className="mb-1 flex items-center gap-1">
                          <span className="text-[9px] font-medium text-muted">
                            {block.kind}
                          </span>
                          <span className="text-[8px] text-faint">
                            {block.tokens} tokens · {block.items.length} items
                          </span>
                        </div>
                        <ul className="space-y-0.5">
                          {block.items.map((item) => (
                            <li key={item.id} className="truncate text-[9px] text-faint">
                              · {item.content}
                            </li>
                          ))}
                        </ul>
                      </div>
                    ))}
                  </section>

                  {context.omitted.length > 0 ? (
                    <section
                      data-testid="omitted-panel"
                      className="rounded border border-amber-900/50 bg-amber-950/20 p-3"
                    >
                      <h3 className="mb-1 flex items-center gap-1 text-[10px] uppercase tracking-wider text-amber-500">
                        <AlertTriangle size={8} /> {context.omitted.length} omitted
                      </h3>
                      <p className="mb-1 text-[9px] leading-3 text-amber-600/80">
                        These were relevant but did not fit. The model is told so in the
                        output; a silent truncation would look complete.
                      </p>
                      <ul className="space-y-0.5">
                        {context.omitted.slice(0, 6).map((entry) => (
                          <li key={entry.id} className="truncate text-[9px] text-muted">
                            · {entry.content}
                          </li>
                        ))}
                      </ul>
                    </section>
                  ) : (
                    <section
                      data-testid="omitted-panel"
                      className="rounded border border-emerald-900/40 bg-emerald-950/20 p-2 text-[9px] text-emerald-600"
                    >
                      Nothing omitted: everything relevant fit in the budget.
                    </section>
                  )}
                </div>
              </div>
            )}
          </div>
        ) : null}

        {tab === "timeline" ? inventoryState !== "ready" ? (
          <section className="mx-auto max-w-5xl rounded border border-line bg-panel p-3 text-sm">
            {inventoryState === "loading" ? <p role="status">{isChinese ? "正在加载时间线…" : "Loading timeline…"}</p> :
              <p role="alert" className="flex flex-wrap items-center gap-2">{isChinese ? "时间线不可用，未确认记忆数量。" : "Timeline unavailable. Memory counts are unverified."}
                <button data-testid="timeline-retry" type="button" onClick={() => void loadMemories()} className="rounded border border-line px-2 py-1">{isChinese ? "重试" : "Retry"}</button>
              </p>}
          </section>
        ) : (
          <div className="mx-auto max-w-5xl">
            {corrected && <p role="status" className="mb-3 text-sm">{isChinese ? "已保存新版本。" : "Corrected memory saved."}</p>}
            {correction && <form className="mb-3 space-y-3 rounded border border-line bg-panel p-3" data-testid="correction-form"
              onSubmit={(event) => { event.preventDefault(); void applyCorrection(); }}>
              <label className="grid gap-2 text-sm">{isChinese ? "修正后的记忆" : "Corrected memory"}
                <textarea aria-label={isChinese ? "修正后的记忆" : "Corrected memory"} value={correctedText} onChange={(event) => setCorrectedText(event.target.value)}
                  disabled={correcting} rows={3} required maxLength={64_000} className="rounded border border-line bg-ink p-2" />
              </label>
              <p className="text-sm text-muted">{isChinese ? "原始版本" : "Original version"} · {correction.content}</p>
              <div className="flex gap-3 text-sm">
                <button disabled={correcting || correctedText.trim() === correction.content || !correctedText.trim()} type="submit" className="rounded border border-line px-3 py-1 disabled:opacity-50">{isChinese ? "保存修正" : "Save correction"}</button>
                <button disabled={correcting} type="button" onClick={() => setCorrection(null)} className="rounded border border-line px-3 py-1">{isChinese ? "取消" : "Cancel"}</button>
              </div>
            </form>}
            <p className="mb-3 text-[10px] leading-4 text-muted">
              A correction never overwrites a row. The superseded fact keeps an{" "}
              <span className="text-rose-400">invalidated_at</span> and stays queryable for
              &quot;what did we believe then&quot;. Activity is the instantaneous decay
              weight <span className="font-mono text-faint">w_i</span>.
            </p>

            <div className="grid grid-cols-2 gap-3">
              <section className="rounded border border-line bg-panel p-3">
                <h3 className="mb-2 flex items-center gap-1 text-[10px] uppercase tracking-wider text-emerald-600">
                  <CircleDot size={8} /> Live ({liveNodes.length})
                </h3>
                <ul data-testid="live-list" className="space-y-[3px]">
                  {liveNodes.map((node) => (
                    <li
                      key={node.id}
                      data-testid={`live-${node.id}`}
                      className="flex items-start gap-1.5 rounded bg-ink px-1.5 py-1"
                    >
                      {node.is_guardrail ? (
                        <ShieldAlert size={8} className="mt-0.5 shrink-0 text-amber-500" />
                      ) : (
                        <CircleDot size={8} className="mt-0.5 shrink-0 text-emerald-600" />
                      )}
                      <span className="min-w-0 flex-1 text-[10px] leading-3.5 text-text">
                        {node.content}
                      </span>
                      <span className="shrink-0 font-mono text-[9px] text-faint">
                        {node.activity.toFixed(3)}
                      </span>
                      {!node.is_guardrail && <button onClick={() => beginCorrection(node)} className="shrink-0 rounded border border-line px-1 text-[10px] text-muted hover:text-text">
                        {isChinese ? "修正" : "Correct"}
                      </button>}
                    </li>
                  ))}
                </ul>
              </section>

              <section className="rounded border border-line bg-panel p-3">
                <h3 className="mb-2 flex items-center gap-1 text-[10px] uppercase tracking-wider text-rose-600">
                  <CircleSlash size={8} /> Superseded ({deadNodes.length})
                </h3>
                <ul data-testid="dead-list" className="space-y-[3px]">
                  {deadNodes.map((node) => (
                    <li
                      key={node.id}
                      data-testid={`dead-${node.id}`}
                      className="rounded bg-ink px-1.5 py-1"
                    >
                      <span className="block text-[10px] leading-3.5 text-muted line-through decoration-rose-800/60">
                        {node.content}
                      </span>
                      <span className="text-[8px] text-faint">
                        invalidated {node.invalidated_at?.slice(0, 19).replace("T", " ")}
                      </span>
                    </li>
                  ))}
                  {deadNodes.length === 0 ? (
                    <li className="text-[10px] text-faint">Nothing superseded yet.</li>
                  ) : null}
                </ul>
              </section>
            </div>

            <section className="mt-3 rounded border border-line bg-panel p-3">
              <h3 className="mb-2 text-[10px] uppercase tracking-wider text-muted">
                Causal edges ({edges.length})
              </h3>
              <ul data-testid="edge-list" className="grid grid-cols-2 gap-1">
                {edges.map((edge) => (
                  <li key={edge.id} className="flex items-center gap-1 text-[9px]">
                    <span className="font-mono text-muted">{edge.from}</span>
                    <span className={EDGE_COLOR[edge.kind] ?? "text-muted"}>
                      {edge.kind}
                    </span>
                    <span className="font-mono text-muted">{edge.to}</span>
                    <span className="ml-auto font-mono text-faint">
                      φ{edge.weight.toFixed(1)}
                    </span>
                  </li>
                ))}
              </ul>
            </section>
          </div>
        ) : null}

        {tab === "commits" ? commitsState !== "ready" ? (
          <section className="mx-auto max-w-4xl rounded border border-line bg-panel p-3 text-sm">
            {commitsState === "loading" ? <p role="status">{isChinese ? "正在加载提交…" : "Loading commit history…"}</p> :
              <p role="alert" className="flex flex-wrap items-center gap-2">{isChinese ? "无法读取提交历史。" : "Commit history unavailable."}
                <button data-testid="commits-retry" type="button" onClick={() => void loadCommits()} className="rounded border border-line px-2 py-1">{isChinese ? "重试" : "Retry"}</button>
              </p>}
          </section>
        ) : (
          <div className="mx-auto max-w-4xl">
            {rollbackMessage ? (
              <div
                data-testid="rollback-message"
                className="mb-2 flex items-center gap-2 rounded border border-emerald-900/50 bg-emerald-950/30 px-2 py-1 text-[10px] text-emerald-400"
              >
                <Check size={9} /> {rollbackMessage}
              </div>
            ) : null}

            <p className="mb-3 text-[10px] leading-4 text-muted">
              Every mutation records an append-only commit with its operations. Rollback
              replays them in reverse, which makes the restore exact rather than
              approximate.
            </p>

            {rollbackPreview && <section data-testid="rollback-preview" className="mb-3 space-y-2 rounded border border-line bg-panel p-3 text-sm">
              <h3 className="font-semibold">{isChinese ? "回滚预览" : "Rollback preview"}</h3>
              <p className="text-muted">{isChinese ? `将回滚 ${rollbackPreview.commits.length} 个提交（含选中的提交）。` : `${rollbackPreview.commits.length} commit(s) will be reverted, including the selected commit.`}</p>
              <ul className="max-h-44 overflow-auto text-sm">{rollbackPreview.commits.map((commit) => <li key={commit.id}>#{commit.id} · {commit.message}</li>)}</ul>
              {rollbackPreview.changes.length > 0 && <details>
                <summary>{isChinese ? "所选提交的操作" : "Operations in the selected commit"}</summary>
                <ul>{rollbackPreview.changes.map((change, index) => <li key={`${change.target}-${index}`}>{change.summary}</li>)}</ul>
              </details>}
              <div className="flex gap-3">
                <button disabled={rollbackBusy || rollbackPreview.commits.length === 0}
                  onClick={() => void doRollback(rollbackPreview.commitId, rollbackPreview.receipt)}
                  className="rounded border border-rose-600 px-3 py-1 disabled:opacity-50">{isChinese ? "确认回滚" : "Confirm rollback"}</button>
                <button className="rounded border border-line px-3 py-1" onClick={() => setRollbackPreview(null)}>{isChinese ? "取消" : "Cancel"}</button>
              </div>
            </section>}
            <ul data-testid="commit-list" className="space-y-1">
              {commits.length === 0 && <li className="text-xs text-muted">{isChinese ? "尚无提交。" : "No commits yet."}</li>}
              {commits.map((commit) => (
                <li
                  key={commit.id}
                  data-testid={`commit-${commit.id}`}
                  className="flex items-center gap-2 rounded border border-line bg-panel px-2 py-1.5"
                >
                  <GitCommitVertical size={10} className="shrink-0 text-faint" />
                  <span className="font-mono text-[9px] text-blue-400">{commit.hash}</span>
                  <span className="min-w-0 flex-1 truncate text-[10px] text-text">
                    {commit.message}
                  </span>
                  <span className="shrink-0 text-[8px] text-faint">
                    {commit.op_count} ops
                  </span>
                  <span className="shrink-0 text-[8px] text-faint">
                    {commit.created_at.slice(0, 19).replace("T", " ")}
                  </span>
                  <button
                    data-testid={`rollback-${commit.id}`}
                    disabled={rollbackBusy}
                    onClick={() => void doRollback(commit.id)}
                    className="flex shrink-0 items-center gap-1 rounded bg-[#1e2635] px-1.5 py-0.5 text-[9px] text-muted hover:text-rose-400"
                  >
                    <RotateCcw size={7} /> {isChinese ? "预览回滚" : "Preview rollback"}
                  </button>
                </li>
              ))}
            </ul>
          </div>
        ) : null}

        {tab === "benchmark" ? (
          <div className="mx-auto max-w-5xl">
            {!bench ? (
              <p className="text-faint">loading…</p>
            ) : !bench.available ? (
              <div
                data-testid="benchmark-missing"
                className="rounded border border-amber-900/50 bg-amber-950/20 p-3 text-[11px] text-amber-400"
              >
                {bench.message}
              </div>
            ) : (
              <>
                <div data-testid="benchmark-table" className="space-y-4">
                  {(["fair", "ours", "unfiltered"] as const).map((tier) => {
                    const group = (bench.systems ?? []).filter((s) => s.tier === tier);
                    if (group.length === 0) return null;

                    return (
                      <div key={tier}>
                        <h3 className="mb-1 flex items-center gap-2 text-[10px] uppercase tracking-wider text-muted">
                          {tier === "fair" ? (
                            <>
                              <Check size={8} className="text-emerald-600" /> Tier A — fair
                              comparison
                            </>
                          ) : tier === "ours" ? (
                            <>
                              <Check size={8} className="text-blue-400" /> Tier A — ours
                            </>
                          ) : (
                            <>
                              <AlertTriangle size={8} className="text-amber-500" /> Tier B —
                              unfiltered (not a fair fight)
                            </>
                          )}
                        </h3>
                        <table className="w-full border-collapse text-[11px]">
                          <thead>
                            <tr className="border-b border-line text-left text-[9px] uppercase tracking-wider text-muted">
                              <th className="py-1.5 pr-3">System</th>
                              <th className="py-1.5 pr-3 text-right">R@5</th>
                              <th className="py-1.5 pr-3 text-right">R@10</th>
                              <th className="py-1.5 pr-3 text-right">NDCG@10</th>
                              <th className="py-1.5 pr-3 text-right">MRR</th>
                              <th className="py-1.5 pr-3 text-right">Stale leak</th>
                              <th className="py-1.5 pr-3 text-right">Hijack</th>
                              <th className="py-1.5 pr-3 text-right">p50 ms</th>
                              <th className="py-1.5 text-right">p99 ms</th>
                            </tr>
                          </thead>
                          <tbody>
                            {group.map((system) => {
                              const ours = system.tier === "ours";
                              return (
                                <tr
                                  key={system.name}
                                  className={`border-b border-line/50 ${
                                    ours ? "bg-blue-950/20 text-white" : "text-muted"
                                  }`}
                                >
                                  <td className="py-1.5 pr-3">
                                    <span
                                      className={ours ? "font-medium text-blue-300" : ""}
                                      title={system.description}
                                    >
                                      {system.name}
                                    </span>
                                  </td>
                                  <td className="py-1.5 pr-3 text-right font-mono">
                                    {system.recall_at_5.toFixed(2)}
                                  </td>
                                  <td className="py-1.5 pr-3 text-right font-mono">
                                    {system.recall_at_10.toFixed(2)}
                                  </td>
                                  <td className="py-1.5 pr-3 text-right font-mono">
                                    {system.ndcg_at_10.toFixed(2)}
                                  </td>
                                  <td className="py-1.5 pr-3 text-right font-mono">
                                    {system.mrr.toFixed(3)}
                                  </td>
                                  <td
                                    className={`py-1.5 pr-3 text-right font-mono ${
                                      system.stale_leakage_pct > 0 ? "text-amber-400" : ""
                                    }`}
                                  >
                                    {system.stale_leakage_pct.toFixed(2)}
                                  </td>
                                  <td
                                    className={`py-1.5 pr-3 text-right font-mono ${
                                      system.guardrail_hijack_rate_pct > 0 ? "text-rose-400" : ""
                                    }`}
                                    title="a guardrail rule taking the top rank on a non-guardrail query"
                                  >
                                    {system.guardrail_hijack_rate_pct.toFixed(2)}
                                  </td>
                                  <td className="py-1.5 pr-3 text-right font-mono">
                                    {system.p50_ms.toFixed(2)}
                                  </td>
                                  <td className="py-1.5 text-right font-mono">
                                    {system.p99_ms.toFixed(2)}
                                  </td>
                                </tr>
                              );
                            })}
                          </tbody>
                        </table>
                      </div>
                    );
                  })}
                </div>

                <section className="mt-4 rounded border border-line bg-panel p-3">
                  <h3 className="mb-2 text-[10px] uppercase tracking-wider text-muted">
                    By query kind — Recall@10
                  </h3>
                  <p className="mb-2 text-[9px] leading-3 text-faint">
                    An average hides where a system actually fails.{" "}
                    <span className="text-muted">Migration (old vocab)</span> names only
                    retired words, so the live answer is lexically unreachable;{" "}
                    <span className="text-muted">Migration (control)</span> is the same
                    question in the new words, which IS reachable.
                  </p>
                  <table className="w-full text-[10px]">
                    <thead>
                      <tr className="text-left text-[9px] uppercase text-faint">
                        <th className="py-1">System</th>
                        <th className="py-1 text-right">update</th>
                        <th className="py-1 text-right">multihop</th>
                        <th className="py-1 text-right">mig old</th>
                        <th className="py-1 text-right">mig ctl</th>
                        <th className="py-1 text-right">5-hop</th>
                        <th className="py-1 text-right">guardrail</th>
                      </tr>
                    </thead>
                    <tbody>
                      {(bench.systems ?? []).map((system) => {
                        const cols: [string, string][] = [
                          ["update", "update"],
                          ["multihop", "multihop"],
                          ["migration_old_vocab", "migration_old_vocab"],
                          ["migration_new_vocab", "migration_new_vocab"],
                          ["deep_migration", "deep_migration"],
                          ["guardrail", "guardrail"],
                        ];
                        return (
                          <tr key={system.name} className="border-t border-line/40">
                            <td
                              className={`py-1 ${
                                system.tier === "ours" ? "text-blue-300" : "text-muted"
                              }`}
                            >
                              {system.name}
                            </td>
                            {cols.map(([key]) => {
                              const entry = system.by_kind[key];
                              return (
                                <td
                                  key={key}
                                  className="py-1 text-right font-mono text-muted"
                                  title={entry ? `n=${entry.count}` : "no samples"}
                                >
                                  {entry ? (entry.recall_at_10 * 100).toFixed(1) : "—"}
                                </td>
                              );
                            })}
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </section>

                <section className="mt-3 rounded border border-line bg-panel p-3">
                  <h3 className="mb-2 text-[10px] uppercase tracking-wider text-muted">
                    Verdict (computed by the runner)
                  </h3>
                  <p className="mb-2 text-[9px] leading-3 text-faint">
                    A zero margin is a tie, not a win. Tier B is a measurement of what
                    staleness costs, not a competition.
                  </p>
                  <ul data-testid="verdict-list" className="space-y-1">
                    {(bench.verdict ?? []).map((entry) => (
                      <li
                        key={`${entry.tier}-${entry.metric}`}
                        className="flex items-center gap-2 text-[10px]"
                      >
                        {entry.tier === "unfiltered" ? (
                          <AlertTriangle size={9} className="text-amber-500" />
                        ) : entry.outcome === "win" ? (
                          <Check size={9} className="text-emerald-600" />
                        ) : entry.outcome === "tie" ? (
                          <CircleDot size={9} className="text-muted" />
                        ) : (
                          <AlertTriangle size={9} className="text-rose-600" />
                        )}
                        <span className="rounded bg-ink px-1 text-[8px] uppercase text-faint">
                          {entry.tier}
                        </span>
                        <span className="text-muted">{entry.metric}</span>
                        <span
                          className={
                            entry.tier === "unfiltered"
                              ? "text-amber-400"
                              : entry.outcome === "win"
                                ? "text-emerald-400"
                                : entry.outcome === "tie"
                                  ? "text-muted"
                                  : "text-rose-400"
                          }
                        >
                          {entry.winner}
                        </span>
                        <span className="ml-auto font-mono text-faint">
                          {entry.margin_vs_next > 0 ? "+" : ""}
                          {entry.margin_vs_next.toFixed(2)}
                        </span>
                      </li>
                    ))}
                  </ul>
                </section>
              </>
            )}
          </div>
        ) : null}
        {tab === "conflicts" ? (
          <div className="mx-auto max-w-4xl space-y-3">
            <section className="rounded border border-line bg-panel/60 p-3">
              <div className="mb-2 flex items-center gap-2">
                <AlertTriangle size={12} className="text-amber-400" />
                <h2 className="text-[11px] font-medium uppercase tracking-wide text-muted">
                  {isChinese ? "事实冲突" : "Fact conflicts"}
                </h2>
                <button
                  data-testid="conflicts-refresh"
                  onClick={() => loadConflicts("preview")}
                  disabled={aliasesLocked}
                  className="ml-auto rounded border border-line px-2 py-0.5 text-[10px] text-text hover:bg-line/40 disabled:opacity-50"
                >
                  {conflictsBusy ? (isChinese ? "扫描中…" : "scanning…") : (isChinese ? "重新扫描" : "Rescan")}
                </button>
              </div>
              <label className="block text-xs text-muted">
                {isChinese ? "本次扫描的实体别名 · 每行一个标识及别名，用逗号分隔。编辑后重新扫描。" :
                  "Aliases for this scan · One ID and its aliases per line, comma separated. Rescan after editing."}
                <textarea data-testid="conflict-aliases" rows={2} maxLength={32768} disabled={aliasesLocked} value={aliasRows}
                  onChange={event => setAliasRows(event.target.value)} placeholder="edge-1, gateway, 网关"
                  className="my-2 block w-full rounded border border-line bg-transparent p-2 text-text" />
              </label>
              <div className="mb-2 flex items-center gap-3 text-xs">
                <button disabled={aliasesLocked} data-testid="aliases-save"
                  onClick={() => {
                    if (window.confirm(isChinese ? "替换此项目的别名表？留空将清空。" : "Replace this project's aliases? Empty input clears the directory.")) void loadConflicts("save");
                  }}>{isChinese ? "保存到项目" : "Save to project"}</button>
                <button disabled={conflictsBusy} onClick={() => loadConflicts("reload")}>
                  {isChinese ? "重新加载" : "Reload saved"} · v{directoryRevision ?? "–"}
                </button>
              </div>
              {scanError && <p role="alert" className="text-xs text-red-400">{scanError}</p>}
              <p className="text-[11px] leading-relaxed text-muted">
                Two facts conflict when they assert <em>incompatible values</em> for the same
                subject and attribute while both are live. Temporal overlap alone is not a
                conflict — a fact and its exception can both hold — and a supersession is a
                replacement, not a conflict. Every suggestion below is a proposal; none is applied.
              </p>
            </section>

            {conflicts === null ? (
              <p className="px-3 text-[11px] text-muted">
                {conflictsBusy ? "Scanning every live fact…" : "Not scanned yet."}
              </p>
            ) : conflicts.conflicts.length === 0 ? (
              <p data-testid="conflicts-empty" className="px-3 text-[11px] text-muted">
                No conflicts across {conflicts.examined} examined fact
                {conflicts.examined === 1 ? "" : "s"}.{" "}
                {conflicts.unparsed.length > 0
                  ? `${conflicts.unparsed.length} yielded no parsable assertion, so this is not a clean bill of health for those.`
                  : ""}
              </p>
            ) : (
              <ul data-testid="conflicts-list" className="space-y-2">
                {conflicts.conflicts.map((conflict) => (
                  <li
                    key={`${conflict.left.nodeId}-${conflict.right.nodeId}-${conflict.kind}`}
                    className={`rounded border p-3 ${
                      conflict.severity === "critical"
                        ? "border-rose-500/40 bg-rose-500/5"
                        : conflict.severity === "warning"
                          ? "border-amber-500/40 bg-amber-500/5"
                          : "border-line bg-panel/40"
                    }`}
                  >
                    <div className="mb-1 flex flex-wrap items-center gap-2 text-[10px] uppercase tracking-wide">
                      <span
                        className={
                          conflict.severity === "critical"
                            ? "text-rose-400"
                            : conflict.severity === "warning"
                              ? "text-amber-400"
                              : "text-muted"
                        }
                      >
                        {conflict.severity}
                      </span>
                      <span className="text-muted">{conflict.kind}</span>
                      <span className="font-mono normal-case text-text">
                        {conflict.subject}
                      </span>
                    </div>

                    <p className="mb-2 text-[11px] text-muted">{conflict.because}</p>

                    <div className="grid gap-2 sm:grid-cols-2">
                      {[conflict.left, conflict.right].map((side) => (
                        <div key={side.nodeId} className="rounded border border-line/60 bg-ink/40 p-2">
                          <div className="font-mono text-[10px] text-muted">{side.nodeId}</div>
                          <div className="text-[11px] text-text">
                            {side.attribute} = {side.negated ? "not " : ""}
                            {side.value}
                          </div>
                          <div className="text-[10px] text-muted">{side.authority}</div>
                          {(() => {
                            const memory = liveNodes.find((node) => node.id === side.nodeId && !node.is_guardrail);
                            return memory && <button className="mt-1 rounded border border-line px-1 text-[10px]" onClick={() => beginCorrection(memory)}>
                              {isChinese ? "查看原文并修正" : "Review evidence and correct"}
                            </button>;
                          })()}
                        </div>
                      ))}
                    </div>

                    <div className="mt-2 border-t border-line/60 pt-2 text-[11px]">
                      <span className="text-muted">suggested: </span>
                      <span className="font-mono text-text">{conflict.suggestion.action}</span>
                      <span className="text-muted">
                        {" "}
                        · confidence {conflict.suggestion.confidence.toFixed(2)}
                      </span>
                      <p className="mt-1 text-muted">{conflict.suggestion.rationale}</p>
                    </div>
                  </li>
                ))}
              </ul>
            )}

            {conflicts !== null && conflicts.undecided.length > 0 ? (
              <section className="rounded border border-line bg-panel/40 p-3">
                <h3 className="mb-1 text-[10px] font-medium uppercase tracking-wide text-muted">
                  Overlapping but not shown to contradict
                </h3>
                <p className="mb-1 text-[11px] text-muted">
                  Reported, not escalated. Two live facts about the same subject can legitimately
                  overlap, and calling that a conflict would teach an operator to ignore this panel.
                </p>
                <ul className="space-y-1">
                  {conflicts.undecided.map((pair) => (
                    <li key={`${pair.left}-${pair.right}`} className="text-[10px] text-muted">
                      <span className="font-mono text-muted">{pair.left}</span> ·{" "}
                      <span className="font-mono text-muted">{pair.right}</span> — {pair.reason}
                    </li>
                  ))}
                </ul>
              </section>
            ) : null}
          </div>
        ) : null}
        {tab === "diff" ? (
          <div className="mx-auto max-w-4xl space-y-4" data-testid="diff-panel">
            <section className="rounded border border-line bg-panel/60 p-3">
              <div className="mb-2 flex items-center gap-2">
                <GitCompareArrows size={12} className="text-blue-400" />
                <h2 className="text-[11px] font-medium uppercase tracking-wide text-muted">
                  Two points in time
                </h2>
              </div>
              <p className="mb-2 text-[11px] leading-relaxed text-muted">
                What was true then, what is true now, and which single fact replaced which. A
                supersession shows up as one removal and one addition — pairing them requires the
                recorded <code className="text-muted">REPLACED_BY</code> edge, not a guess that
                two sentences look alike.
              </p>

              <div className="flex flex-wrap items-center gap-2">
                <label className="text-[10px] uppercase tracking-wide text-faint">before</label>
                <input
                  data-testid="diff-before"
                  type="datetime-local"
                  disabled={diffBusy}
                  value={diffBefore}
                  onChange={(event) => { setDiffBefore(event.target.value); setDiffResult(null); }}
                  className="rounded border border-line bg-ink px-2 py-1 font-mono text-[11px] text-text outline-none focus:border-blue-600"
                />
                <label className="text-[10px] uppercase tracking-wide text-faint">after</label>
                <input
                  data-testid="diff-after"
                  type="datetime-local"
                  disabled={diffBusy}
                  value={diffAfter}
                  onChange={(event) => { setDiffAfter(event.target.value); setDiffResult(null); }}
                  className="rounded border border-line bg-ink px-2 py-1 font-mono text-[11px] text-text outline-none focus:border-blue-600"
                />
                <button
                  data-testid="diff-run"
                  onClick={() => void runDiff()}
                  disabled={diffBusy}
                  className="flex items-center gap-1.5 rounded border border-blue-800 bg-blue-950/40 px-3 py-1.5 text-[11px] text-blue-300 hover:bg-blue-950/70 disabled:opacity-40"
                >
                  <Play size={10} />
                  {diffBusy ? "comparing" : "Compare"}
                </button>
              </div>

              {diffResult ? (
                <div className="mt-3 space-y-3" data-testid="diff-result">
                  <div className="flex flex-wrap gap-1.5 text-[10px]">
                    <span className="rounded bg-emerald-950/40 px-1.5 py-0.5 text-emerald-400">
                      +{diffResult.counts.added} added
                    </span>
                    <span className="rounded bg-rose-950/40 px-1.5 py-0.5 text-rose-400">
                      −{diffResult.counts.removed} removed
                    </span>
                    <span className="rounded bg-amber-950/40 px-1.5 py-0.5 text-amber-400">
                      ~{diffResult.counts.changed} changed
                    </span>
                    <span className="rounded bg-panel px-1.5 py-0.5 text-muted">
                      {diffResult.counts.unchanged} unchanged
                    </span>
                  </div>

                  {diffResult.changed.length > 0 ? (
                    <div>
                      <div className="mb-1 text-[10px] uppercase tracking-wide text-faint">
                        Replaced
                      </div>
                      <div className="space-y-1.5">
                        {diffResult.changed.map((pair) => (
                          <div
                            key={pair.to.id}
                            className="rounded border border-line bg-ink/60 p-2 font-mono text-[10.5px]"
                          >
                            <div className="text-rose-400/80 line-through decoration-rose-800">
                              {pair.from.content}
                            </div>
                            <div className="mt-0.5 text-emerald-400">{pair.to.content}</div>
                            <div className="mt-1 text-[9.5px] text-faint">
                              {pair.topic || "untopiced"} · from {shortTime(pair.from.valid_from)} to{" "}
                              {shortTime(pair.to.valid_from)}
                            </div>
                          </div>
                        ))}
                      </div>
                    </div>
                  ) : null}

                  {diffResult.added.length > 0 ? (
                    <div>
                      <div className="mb-1 text-[10px] uppercase tracking-wide text-faint">
                        Newly true
                      </div>
                      <ul className="space-y-0.5 font-mono text-[10.5px] text-emerald-400/90">
                        {diffResult.added.map((node) => (
                          <li key={node.id}>+ {node.content}</li>
                        ))}
                      </ul>
                    </div>
                  ) : null}

                  {diffResult.removed.length > 0 ? (
                    <div>
                      <div className="mb-1 text-[10px] uppercase tracking-wide text-faint">
                        No longer true
                      </div>
                      <ul className="space-y-0.5 font-mono text-[10.5px] text-rose-400/80">
                        {diffResult.removed.map((node) => (
                          <li key={node.id}>− {node.content}</li>
                        ))}
                      </ul>
                    </div>
                  ) : null}
                </div>
              ) : null}
            </section>
          </div>
        ) : null}
        {tab === "verify" ? (
          <div className="mx-auto max-w-4xl space-y-4">
            <section className="rounded border border-line bg-panel/60 p-3">
              <div className="mb-2 flex items-center gap-2">
                <ShieldCheck size={12} className="text-blue-400" />
                <h2 className="text-[11px] font-medium uppercase tracking-wide text-muted">
                  Executable guardrail verifier
                </h2>
              </div>
              <p className="mb-2 text-[11px] leading-relaxed text-muted">
                Checks a proposed command against every rule <em>before</em> it runs.
                Deterministic regex, not a model: a guardrail that can be argued with is not a
                guardrail. Read <code className="text-muted">enforced</code> before treating
                a pass as approval.
              </p>

              <div className="flex gap-2">
                <input
                  data-testid="verify-input"
                  disabled={verifyBusy}
                  value={verifyAction_}
                  onChange={(event) => { setVerifyAction_(event.target.value); setVerifyResult(null); }}
                  onKeyDown={(event) => {
                    if (event.key === "Enter") void runVerify();
                  }}
                  placeholder="git push --force origin main"
                  spellCheck={false}
                  className="flex-1 rounded border border-line bg-ink px-2 py-1.5 font-mono text-[11px] text-text outline-none placeholder:text-faint focus:border-blue-600"
                />
                <button
                  data-testid="verify-run"
                  onClick={() => void runVerify()}
                  disabled={verifyBusy || verifyAction_.trim().length === 0}
                  className="flex items-center gap-1.5 rounded border border-blue-800 bg-blue-950/40 px-3 py-1.5 text-[11px] text-blue-300 hover:bg-blue-950/70 disabled:opacity-40"
                >
                  <Play size={10} />
                  {verifyBusy ? "checking…" : "Verify"}
                </button>
              </div>

              <details className="mt-2">
                <summary className="cursor-pointer text-xs text-muted">{isChinese ? "校验范围" : "Verification scope"}</summary>
                <div className="mt-2 grid gap-2 sm:grid-cols-3">
                  {([
                    ["project", isChinese ? "项目" : "Project"],
                    ["environment", isChinese ? "环境" : "Environment"],
                    ["principal", isChinese ? "操作者" : "Principal"],
                  ] as const).map(([key, label]) => <label key={key} className="grid gap-1 text-xs text-muted">
                    {label}
                    <input className="rounded border border-line bg-ink px-2 py-1.5 text-text"
                      value={verifyScope[key]} maxLength={80} disabled={verifyBusy}
                      onChange={(event) => { setVerifyScope({ ...verifyScope, [key]: event.target.value }); setVerifyResult(null); }} />
                  </label>)}
                </div>
              </details>
              <div className="mt-2 flex flex-wrap gap-1">
                {[
                  "git push --force origin main",
                  "rm -rf /",
                  "psql -c 'DROP TABLE customers;'",
                  "chmod 777 /var/www",
                  "git push --force-with-lease origin feature/x",
                  "rm -rf ./node_modules",
                  "npm run build",
                ].map((sample) => (
                  <button
                    key={sample}
                    disabled={verifyBusy}
                    onClick={() => { setVerifyAction_(sample); setVerifyResult(null); }}
                    className="rounded border border-line/60 px-1.5 py-0.5 font-mono text-[10px] text-muted hover:border-line hover:text-text"
                  >
                    {sample}
                  </button>
                ))}
              </div>
            </section>

            {verifyResult ? (
              <section
                data-testid="verify-result"
                className={`rounded border p-3 ${
                  verifyResult.verdict === "BLOCKED"
                    ? "border-rose-900 bg-rose-950/20"
                    : verifyResult.verdict !== "PASS"
                      ? "border-amber-900 bg-amber-950/20"
                      : "border-emerald-900 bg-emerald-950/20"
                }`}
              >
                {!!verifyResult.skippedScopedRules && <p className="mb-2 text-xs text-muted">{isChinese
                  ? `有 ${verifyResult.skippedScopedRules} 条策略不适用于本次校验范围。`
                  : `${verifyResult.skippedScopedRules} scoped policies did not apply to this verification.`}</p>}
                <div className="flex items-center gap-2">
                  {verifyResult.verdict === "PASS" ? (
                    <ShieldCheck size={12} className="text-emerald-400" />
                  ) : (
                    <ShieldX size={12} className="text-rose-400" />
                  )}
                  <span
                    data-testid="verify-verdict"
                    className={`font-mono text-[12px] font-medium ${
                      verifyResult.verdict === "BLOCKED"
                        ? "text-rose-700"
                        : verifyResult.verdict !== "PASS"
                          ? "text-amber-300"
                          : "text-emerald-300"
                    }`}
                  >
                    {verifyResult.verdict}
                  </span>
                  <span className="rounded border border-line/60 px-1 py-0.5 font-mono text-[9px] text-muted">
                    enforced: {String(verifyResult.enforced)}
                  </span>
                  <span className="ml-auto font-mono text-[10px] text-faint">
                    {verifyResult.violations.length} violation
                    {verifyResult.violations.length === 1 ? "" : "s"}
                  </span>
                </div>

                <p className="mt-1.5 text-[11px] text-muted">{verifyResult.interpretation}</p>

                {verifyResult.violations.length > 0 ? (
                  <ul className="mt-2 space-y-1.5">
                    {verifyResult.violations.map((violation, index) => (
                      <li
                        key={`${violation.ruleId}-${index}`}
                        className="rounded border border-line/60 bg-ink/60 p-2"
                      >
                        <div className="flex items-baseline gap-2">
                          <span className="font-mono text-[10px] text-muted">
                            {violation.ruleId}
                          </span>
                          <span
                            className={`rounded px-1 py-0.5 text-[9px] uppercase ${
                              violation.severity === "block"
                                ? "bg-rose-950 text-rose-400"
                                : "bg-amber-950 text-amber-400"
                            }`}
                          >
                            {violation.severity}
                          </span>
                          <span className="ml-auto font-mono text-[9px] text-faint">
                            {violation.kind}
                          </span>
                        </div>
                        <p className="mt-1 text-[11px] text-text">{violation.ruleText}</p>
                        <p className="mt-0.5 text-[10px] text-muted">
                          {violation.explanation}
                        </p>
                        {violation.matched.length > 0 ? (
                          <p className="mt-1 font-mono text-[10px] text-rose-400">
                            matched: {violation.matched}
                          </p>
                        ) : null}
                        <p className="mt-0.5 font-mono text-[9px] text-faint">
                          /{violation.pattern}/
                        </p>
                      </li>
                    ))}
                  </ul>
                ) : null}

                {verifyResult.notices.length > 0 ? (
                  <ul className="mt-2 space-y-1">
                    {verifyResult.notices.map((notice, index) => (
                      <li key={index} className="text-[10px] text-muted">
                        notice: {notice}
                      </li>
                    ))}
                  </ul>
                ) : null}
              </section>
            ) : null}

            <section className="rounded border border-line bg-panel/60 p-3">
              <div className="mb-2 flex items-center justify-between">
                <h3 className="text-[11px] font-medium uppercase tracking-wide text-muted">
                  Rule library
                </h3>
                <span className="font-mono text-[10px] text-faint">
                  {verifyRules.filter((rule) => rule.enforceable).length}/
                  {verifyRules.length} enforceable
                </span>
              </div>
              <ul className="space-y-1">
                {verifyRules.map((rule) => (
                  <li key={rule.id} className="flex items-baseline gap-2 text-[11px]">
                    <span
                      className={`w-12 shrink-0 rounded px-1 py-0.5 text-center text-[9px] uppercase ${
                        rule.severity === "block"
                          ? "bg-rose-950 text-rose-400"
                          : rule.severity === "warn"
                            ? "bg-amber-950 text-amber-400"
                            : "bg-panel text-muted"
                      }`}
                    >
                      {rule.severity}
                    </span>
                    <span className="text-muted">{rule.text}</span>
                    {!rule.enforceable ? (
                      <span className="ml-auto shrink-0 font-mono text-[9px] text-faint">
                        prose only
                      </span>
                    ) : null}
                  </li>
                ))}
              </ul>
            </section>
          </div>
        ) : null}
      </main>
    </div>
  );
}
