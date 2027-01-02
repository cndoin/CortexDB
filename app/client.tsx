"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import manifest from "../package.json";
import {
  ArrowLeftRight, Database, Bot, Vote, ChartPie, Share2, BookCheck, Moon, Sun, Globe2, ArrowUpRight, PanelsTopLeft, PanelLeftClose, PanelLeftOpen, History, Waypoints, ScanSearch,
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
  LayoutDashboard,
  Menu,
  ChevronDown,
} from "lucide-react";

import { inspectorCopy } from "./inspector-copy";
import { detectLanguage, type Language } from "./studio/languages";
import { otherLocale, stringsFor, type Locale } from "./i18n.js";
import { otherMode, resolveMode, type ThemeMode } from "./theme.js";
import RetrievalComparison from "./retrieval-comparison";
import PortabilityPanel from "./portability-panel";
import PolicyPanel from "./policy-panel";
import ModelPanel from "./model-panel";
import DatabaseStatusPanel from "./database-status-panel";
import TokenUsagePanel from "./token-usage-panel";
import CandidateReviewPanel from "./candidate-review-panel";
import { Mark } from "./brand";
import {useRouter} from "next/navigation";
import {handOff} from "./studio/return";
import {useInventory,type MemoryNode} from "./use-inventory";
import GraphExplorer from "./graph-explorer";
import { comparisonBounds, validComparison, validConflictReport, validDirectory, validRules, validVerification, verifyDraftError } from "./lib/inspection-result";
import OverviewPanel from "./overview-panel";
import { MAX_INSPECTOR_QUERY, MAX_INSPECTOR_BUDGET } from "./lib/inspector-request";
import BenchmarkPanel from "./benchmark-panel";
import QuickNavigation from "./quick-navigation";
import MemoryScopePanel from "./memory-scope-panel";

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

type Tab = "overview" | "graph" | "timeline" | "commits" | "context" | "conflicts" | "benchmark" | "verify" | "diff" | "comparison" | "management";
type ManagementTab = "portability" | "policies" | "models" | "tokens" | "database" | "candidates" | "memory-scope";

interface RollbackPreview {
  commitId: number;
  commits: { id: number; message: string }[];
  changes: { target: string; summary: string }[];
  receipt: string;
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
  telemetry_recorded?: boolean;
  missing_constraint_ids: string[];
  max_tokens: number;
  blocks: CompiledBlock[];
  omitted: { id: string; content: string; reason: string }[];
  deduplicated: string[];
}

export default function Inspector({onStudio}:{onStudio?:(node?:string)=>void}={}) {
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
  const verifyRequest = useRef(0);
  const verifyLibraryRequest = useRef(0);
  const [verifyLibraryState, setVerifyLibraryState] = useState<"loading" | "ready" | "error">("loading");
  const clearVerification = () => { verifyRequest.current++; setVerifyResult(null); setVerifyBusy(false); };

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
  const diffRequest = useRef(0);
  const clearComparison = () => { diffRequest.current++; setDiffResult(null); setDiffBusy(false); };
  const [diffResult, setDiffResult] = useState<DiffResult | null>(null);

  const runDiff = useCallback(async () => {
    if (diffBusy) return;
    const request = ++diffRequest.current;
    setDiffBusy(true);
    setDiffResult(null);
    setError(null);
    try {
      const params = comparisonBounds(diffBefore, diffAfter);
      const response = await fetch(`/api/diff?${params.toString()}`, { cache: "no-store" });
      const body = await response.json();
      if (request !== diffRequest.current) return;
      if (!response.ok || body?.error) throw new Error(body?.error ?? "Version comparison failed. Try again.");
      if (!validComparison(body, params)) throw new Error("Invalid comparison response. No current result.");
      setDiffResult(body);
    } catch (cause) {
      if (request === diffRequest.current) setError(cause instanceof Error ? cause.message : "Version comparison failed. Try again.");
    } finally {
      if (request === diffRequest.current) setDiffBusy(false);
    }
  }, [diffBefore, diffAfter, diffBusy]);

  const runVerify = useCallback(async () => {
    if (verifyBusy) return;
    const request = ++verifyRequest.current;
    setVerifyResult(null);
    setError(null);
    const invalid = verifyDraftError(verifyAction_, verifyScope);
    if (invalid) { setError(invalid); return; }
    setVerifyBusy(true);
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
      if (request !== verifyRequest.current) return;
      if (!response.ok) { setError(data?.error ?? "Verification failed. No current verdict. Try again."); return; }
      if (!validVerification(data, verifyAction_)) throw new Error("Invalid verification response");
      setVerifyResult(data);
      verifyLibraryRequest.current++;
      setVerifyRules(data.rules);
      setVerifyLibraryState("ready");
    } catch {
      if (request === verifyRequest.current) setError("Verification failed. No current verdict. Try again.");
    } finally {
      if (request === verifyRequest.current) setVerifyBusy(false);
    }
  }, [verifyAction_, verifyScope, verifyBusy]);

  const loadVerifyRules = useCallback(async () => {
    const request = ++verifyLibraryRequest.current;
    setVerifyLibraryState("loading");
    try {
      const response = await fetch("/api/verify", { cache: "no-store" });
      const data = await response.json();
      if (!response.ok || !validRules(data?.rules)) throw new Error("Rule library unavailable");
      if (request !== verifyLibraryRequest.current) return;
      setVerifyRules(data.rules);
      setVerifyLibraryState("ready");
    } catch {
      if (request !== verifyLibraryRequest.current) return;
      setVerifyRules([]);
      setVerifyLibraryState("error");
    }
  }, []);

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
  const [savedAliasRows, setSavedAliasRows] = useState("");
  const [conflictScanKind, setConflictScanKind] = useState<"saved" | "preview" | null>(null);
  const conflictRequest = useRef(0);
  const conflictRequestMode = useRef<"reload" | "preview" | "save" | null>(null);
  const aliasesDirty = aliasRows !== savedAliasRows;
  const aliasesLocked = conflictsBusy || directoryRevision === null;
  const clearConflictScan = () => { conflictRequest.current++; conflictRequestMode.current = null; setConflicts(null); setConflictScanKind(null); setConflictsBusy(false); };
  const loadConflicts = useCallback(async (mode: "reload" | "preview" | "save" = "reload") => {
    const request = ++conflictRequest.current;
    conflictRequestMode.current = mode;
    let saveMayHaveApplied = mode === "save";
    setConflictsBusy(true);
    setConflicts(null);
    setConflictScanKind(null);
    setScanError("");
    try {
      const entities = aliasRows.split(/\r?\n/).filter(row => row.trim()).map(row => {
        const [id, ...aliases] = row.split(/[,，]/).map(name => name.trim());
        return { id, aliases };
      });
      const response = await fetch("/api/conflicts", mode !== "reload" ? {
        method: mode === "save" ? "PUT" : "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify(mode === "save" ? { entities, revision: directoryRevision } : entities),
      } : { cache: "no-store" });
      // A rejected 4xx is distinct from a dropped acknowledgement or 5xx:
      // the PUT can commit the directory before generating the scan response.
      if (response.status >= 400 && response.status < 500) saveMayHaveApplied = false;
      const data = await response.json();
      if (request !== conflictRequest.current) return;
      if (!response.ok) throw new Error(data?.error || "Scan failed");
      if (!validConflictReport(data) || (mode !== "preview" && !validDirectory(data.directory))) {
        throw new Error(mode === "save" ? "Save outcome unknown. Reload saved aliases before trying again." : "Invalid scan response. No current result.");
      }
      if (mode === "save" && (data.directory.revision < (directoryRevision ?? 0) ||
          JSON.stringify(data.directory.entities) !== JSON.stringify(entities))) {
        throw new Error("Save outcome unknown. Reload saved aliases before trying again.");
      }
      if (mode !== "preview") {
        const rows = data.directory.entities.map((item: { id: string; aliases: string[] }) =>
          [item.id, ...item.aliases].join(", ")).join("\n");
        setDirectoryRevision(data.directory.revision);
        setSavedAliasRows(rows);
        setAliasRows(rows);
      }
      setConflictScanKind(mode === "preview" ? "preview" : "saved");
      setConflicts(data);
    } catch (error) {
      if (request === conflictRequest.current) setScanError(saveMayHaveApplied
        ? "Save outcome unknown. Reload saved aliases before trying again."
        : (error instanceof Error ? error.message : "Scan failed"));
    } finally {
      if (request === conflictRequest.current) {
        conflictRequestMode.current = null;
        setConflictsBusy(false);
      }
    }
  }, [aliasRows, directoryRevision]);
  // Called whenever a successful memory/policy mutation invalidates these read-only views.
  function invalidateAnalyses() {
    const interruptedSave = conflictRequestMode.current === "save";
    clearVerification();
    clearComparison();
    clearConflictScan();
    verifyLibraryRequest.current++;
    setVerifyRules([]);
    setVerifyLibraryState("loading");
    setScanError(interruptedSave ? "Save outcome unknown. Reload saved aliases before trying again." : "");
  }
  const [tab, setTab] = useState<Tab>("graph");
  const [rail, setRail] = useState(false);
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const mobileNavToggle = useRef<HTMLButtonElement>(null);
  const mainRegion = useRef<HTMLElement>(null);
  // The server and first client render agree, then read the user's explicit
  // preference (or their browser locale) once. Persist only after hydration.
  const router=useRouter();
  const [graphTarget,setGraphTarget]=useState({id:"",nonce:0});
  function graphAt(id:string){
    setGraphTarget(old=>({id,nonce:old.nonce+1}));setTab("graph");
    requestAnimationFrame(()=>document.querySelector(".ix-explorer")?.scrollIntoView({block:"start"}));
  }
  function openConversation(node:string){
    handOff(node);
    if(onStudio)onStudio(node);
    else router.push("/studio");
  }
  const [language,setLanguage] = useState<Language>("en");
  const locale:Locale = language==="zh-CN"?"zh":"en";
  const ix = useMemo(()=>inspectorCopy(language),[language]);
  const [localeReady, setLocaleReady] = useState(false);
  useEffect(() => {
    let stored: string | null = null;
    try {
      const language=localStorage.getItem("cortex.studio.language");
      stored=language || localStorage.getItem("cortexdb.locale");
      setRail(localStorage.getItem("cortexdb.rail")==="1");
    } catch { /* storage may be disabled */ }
    setLanguage(detectLanguage(stored || navigator.language));
    setLocaleReady(true);
  }, []);
  useEffect(() => {
    if (!localeReady) return;
    document.documentElement.lang = language;
    try { localStorage.setItem("cortexdb.locale", locale); } catch { /* preference does not persist */ }
  }, [locale, language, localeReady]);
  const t = useMemo(()=>Object.fromEntries(Object.entries(stringsFor(locale)).map(([key,value])=>[key,ix(value)])) as unknown as ReturnType<typeof stringsFor>,[locale,ix]);

  // Match the server render during hydration. Browser preferences can change
  // button text and icon labels, not just <html> styling, so reading storage in
  // the initial render causes a React hydration mismatch. Only persist after
  // the mount-time preference has been read; otherwise the default overwrites it.
  const [mode, setMode] = useState<ThemeMode>("dark");
  const [themeReady, setThemeReady] = useState(false);
  useEffect(() => {
    let stored: string | null = null;
    try {
      stored = localStorage.getItem("cortex.studio.appearance") ?? localStorage.getItem("cortexdb.theme");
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

  const [listQuery, setListQuery] = useState("");
  const requestedId=useRef("");
  useEffect(()=>{setListQuery(tab==="timeline"?requestedId.current:"");requestedId.current="";}, [tab]);
  const {inventoryState,loadMemories,library,nodes,edges,stats,paging,moreEdges,previewOnly}=useInventory(tab==="timeline",listQuery);
  const [error, setError] = useState<string | null>(null);

  const [draftQuery,setQuery]=useState<string|null>(null);
  const demoQuestion=locale==="zh"?"账单服务现在的超时时间是多少？":ix("Where do compliance records get written?");
  const query=draftQuery??(library?.demo?demoQuestion:"");
  // Freeze the visible value on focus. The demo can arrive between focus
  // and the first input event, including during composition or paste.
  const beginQueryEdit = () => setQuery(current => current ?? query);
  const [result, setResult] = useState<RetrieveResult | null>(null);
  const [pendingQuery, setPendingQuery] = useState<"retrieve" | "compile" | null>(null);
  const queryRequest = useRef<"retrieve" | "compile" | null>(null);
  const [retrieveFailed, setRetrieveFailed] = useState(false);
  const [retrieveInvalidated, setRetrieveInvalidated] = useState(false);
  const memoryRevision = useRef(0);

  const [context, setContext] = useState<CompileResult | null>(null);
  const [compiledQuery, setCompiledQuery] = useState("");
  const [compileFailed, setCompileFailed] = useState(false);
  const [compileInvalidated, setCompileInvalidated] = useState(false);
  const copyRequest = useRef(0);
  const [copyStatus, setCopyStatus] = useState<"copied" | "failed" | null>(null);
  const [budget, setBudget] = useState("300");
  const budgetValue = Number(budget);
  const budgetValid = budget.trim() !== "" && Number.isSafeInteger(budgetValue) && budgetValue > 0 && budgetValue <= MAX_INSPECTOR_BUDGET;
  const queryValid = query.trim().length > 0 && query.length <= MAX_INSPECTOR_QUERY;
  const contextDraftChanged = context !== null && (query.trim() !== compiledQuery || budgetValue !== context.max_tokens);
  const [managementTab, setManagementTab] = useState<ManagementTab>("portability");
  useEffect(() => {
    // Navigation only. No capability or implicit configuration reads.
    if (window.location.hash === "#agent-memory") {
      setTab("management");
      setManagementTab("memory-scope");
    }
  }, []);
  useEffect(() => { mainRegion.current?.scrollTo({ top: 0, behavior: "instant" }); }, [tab, managementTab]);

  const [commitsState, setCommitsState] = useState<"loading" | "ready" | "error">("loading");
  const commitsRequest = useRef(0);
  const [commits, setCommits] = useState<Commit[]>([]);
  const [rollbackMessage, setRollbackMessage] = useState<string | null>(null);
  const [rollbackPreview, setRollbackPreview] = useState<RollbackPreview | null>(null);
  const [rollbackBusy, setRollbackBusy] = useState(false);
  const rollbackRequest = useRef(false);
  const correctionRequest = useRef(false);
  const [correction, setCorrection] = useState<MemoryNode | null>(null);
  const [correctedText, setCorrectedText] = useState("");
  const [correcting, setCorrecting] = useState(false);
  const [corrected, setCorrected] = useState(false);
  const correctionField = useRef<HTMLTextAreaElement>(null);
  const correctionTrigger = useRef<HTMLButtonElement | null>(null);
  const rollbackHeading = useRef<HTMLHeadingElement>(null);
  const rollbackTrigger = useRef<HTMLButtonElement | null>(null);
  useEffect(() => {
    if (correction) correctionField.current?.focus();
  }, [correction, tab]);
  useEffect(() => {
    if (rollbackPreview) rollbackHeading.current?.focus();
  }, [rollbackPreview, tab]);

  const loadCommits = useCallback(async () => {
    const request = ++commitsRequest.current;
    setCommitsState("loading");
    try {
      const response = await fetch("/api/commits?limit=40", { cache: "no-store" });
      if (!response.ok) throw new Error("Commit history unavailable");
      const data = await response.json();
      if (!Array.isArray(data.commits) || !data.commits.every((commit: Commit) => commit &&
          Number.isSafeInteger(commit.id) && typeof commit.hash === "string" &&
          typeof commit.message === "string" && typeof commit.created_at === "string" &&
          Number.isSafeInteger(commit.op_count))) throw new Error("Invalid commit history");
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
    if (tab === "conflicts" && conflicts === null && !conflictsBusy && !scanError && !aliasesDirty) loadConflicts();
  }, [tab, conflicts, conflictsBusy, loadConflicts, scanError, aliasesDirty]);

  useEffect(() => {
    if (tab === "verify") void loadVerifyRules();
  }, [tab, loadVerifyRules]);

  useEffect(() => {
    loadCommits();
  }, [loadCommits]);

  async function runRetrieve() {
    if (queryRequest.current || !queryValid) return;
    const question = query.trim();
    const revision = memoryRevision.current;
    queryRequest.current = "retrieve";
    setPendingQuery("retrieve");
    setResult(null);
    setRetrieveFailed(false);
    setRetrieveInvalidated(false);
    setError(null);
    try {
      const response = await fetch("/api/retrieve", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ query: question, topK: 10 }),
      });
      const data = await response.json();
      if (revision !== memoryRevision.current) return;
      if (!response.ok) {
        setRetrieveFailed(true);
        setError(typeof data.error === "string" ? data.error : "Retrieval failed. Try again.");
        return;
      }
      if (!data || !Number.isFinite(data.residual) || !Number.isFinite(data.iterations) ||
          !Number.isFinite(data.took_ms) || typeof data.converged !== "boolean" ||
          !Array.isArray(data.ranked) || !data.ranked.every((entry: Ranked) => entry &&
            typeof entry.id === "string" && typeof entry.content === "string" &&
            typeof entry.via === "string" && Number.isFinite(entry.position) &&
            Number.isFinite(entry.score) && Number.isFinite(entry.rawScore)) ||
          !Array.isArray(data.frames) || !data.frames.every((frame: Frame) => frame &&
            Number.isFinite(frame.iteration) && Number.isFinite(frame.residual)) ||
          !Array.isArray(data.redirects) || !data.redirects.every((item: RetrieveResult["redirects"][number]) => item &&
            typeof item.from === "string" && typeof item.to === "string" &&
            typeof item.from_content === "string" && typeof item.to_content === "string" &&
            Number.isFinite(item.energy)) ||
          !Array.isArray(data.seeds) || !data.seeds.every((item: RetrieveResult["seeds"][number]) => item &&
            typeof item.id === "string" && typeof item.content === "string" && Number.isFinite(item.seedScore))) {
        throw new Error("Invalid retrieval response");
      }
      setResult({ ...data, query: question });
    } catch {
      if (revision !== memoryRevision.current) return;
      setRetrieveFailed(true);
      setError(isChinese ? "检索失败，请重试。" : "Retrieval failed. Try again.");
    } finally {
      queryRequest.current = null;
      setPendingQuery(null);
    }
  }

  async function runCompile() {
    if (queryRequest.current || !queryValid || !budgetValid) return;
    const question = query.trim();
    const maxTokens = budgetValue;
    const revision = memoryRevision.current;
    queryRequest.current = "compile";
    setPendingQuery("compile");
    setContext(null);
    setCompiledQuery("");
    setCompileFailed(false);
    setCompileInvalidated(false);
    copyRequest.current++;
    setCopyStatus(null);
    setError(null);
    try {
      const response = await fetch("/api/compile", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ query: question, max_tokens: maxTokens }),
      });
      const data = await response.json();
      if (revision !== memoryRevision.current) return;
      if (!response.ok) {
        setCompileFailed(true);
        setError(typeof data.error === "string" ? data.error : "Context compilation failed. Try again.");
        return;
      }
      if (!data || typeof data.text !== "string" || !Number.isFinite(data.tokens) ||
          !Number.isSafeInteger(data.tokens) || data.tokens < 0 ||
          data.max_tokens !== maxTokens || !["estimated", "tokenizer"].includes(data.count_mode) ||
          (data.telemetry_recorded !== undefined && typeof data.telemetry_recorded !== "boolean") ||
          (!Array.isArray(data.missing_constraint_ids) || !data.missing_constraint_ids.every((id: unknown) => typeof id === "string")) ||
          !Array.isArray(data.blocks) || !data.blocks.every((block: CompiledBlock) => block &&
            typeof block.kind === "string" && Number.isFinite(block.tokens) && Array.isArray(block.items) &&
            block.items.every(item => item && typeof item.id === "string" && typeof item.content === "string")) ||
          !Array.isArray(data.omitted) || !data.omitted.every((item: CompileResult["omitted"][number]) => item &&
            typeof item.id === "string" && typeof item.content === "string" &&
            typeof item.reason === "string") || !Array.isArray(data.deduplicated)) {
        throw new Error("Invalid compilation response");
      }
      setCompiledQuery(question);
      setContext(data);
    } catch {
      if (revision !== memoryRevision.current) return;
      setCompileFailed(true);
      setError(isChinese ? "编译上下文失败，请重试。" : "Context compilation failed. Try again.");
    } finally {
      queryRequest.current = null;
      setPendingQuery(null);
    }
  }

  async function copyContext() {
    if (!context?.text || contextDraftChanged || context.tokens > context.max_tokens || context.missing_constraint_ids.length > 0) return;
    const request = ++copyRequest.current;
    setCopyStatus(null);
    try {
      await navigator.clipboard.writeText(context.text);
      if (request === copyRequest.current) setCopyStatus("copied");
    } catch {
      if (request === copyRequest.current) setCopyStatus("failed");
    }
  }

  async function doRollback(commitId: number, receipt?: string) {
    if (rollbackRequest.current) return;
    rollbackRequest.current = true;
    setRollbackMessage(null);
    setRollbackPreview(null);
    setError(null);
    setRollbackBusy(true);
    let acceptedMutation = Boolean(receipt);
    try {
      const response = await fetch("/api/commits", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: receipt ? "rollback" : "rollback-preview", commit_id: commitId, receipt }),
      });
      if (response.status >= 400 && response.status < 500) acceptedMutation = false;
      const data = await response.json();
      if (!response.ok) throw new Error(data.error);
      if (receipt) {
        if (!data || !Number.isSafeInteger(data.undone) || data.undone < 0 ||
            !Number.isSafeInteger(data.ops) || data.ops < 0 || data.rolled_back_to !== commitId) throw new Error("Invalid rollback response");
        setRollbackMessage(isChinese ? `已回滚 ${data.undone} 个提交，逆序执行 ${data.ops} 项操作。` : `Reverted ${data.undone} commit(s), replaying ${data.ops} operation(s) in reverse.`);
        refreshManagementData();
      } else {
        if (!data || data.commitId !== commitId || typeof data.receipt !== "string" || !/^[a-f0-9]{64}$/i.test(data.receipt) ||
            !Array.isArray(data.commits) || !data.commits.every((item: RollbackPreview["commits"][number]) => item && Number.isSafeInteger(item.id) && typeof item.message === "string") ||
            !Array.isArray(data.changes) || !data.changes.every((item: RollbackPreview["changes"][number]) => item && typeof item.target === "string" && typeof item.summary === "string")) {
          throw new Error(isChinese ? "回滚预览无法读取，请重试。" : "Invalid rollback preview. Try again.");
        }
        setRollbackPreview(data);
      }
    } catch (failure) {
      if (acceptedMutation) {
        refreshManagementData();
        setError(isChinese ? "回滚结果无法核实，正在刷新历史。请确认数据状态后再操作。" : "Rollback outcome unknown. History is refreshing; verify before trying again.");
      } else {
        setError(failure instanceof Error ? failure.message : String(failure));
      }
    } finally {
      rollbackRequest.current = false;
      setRollbackBusy(false);
    }
  }

  function beginCorrection(node: MemoryNode, trigger?: HTMLButtonElement) {
    if (correctionRequest.current || !node.current || node.archived_at !== null || node.is_guardrail || node.valid_to !== null) return;
    setError(null);
    setCorrected(false);
    correctionTrigger.current = trigger ?? null;
    setCorrection(node);
    setCorrectedText(node.content);
    setTab("timeline");
  }

  function cancelCorrection() {
    setCorrection(null);
    correctionTrigger.current?.focus();
    correctionTrigger.current = null;
  }

  function cancelRollback() {
    setRollbackPreview(null);
    rollbackTrigger.current?.focus();
    rollbackTrigger.current = null;
  }

  async function applyCorrection() {
    if (!correction || correctionRequest.current) return;
    if (!paging && !nodes.some(node => node.id === correction.id && node.current && node.archived_at === null && !node.is_guardrail && node.valid_to === null)) {
      setCorrection(null);
      setError(isChinese ? "此记忆已不再是当前记录，请刷新时间线。" : "This memory is no longer current. Refresh the timeline.");
      return;
    }
    correctionRequest.current = true;
    setError(null);
    setCorrecting(true);
    let acceptedMutation = true;
    try {
      const response = await fetch("/api/memories", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "correct", id: correction.id, original: correction.content, content: correctedText }),
      });
      if (response.status >= 400 && response.status < 500) acceptedMutation = false;
      const result = await response.json();
      if (!response.ok) throw new Error(result.error);
      if (!result || typeof result.id !== "string" || !result.id.trim() || result.id === correction.id ||
          !Array.isArray(result.superseded) || result.superseded.length !== 1 || result.superseded[0] !== correction.id ||
          !Array.isArray(result.replacement_outcomes) || result.replacement_outcomes.length !== 1 ||
          result.replacement_outcomes[0]?.id !== correction.id || result.replacement_outcomes[0]?.status !== "superseded") {
        throw new Error("Invalid strict correction response");
      }
      setCorrection(null);
      setCorrected(true);
      refreshManagementData();
    } catch (failure) {
      if (acceptedMutation) {
        setCorrection(null);
        setCorrected(false);
        refreshManagementData();
        setError(isChinese ? "修正结果无法核实，正在刷新时间线。请确认数据状态后再操作。" : "Correction outcome unknown. Timeline is refreshing; verify before trying again.");
      } else {
        setError(failure instanceof Error ? failure.message : String(failure));
      }
    } finally {
      correctionRequest.current = false;
      setCorrecting(false);
    }
  }

  const refreshManagementData = () => {
    // Mutation callbacks from correction, rollback, imports and management panels
    // invalidate both the materialized output and responses already in flight.
    memoryRevision.current++;
    copyRequest.current++;
    setResult(null);
    setContext(null);
    setCompiledQuery("");
    setCopyStatus(null);
    setRetrieveInvalidated(true);
    setCompileInvalidated(true);
    setRetrieveFailed(false);
    setCompileFailed(false);
    invalidateAnalyses();
    void loadMemories();
    void loadCommits();
  };
  const isChinese = locale === "zh";
  const panelIcons = {portability:ArrowLeftRight,policies:BookCheck,candidates:Vote,models:Bot,tokens:ChartPie,database:Database,"memory-scope":Share2};
  const managementTabs = [
    ["portability", isChinese ? "导入导出" : ix("Import & export")],
    ["policies", isChinese ? "策略" : ix("Policies")],
    ["candidates", isChinese ? "候选审批" : ix("Candidate review")],
    ["models", isChinese ? "模型" : ix("Models")],
    ["tokens", isChinese ? "Token 统计" : ix("Token usage")],
    ["database", isChinese ? "数据库状态" : ix("Database status")],
    ["memory-scope", isChinese ? "Agent 记忆互通" : ix("Agent memory sharing")],
  ] as const;

  const navigation = [
    { label: isChinese ? "工作台" : ix("Workspace"), items: [
      ["overview", isChinese ? "概览" : ix("Overview"), LayoutDashboard],
      ["graph", t.tabGraph, Waypoints],
      ["context", t.tabContext, Package],
      ["comparison", t.tabComparison, ScanSearch],
    ] },
    { label: isChinese ? "记忆历史" : ix("Memory history"), items: [
      ["timeline", t.tabTimeline, History],
      ["commits", t.tabCommits, GitCommitVertical],
      ["diff", t.tabDiff, GitCompareArrows],
      ["conflicts", t.tabConflicts, AlertTriangle],
    ] },
    { label: isChinese ? "工具与管理" : ix("Tools & management"), items: [
      ["verify", t.tabVerify, ShieldCheck],
      ["benchmark", t.tabBenchmark, BarChart3],
      ["management", isChinese ? "管理" : ix("Management"), Settings],
    ] },
  ] as { label: string; items: [Tab, string, typeof Network][] }[];
  const pageDescriptions: Record<Tab, [string, string]> = {
    overview: ["A clear starting point for working with your selected database.", "从当前所选数据库出发，快速找到常用操作。"],
    graph: ["Explore relationships, retrieve memories and understand their ranking.", "浏览关系、检索记忆，查看排名原因。"],
    context: ["Compile relevant memories within a token budget.", "在 token 预算内编译相关记忆。"],
    comparison: ["Run two retrieval strategies against the same query.", "对同一查询比较两种检索策略。"],
    timeline: ["Inspect memory versions and corrections.", "检查记忆版本与修正记录。"],
    commits: ["Review recorded changes and preview rollbacks.", "查看已记录的变更与回滚预览。"],
    diff: ["Compare two moments in memory history.", "对比记忆历史中的两个时间点。"],
    conflicts: ["Find incompatible facts and review suggested resolutions.", "发现不兼容的事实，审阅处理建议。"],
    verify: ["Check a proposed action against the configured rules.", "根据已配置的规则检查拟执行的操作。"],
    benchmark: ["Review available benchmark measurements and their actual scope.", "查看已有实测基准及其适用范围。"],
    management: ["Manage imports, policies, models and database status.", "管理导入、策略、模型与数据库状态。"],
  };
  const activeGroup = navigation.find(group => group.items.some(([key]) => key === tab))!;
  const activeLabel = activeGroup.items.find(([key]) => key === tab)![1];
  const closeMobileNavigation = () => {
    setMobileNavOpen(false);
    const toggle = mobileNavToggle.current;
    if (toggle && toggle.offsetParent !== null) toggle.focus();
  };
  const navigate = (destination: Tab) => {
    setTab(destination);
    if (mobileNavOpen) closeMobileNavigation();
  };


  const pageKeywords: Record<Tab, string> = {
    overview: "overview home dashboard 概览 首页 工作台",
    graph: "graph search retrieval relationships 图谱 搜索 检索 关系",
    timeline: "timeline history memory correction 时间线 历史 修正",
    commits: "commits rollback history 提交 回滚 历史",
    context: "context compilation budget token 上下文 编译 预算",
    conflicts: "conflicts aliases 扫描 冲突 别名",
    benchmark: "benchmark performance report 基准 性能 报告",
    verify: "verify check action rule guardrail 校验 检查 规则 护栏",
    diff: "diff version comparison 版本 对比 差异",
    comparison: "comparison retrieval strategy 检索 对比 策略",
    management: "management settings 管理 设置",
  };
  const managementKeywords: Record<ManagementTab, string> = {
    portability: "import export portability backup 导入 导出 备份",
    policies: "policy guardrail rules 策略 规则 护栏",
    candidates: "candidate review approval 候选 审批",
    models: "models embeddings 模型 嵌入",
    tokens: "token usage consumption 用量 统计",
    database: "database status health storage 数据库 状态 健康 存储",
    "memory-scope": "agent private shared memory group isolation 互通 独立 共享 记忆",
  };
  const destinations = [
    ...navigation.flatMap(group => group.items.map(([key, label]) => ({
      id: key, label, group: group.label, keywords: pageKeywords[key], current: tab === key && key !== "management",
      select: () => navigate(key),
    }))),
    ...managementTabs.map(([key, label]) => ({
      id: "management-" + key, label, group: isChinese ? "管理" : ix("Management"),
      keywords: managementKeywords[key], current: tab === "management" && managementTab === key,
      select: () => { setManagementTab(key); navigate("management"); },
    })),
  ];
  useEffect(() => {
    mainRegion.current?.scrollTo(0,0);
  }, [tab,managementTab]);

  function changeLanguage(){
    const next=otherLocale(locale);
    setLanguage(next==="zh"?"zh-CN":"en");
    try { localStorage.setItem("cortex.studio.language",next==="zh"?"zh-CN":"en"); } catch {}
  }
  function changeTheme(){
    const next=otherMode(mode);
    setMode(next);
    try { localStorage.setItem("cortex.studio.appearance",next); } catch {}
  }
  const term=listQuery.trim().toLowerCase();
  const noMatch=isChinese?"没有匹配的记忆。":"No matching memories.";
  const contains=(...values:string[])=>values.some(v=>v.toLowerCase().includes(term));
  const visibleNodes=term && tab==="timeline" ? nodes.filter(n=>contains(n.id,n.content,n.topic??"")) : nodes;
  const visibleIds=term && tab==="timeline" ? new Set(visibleNodes.map(n=>n.id)) : null;
  const visibleEdges=visibleIds ? edges.filter(e=>visibleIds.has(e.to)||visibleIds.has(e.from)||contains(e.kind)) : edges;
  const visibleCommits=term && tab==="commits" ? commits.filter(c=>contains(c.message,c.hash,c.created_at,c.created_at.slice(0,19).replace("T"," "))) : commits;
  const liveNodes = visibleNodes.filter((node) => node.current && node.archived_at === null);
  const deadNodes = visibleNodes.filter((node) => node.archived_at === null && node.invalidated_at !== null);
  const futureNodes = visibleNodes.filter((node) => node.archived_at === null && node.invalidated_at === null && !node.current && node.future);
  const expiredNodes = visibleNodes.filter((node) => node.archived_at === null && node.invalidated_at === null && !node.current && !node.future);
  const archivedNodes = visibleNodes.filter((node) => node.archived_at !== null);

  function filterBar(label:string,count:number,total:number) {
    return <div className="ix-filter">
      <label><Search size={18} aria-hidden="true"/>
        <input aria-label={label} type="search" maxLength={500} value={listQuery} placeholder={label} onChange={e=>setListQuery(e.target.value)} />
      </label>
      <span role="status">{isChinese?`显示 ${count} / ${total} 条`:`Showing ${count} of ${total}`}</span>
      {listQuery && <button className="border px-3" onClick={e=>{setListQuery("");e.currentTarget.parentElement?.querySelector("input")?.focus()}}>{isChinese?"清除筛选":ix("Clear filter")}</button>}
    </div>;
  }

  return (
    <div className="inspector" data-rail={rail} data-page={tab} data-night={mode==="dark"}>
      <a href="#workspace-main" className="workspace-skip-link" onClick={event => { event.preventDefault(); mainRegion.current?.focus(); }}>
        {isChinese ? "跳到主要内容" : "Skip to main content"}
      </a>
      <div className="ix-brand">
        <button type="button" data-testid="workspace-brand" onClick={() => navigate("overview")} title={t.appSubtitle}
          aria-label={isChinese ? "打开工作台概览" : "Open workspace overview"}>
          <Mark/><span>CortexDB</span>
        </button>
        <button className="ix-collapse" data-testid="rail-toggle" onClick={()=>{
          setRail(!rail);
          try{localStorage.setItem("cortexdb.rail",rail?"0":"1");}catch{}
        }} title={rail?(isChinese?"展开侧栏":ix("Expand sidebar")):(isChinese?"收起侧栏":ix("Collapse sidebar"))}
          aria-expanded={!rail} aria-controls="workspace-nav-groups">
          {rail?<PanelLeftOpen size={18}/>:<PanelLeftClose size={18}/>}
        </button>
        <a href="/studio" className="studio-entry" aria-label={isChinese?"返回 Studio":ix("Back to Studio")} title="Studio"
          onClick={event=>{if(onStudio&&!event.ctrlKey&&!event.metaKey&&!event.shiftKey&&!event.altKey&&event.button===0){event.preventDefault();onStudio();}}}><PanelsTopLeft size={17}/><span>{isChinese?"返回 Studio":ix("Back to Studio")}</span><ArrowUpRight size={15}/></a>
      </div>
      <nav aria-label={isChinese ? "工作台导航" : "Workspace navigation"}
        onKeyDown={event => {
          if (event.key === "Escape" && mobileNavOpen) {
            event.preventDefault();
            closeMobileNavigation();
          }
        }}
        className="workspace-navigation">
        <button type="button" ref={mobileNavToggle} data-testid="workspace-nav-toggle" aria-expanded={mobileNavOpen} aria-controls="workspace-nav-groups"
          onClick={() => setMobileNavOpen(open => !open)}
          className="flex w-full min-h-11 items-center gap-2 px-4 py-2 text-sm font-semibold text-text focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent lg:hidden">
          <Menu size={18} aria-hidden="true" className="text-accent" />
          <span>{isChinese ? "导航" : "Navigate"}</span><span className="min-w-0 flex-1 truncate text-right text-muted">{activeLabel}</span>
          <ChevronDown size={17} className={mobileNavOpen ? "rotate-180" : ""} aria-hidden="true" />
        </button>
        <div id="workspace-nav-groups" className={`${mobileNavOpen ? "block" : "hidden"} max-h-[45dvh] space-y-3 overflow-y-auto px-3 pb-3 lg:block lg:max-h-none lg:space-y-5 lg:overflow-visible lg:px-3 lg:py-5`}>
          {navigation.map(group => (
            <div key={group.label}>
              <span className="block px-2 pb-1 text-[10px] font-semibold uppercase tracking-wider text-muted">{group.label}</span>
              <div className="grid grid-cols-2 gap-1 sm:grid-cols-4 lg:grid-cols-1">
              {group.items.map(([key, label, Icon]) => <button
                key={key} title={label} aria-label={label}
                type="button"
                data-testid={`tab-${key}`}
                onClick={() => navigate(key)}
                aria-pressed={tab === key}
                aria-current={tab === key ? "page" : undefined}
                className={`flex min-h-11 min-w-0 items-center gap-2.5 rounded-lg px-3 py-2 text-[13px] font-medium text-left focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent ${tab === key
                  ? "bg-accent/15 text-accent ring-1 ring-accent/35 font-semibold"
                  : "text-muted hover:bg-ink hover:text-text"}`}
              >
                <Icon size={18} strokeWidth={1.85} className="shrink-0" aria-hidden="true" />
                <span className="min-w-0 break-words leading-snug">{label}</span>
              </button>)}
              </div>
            </div>
          ))}
        </div>
        <div className="ix-version"><span>TC-SynPPR · {manifest.version}</span></div>
      </nav>


      <header className="ix-header">
        <div className="ix-title">
          <h1 data-testid="workspace-current">{activeLabel}</h1>{library&&<span className="ix-library" title={isChinese?"当前检查的库":"Inspecting"}>{library.group?"#"+library.group:library.demo||library.sample?(isChinese?"示例库":ix("Demo library")):(isChinese?"启动时选定的库":ix("Launch library"))}{library.readOnly&&(isChinese?" · 只读":ix(" · Read-only"))}</span>}
          <p>{ix(pageDescriptions[tab][isChinese?1:0])}</p>
        </div>
        <div className="ix-tools">
          <QuickNavigation locale={locale} destinations={destinations} />
          <button data-testid="locale-toggle" lang={otherLocale(locale)} disabled={!localeReady} onClick={changeLanguage} title={t.localeLabel}>
            <Globe2 size={17}/>{otherLocale(locale)==="zh"?"中文":"EN"}
          </button>
          <button data-testid="theme-toggle" disabled={!themeReady} onClick={changeTheme}
            title={mode==="dark"?t.themeLight:t.themeDark} aria-label={mode==="dark"?t.themeLight:t.themeDark}>
            {mode==="dark"?<Sun size={19}/>:<Moon size={19}/>}<span className="sr-only">{mode==="dark"?t.themeLight:t.themeDark}</span>
          </button>
        </div>
      </header>
      <div className="ix-body">
        {library&&<span className="ix-library ix-mobile-library">{library.group?"#"+library.group:library.demo||library.sample?(isChinese?"示例库":ix("Demo library")):(isChinese?"启动时选定的库":ix("Launch library"))}{library.readOnly&&(isChinese?" · 只读":ix(" · Read-only"))}</span>}
        <span data-testid="stats" className="flex basis-full flex-wrap items-center gap-2 text-xs font-mono text-muted sm:ml-auto sm:basis-auto">
          {inventoryState === "ready" ? <>
          <span title={isChinese ? "未失效是记录标记，不保证当前时刻有效。" : "Not invalidated is a record flag, not proof of current validity."}
            className="flex items-center gap-1.5 rounded-full border border-emerald-500/25 bg-emerald-500/10 px-2.5 py-0.5 text-text">
            <CircleDot size={9} aria-hidden="true" />
            {stats.live} {isChinese ? "未失效" : ix("not invalidated")}
            <span className="sr-only">{isChinese ? "不保证当前时刻有效。" : "This does not establish current validity."}</span>
          </span>
          <span className="flex items-center gap-1.5 rounded-full border border-rose-500/25 bg-rose-500/10 px-2.5 py-0.5 text-text">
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
                {isChinese ? "重试" : ix("Retry")}
              </button>
            </span>}
        </span>
      {error ? (
        <div role="alert" aria-live="assertive"
          data-testid="error-banner"
          className="flex shrink-0 items-center gap-2 border-b border-l-4 border-red-600 px-3 py-2 text-xs text-text"
          style={{ backgroundColor: "color-mix(in srgb, var(--panel) 92%, #dc2626 8%)" }}
        >
          <span className="font-semibold uppercase">{t.error}</span>
          <AlertTriangle size={13} className="shrink-0 text-red-600" aria-hidden="true" /> {error}
          <button className="ml-auto underline" onClick={() => setError(null)}>
            {isChinese ? "关闭" : "Dismiss"}
          </button>
        </div>
      ) : null}

      <main data-page={tab} id="workspace-main" ref={mainRegion} tabIndex={-1} className="inspector-workspace-content min-h-0 flex-1 overflow-y-auto p-3 sm:p-5 lg:p-6">
        {tab === "overview" && <OverviewPanel locale={locale} inventoryState={inventoryState} commitsState={commitsState} stats={stats} commits={commits}
          onNavigate={navigate} onImport={() => { setManagementTab("portability"); navigate("management"); }}
          onRetryInventory={() => void loadMemories()} onRetryCommits={() => void loadCommits()} />}
        {tab === "comparison" ? <RetrievalComparison locale={locale} /> : null}
        {tab === "management" && <div className="ix-management space-y-4">
          <nav aria-label={isChinese ? "管理面板" : "Management panels"} className="flex flex-wrap gap-2">
            {managementTabs.map(([key, label]) => { const Icon=panelIcons[key]; return <button key={key} aria-pressed={key === managementTab}
              data-testid={`management-${key}`} onClick={() => setManagementTab(key)}
              className={`min-h-11 rounded border border-line px-3 py-2 text-sm ${key === managementTab ? "bg-panel text-text font-semibold" : "text-muted"}`}>
              <Icon aria-hidden="true"/>{label}
            </button>})}
          </nav>
          {managementTab === "memory-scope" && <MemoryScopePanel locale={locale} />}
          {managementTab === "portability" && <PortabilityPanel locale={locale} onImported={refreshManagementData} />}
          {managementTab === "policies" && <PolicyPanel locale={locale} onChanged={refreshManagementData} />}
          {managementTab === "candidates" && <CandidateReviewPanel locale={locale} onChanged={refreshManagementData} />}
          {managementTab === "models" && <ModelPanel locale={locale} />}
          {managementTab === "database" && <DatabaseStatusPanel locale={locale} />}
          {managementTab === "tokens" && <TokenUsagePanel locale={locale} />}
        </div>}
        {tab === "graph" ? (
          <div className="ix-graph-page mx-auto max-w-6xl">
            <GraphExplorer ix={ix} key={graphTarget.nonce} target={graphTarget.id} moreEdges={moreEdges}
              group={library?.group} open={openConversation} run={{retrieval:result,compilation:context?{
                query:compiledQuery,ids:context.blocks.flatMap(block=>block.items.map(item=>item.id)),
                omitted:context.omitted.map(item=>item.id)}:null}} locale={locale} mode={mode} nodes={nodes} edges={edges} ready={inventoryState==="ready"} />
            <form id="memory-search" className="ix-search mb-3 space-y-2" onSubmit={(event) => { event.preventDefault(); void runRetrieve(); }}>
              <label htmlFor="retrieve-query" className="block text-[14px] font-medium text-text"><Search aria-hidden="true"/>{isChinese ? "检索记忆" : ix("Search memories")}</label>
              <div className="flex flex-wrap gap-2">
                <input
                  id="retrieve-query"
                  data-testid="query-input" maxLength={MAX_INSPECTOR_QUERY}
                  // The server shell has no change handler. An edit there would
                  // be replaced by the demo question during hydration.
                  disabled={!localeReady || pendingQuery !== null}
                  onFocus={beginQueryEdit}
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder={isChinese ? "输入要检索的问题" : ix("Ask the memory a question")}
                  aria-describedby="retrieve-help"
                  className="min-h-[44px] min-w-0 basis-full rounded border border-line bg-panel px-3 py-2 text-[16px] text-text placeholder:text-faint outline-none focus:border-blue-600 sm:flex-1 sm:basis-0"
                />
                <button
                  data-testid="run-retrieve"
                  type="submit"
                  disabled={pendingQuery !== null || !queryValid}
                  className="flex min-h-[44px] flex-1 items-center justify-center gap-1.5 rounded bg-blue-600 px-4 py-2 text-[14px] font-medium text-white disabled:opacity-50 sm:flex-none"
                >
                  <Search size={14} /> {pendingQuery === "retrieve" ? (isChinese ? "检索中…" : ix("Retrieving…")) : (isChinese ? "检索" : ix("Retrieve"))}
                </button>
              </div>
              {library?.demo&&<button className="ix-example" type="button" onClick={()=>setQuery(demoQuestion)}>{isChinese?"示例":ix("Example")} · {demoQuestion}</button>}
              <p id="retrieve-help" className="text-[14px] text-muted">
                {pendingQuery === "compile" ? (isChinese ? "请等待当前上下文编译完成。" : "Wait for the context compilation to finish.") :
                  !queryValid ? (isChinese ? "请输入问题后再检索。" : "Enter a question before retrieving.") :
                  (isChinese ? "输入问题，查看排名、种子以及检索路径。按回车提交。" : ix("Enter a question to inspect ranked memories, seeds and retrieval paths. Press Enter to submit."))}
              </p>
            </form>

            {pendingQuery === "retrieve" ? (
              <p data-testid="retrieve-pending" role="status" className="rounded border border-line bg-panel p-4 text-[14px] text-muted">{isChinese ? "正在检索并计算排名…" : "Retrieving memories and calculating rankings…"}</p>
            ) : !result ? (
              <div className="ix-placeholder">
                <Network size={30} className="mx-auto mb-2 opacity-30" />
                <p className="text-[14px]">{retrieveInvalidated ? (isChinese ? "记忆已更新。重新检索以获取当前结果。" : "Memory changed. Retrieve again for current results.") :
                  retrieveFailed ? (isChinese ? "未获得检索结果，请修改问题或重试。" : "No current result. Edit the question or retry.") :
                  (isChinese ? "运行检索，查看记忆的排名及来源。" : ix("Run a query to see where the graph walk landed and why each memory ranked where it did."))}</p>
              </div>
            ) : (
              <>
              <div data-testid="retrieve-result-summary" role="status" className="mb-3 rounded border border-line bg-panel p-4 text-[14px]">
                <p className="break-words font-medium">{isChinese ? "结果问题：" : "Results for: "}{result.query}</p>
                <p className="mt-1 flex flex-wrap gap-x-3 gap-y-1 text-[14px] text-muted">
                  <span>{result.ranked.length} {isChinese ? "条排名记忆" : "ranked memories"}</span>
                  <span>{result.redirects.length} {isChinese ? "次版本重定向" : "version redirects"}</span>
                  <span>{result.took_ms} ms</span>
                </p>
                {!result.converged && <p className="mt-2 font-medium text-text"><AlertTriangle size={14} className="mr-1 inline" aria-hidden="true" />{isChinese ? "检索未收敛，请谨慎参考排名。" : "Retrieval did not converge; interpret rankings with care."}</p>}
                {query.trim() !== result.query && <p data-testid="retrieve-draft-changed" className="mt-2 border-l-2 border-amber-500 pl-2 text-[14px] font-medium text-text">{isChinese ? "问题已修改。重新检索以更新结果。" : "Question edited. Retrieve again to update these results."}</p>}
              </div>
              <div className="grid min-w-0 grid-cols-1 gap-4 lg:grid-cols-3">
                <div className="min-w-0 space-y-4 lg:col-span-2">
                  <section className="rounded border border-line bg-panel p-3">
                    <h3 className="mb-1 text-[16px] font-semibold text-text">
                      {isChinese ? "记忆排名" : ix("Ranked memories")}
                    </h3>
                    <p className="mb-3 text-[14px] text-muted">{isChinese ? "排名分用于比较本次检索的条目，不是正确概率。" : "Ranking scores compare items within this retrieval; they are not probabilities of correctness."}</p>
                    <ul data-testid="ranked-list" className="space-y-2">
                      {result.ranked.length === 0 && <li data-testid="ranked-empty" className="rounded bg-ink p-3 text-[14px] text-muted">{isChinese ? "未找到匹配的当前记忆。尝试另一种说法。" : "No ranked memories returned. Try a more specific question."}</li>}
                      {result.ranked.map((entry) => (
                        <li
                          key={entry.id}
                          data-testid={`ranked-${entry.id}`}
                          className="grid min-w-0 grid-cols-[2rem_minmax(0,1fr)] items-start gap-x-3 gap-y-2 rounded border border-line/60 bg-ink p-3"
                        >
                          <span className="rounded bg-panel py-1.5 text-center font-mono text-[14px] font-semibold text-text">
                            {entry.position}
                          </span>
                          <span className="min-w-0 flex-1">
                            <span className="block whitespace-pre-wrap break-words text-[14px] leading-relaxed text-text">
                              {entry.content}
                            </span>
                            <span className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-[12px] text-muted">
                              <span className="min-w-0 break-all"><span className="font-medium">ID: </span><code className="select-text">{entry.id}</code></span>
                              <span className="min-w-0 break-all">{isChinese ? "来源" : "via"} {entry.via}</span>
                              <button type="button" className="ix-evidence-link" onClick={()=>graphAt(entry.id)}>{isChinese?"查看记忆来源":ix("Inspect memory source")}</button>
                              {entry.is_guardrail ? (
                                <span className="flex items-center gap-1 font-medium text-text">
                                  <ShieldAlert size={12} /> {isChinese ? "约束规则" : "guardrail"}
                                </span>
                              ) : null}
                            </span>
                          </span>
                          <span className="col-start-2 flex flex-wrap gap-x-4 gap-y-1 border-t border-line/40 pt-2 text-[12px] text-muted">
                            <span>{isChinese ? "排名分" : ix("Rank score")} <strong className="font-mono font-semibold text-text">{entry.score.toFixed(5)}</strong></span>
                            <span>{isChinese ? "原始分" : ix("Raw score")} <code>{entry.rawScore.toFixed(5)}</code></span>
                          </span>
                        </li>
                      ))}
                    </ul>
                  </section>

                  <section className="rounded border border-line bg-panel p-3">
                    <h3 className="mb-2 flex items-center gap-2 text-[14px] font-semibold text-text">
                      <ArrowRight size={14} /> {isChinese ? "已触发的版本重定向（REPLACED_BY）" : "REPLACED_BY redirects that fired"}
                    </h3>
                    {result.redirects.length === 0 ? (
                      <p className="text-[14px] text-muted">
                        {isChinese ? "无重定向：本次查询未向已失效节点分配权重。" : "None. No invalidated node received mass from this query."}
                      </p>
                    ) : (
                      <ul data-testid="redirect-list" className="space-y-1">
                        {result.redirects.map((redirect) => (
                          <li
                            key={`${redirect.from}-${redirect.to}`}
                            className="rounded border border-line/60 bg-ink p-3"
                          >
                            <div className="flex flex-wrap items-center gap-1.5 break-all text-[12px]">
                              <span className="min-w-0 break-all font-mono text-text">{redirect.from}</span>
                              <ArrowRight size={14} className="shrink-0 text-muted" />
                              <span className="min-w-0 break-all font-mono text-text">{redirect.to}</span>
                              <span className="ml-auto font-mono text-muted">
                                {isChinese ? "权重" : "energy"} {redirect.energy.toFixed(6)}
                              </span>
                            </div>
                            <p className="mt-2 whitespace-pre-wrap break-words text-[14px] leading-relaxed text-muted">
                              {redirect.from_content} → {redirect.to_content}
                            </p>
                          </li>
                        ))}
                      </ul>
                    )}
                  </section>
                </div>

                <div className="min-w-0 space-y-4">
                  <section className="rounded border border-line bg-panel p-3">
                    <details open>
                    <summary data-testid="iteration-toggle" className="mb-2 min-h-[44px] cursor-pointer rounded py-2 text-[14px] font-semibold text-text focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-600">
                      {isChinese ? "迭代收敛" : "Power iteration"}
                    </summary>
                    <dl className="mb-3 space-y-1.5 text-[14px]">
                      <div className="flex justify-between">
                        <dt className="text-muted">{isChinese ? "迭代次数" : "iterations"}</dt>
                        <dd data-testid="iterations" className="font-mono text-text">
                          {result.iterations}
                        </dd>
                      </div>
                      <div className="flex justify-between">
                        <dt className="text-muted">{isChinese ? "是否收敛" : "converged"}</dt>
                        <dd
                          className="font-medium text-text"
                        >
                          {result.converged ? (isChinese ? "是" : "yes") : (isChinese ? "否（达到最大次数）" : "no (max iterations)")}
                        </dd>
                      </div>
                      <div className="flex justify-between">
                        <dt className="text-muted">{isChinese ? "残差" : "residual"}</dt>
                        <dd className="font-mono text-text">
                          {result.residual.toExponential(2)}
                        </dd>
                      </div>
                      <div className="flex justify-between">
                        <dt className="text-muted">{isChinese ? "耗时" : "took"}</dt>
                        <dd className="font-mono text-text">{result.took_ms} ms</dd>
                      </div>
                    </dl>

                    <div data-testid="residual-curve" className="space-y-0.5">
                      {result.frames.map((frame) => {
                        const max = Math.max(...result.frames.map((f) => f.residual), 1e-9);
                        const width = Math.max(2, (frame.residual / max) * 100);
                        return (
                          <div key={frame.iteration} className="flex items-center gap-1">
                            <span className="w-6 text-right text-[12px] text-muted">
                              {frame.iteration}
                            </span>
                            <div className="h-1.5 flex-1 rounded-sm bg-ink">
                              <div
                                className="h-full rounded-sm bg-blue-600"
                                style={{ width: `${width}%` }}
                              />
                            </div>
                            <span className="w-20 text-right font-mono text-[12px] text-muted">
                              {frame.residual.toExponential(1)}
                            </span>
                          </div>
                        );
                      })}
                    </div>
                    </details>
                  </section>

                  <section className="rounded border border-line bg-panel p-3">
                    <details open>
                    <summary data-testid="seed-toggle" className="mb-2 min-h-[44px] cursor-pointer rounded py-2 text-[14px] font-semibold text-text focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-600">
                      {isChinese ? "种子向量" : "Seed vector"} ({result.seeds.length})
                    </summary>
                    <ul data-testid="seed-list" className="space-y-1">
                      {result.seeds.length === 0 && <li className="text-[12px] text-muted">{isChinese ? "没有匹配的检索种子。" : "No retrieval seeds."}</li>}
                      {result.seeds.map((seed) => (
                        <li key={seed.id} className="rounded bg-ink p-2 text-[12px]">
                          <div className="flex flex-wrap items-center gap-1 break-all">
                            <span className="min-w-0 font-mono text-text">{seed.id}</span>
                            <span className="ml-auto font-mono text-muted">
                              {seed.seedScore.toFixed(5)}
                            </span>
                          </div>
                          <div className="mt-1 whitespace-pre-wrap break-words text-[14px] leading-relaxed text-muted">{seed.content}</div>
                        </li>
                      ))}
                    </ul>
                    <p className="mt-2 text-[12px] leading-relaxed text-muted">
                      {isChinese ? "已失效节点可以作为检索种子，使旧词汇引导到旧版本，再将权重转移到当前版本；已失效节点不会被返回。" : "Invalidated nodes CAN seed a query, so stale vocabulary lands on the dead fact and its mass is redirected to current truth. They are never returned."}
                    </p>
                    </details>
                  </section>
                </div>
              </div>
              </>
            )}
          </div>
        ) : null}

        {tab === "context" ? (
          <div className="mx-auto max-w-5xl">
            <form className="mb-3 space-y-2" onSubmit={(event) => { event.preventDefault(); void runCompile(); }}>
              <label htmlFor="compile-question" className="block text-[14px] font-medium text-text"><Package aria-hidden="true"/>{isChinese ? "编译上下文" : ix("Compile context")}</label>
              <div className="flex flex-wrap items-end gap-2">
                <input id="compile-question" data-testid="compile-query" maxLength={MAX_INSPECTOR_QUERY} aria-label={isChinese ? "编译问题" : ix("Context question")}
                  disabled={!localeReady || pendingQuery !== null} onFocus={beginQueryEdit} value={query} onChange={(e) => setQuery(e.target.value)}
                  placeholder={isChinese ? "输入要编译的问题" : ix("Question to compile")} aria-describedby="compile-help"
                  className="min-h-[44px] min-w-0 basis-full rounded border border-line bg-panel px-3 py-2 text-[16px] text-text outline-none focus:border-blue-600 sm:flex-1 sm:basis-0" />
                <label className="flex flex-col gap-1 text-[12px] text-muted">
                  {isChinese ? "最大 Token 数" : ix("Max tokens")}
                  <input data-testid="budget-input" disabled={pendingQuery !== null} type="number" min={1} max={MAX_INSPECTOR_BUDGET} step={1} required value={budget}
                    aria-invalid={!budgetValid} aria-describedby="compile-help" onChange={(e) => setBudget(e.target.value)}
                    className="min-h-[44px] w-28 rounded border border-line bg-panel px-2 py-2 text-[16px] text-text outline-none focus:border-blue-600" />
                </label>
                <button data-testid="run-compile" type="submit" disabled={pendingQuery !== null || !queryValid || !budgetValid}
                  className="min-h-[44px] flex-1 rounded bg-blue-600 px-4 py-2 text-[14px] font-medium text-white disabled:opacity-50 sm:flex-none">
                  {pendingQuery === "compile" ? (isChinese ? "编译中…" : "Compiling…") : (isChinese ? "编译" : ix("Compile"))}
                </button>
              </div>
              <p id="compile-help" className="text-[14px] text-muted">
                {!budgetValid ? (isChinese ? "Token 预算必须是 1–65536 的整数。" : "Token budget must be an integer from 1 to 65536.") :
                  pendingQuery === "retrieve" ? (isChinese ? "请等待当前检索完成。" : "Wait for retrieval to finish.") :
                  (isChinese ? "Token 预算限制生成的上下文大小。按回车提交。" : "The token budget limits the size of the compiled context. Press Enter to submit.")}
              </p>
            </form>

            {pendingQuery === "compile" ? (
              <p data-testid="compile-pending" role="status" className="rounded border border-line bg-panel p-4 text-[14px] text-muted">{isChinese ? "正在选择记忆并编译上下文…" : "Selecting memories and compiling context…"}</p>
            ) : !context ? (
              <div className="ix-placeholder">
                <Package size={30} className="mx-auto mb-2 opacity-30" />
                <p className="text-[14px]">{compileInvalidated ? (isChinese ? "记忆已更新。重新编译以获取当前输出。" : "Memory changed. Compile again for current output.") :
                  compileFailed ? (isChinese ? "未获得编译结果，请修改问题或重试。" : "No current output. Edit the question or retry.") :
                  (isChinese ? "将问题编译为 Token 预算内的上下文。" : "Compile a query into a token-bounded context fragment.")}</p>
              </div>
            ) : (
              <>
              <div data-testid="context-result-summary" role="status" className="mb-3 rounded border border-line bg-panel p-4 text-[14px]">
                <p className="break-words font-medium">{isChinese ? "编译问题：" : "Compiled for: "}{compiledQuery}</p>
                <p className="mt-1 flex flex-wrap gap-x-3 gap-y-1 text-[14px] text-muted">
                  <span>{context.blocks.reduce((total, block) => total + block.items.length, 0)} {isChinese ? "条纳入" : "included items"}</span>
                  <span>{context.omitted.length} {isChinese ? "条省略" : "omitted"}</span>
                  <span>{context.deduplicated.length} {isChinese ? "条已去重" : "deduplicated items"}</span>
                </p>
                {context.missing_constraint_ids.length > 0 && <p role="alert" data-testid="compile-incomplete-constraints" className="mt-2 border-l-4 border-red-500 pl-2 text-[14px] font-semibold text-text">{isChinese ? `仍缺少 ${context.missing_constraint_ids.length} 条必要约束。此输出仅供检查，请增加预算并重新编译。` : `${context.missing_constraint_ids.length} required constraints are missing. Output is for inspection only; increase the budget and recompile.`}</p>}
                {context.telemetry_recorded === false && <p role="status" data-testid="compile-telemetry-warning" className="mt-2 text-[14px] text-muted">{isChinese ? "上下文已编译，但本次用量未能记录。" : "Context compiled, but this run's usage could not be recorded."}</p>}
                {contextDraftChanged && <p data-testid="compile-draft-changed" className="mt-2 border-l-2 border-amber-500 pl-2 text-[14px] font-medium text-text">{isChinese ? "问题或预算已修改。重新编译以更新输出。" : "Question or budget edited. Compile again to update this output."}</p>}
              </div>
              <div className="grid min-w-0 grid-cols-1 gap-4 lg:grid-cols-2">
                <section className="min-w-0 rounded border border-line bg-panel p-3">
                  <h3 className="mb-2 flex flex-wrap items-center gap-2 text-[16px] font-semibold text-text">
                    {isChinese ? "编译输出" : "Compiled output"}
                    <span
                      data-testid="token-count"
                      className="ml-auto rounded bg-ink px-2 py-1 text-[12px] font-medium text-text"
                    >
                      {context.tokens} / {context.max_tokens} {context.count_mode === "estimated"
                        ? (isChinese ? "估算 Token" : "estimated tokens")
                        : (isChinese ? "Token" : "tokens")}
                    </span>
                  </h3>
                  <progress data-testid="token-utilization" className="mb-2 h-2 w-full accent-blue-600" value={Math.max(0, Math.min(context.tokens, context.max_tokens))} max={Math.max(1, context.max_tokens)}
                    aria-label={isChinese ? "Token 预算使用量" : "Token budget utilization"} />
                  <p className="mb-3 text-[14px] text-muted">{context.tokens <= context.max_tokens
                    ? `${context.max_tokens - context.tokens} ${context.count_mode === "estimated" ? (isChinese ? "估算剩余 Token" : "estimated tokens remaining") : (isChinese ? "剩余 Token" : "tokens remaining")}`
                    : (isChinese ? "输出超出预算，请检查后再使用。" : "Output exceeds the budget; review before use.")}</p>
                  <div className="mb-2 flex flex-wrap items-center gap-2">
                    <button data-testid="copy-context" type="button" disabled={!context.text || contextDraftChanged || context.tokens > context.max_tokens || context.missing_constraint_ids.length > 0} onClick={() => void copyContext()}
                      className="min-h-[44px] rounded border border-line px-3 py-2 text-[14px] font-medium text-text hover:bg-ink disabled:opacity-50">{isChinese ? "复制上下文" : ix("Copy context")}</button>
                    {copyStatus && !contextDraftChanged && <span data-testid="copy-context-feedback" role="status" className="text-[12px] text-muted">
                      {copyStatus === "copied" ? (isChinese ? "已复制。" : ix("Copied.")) : (isChinese ? "无法自动复制，请手动选择文本。" : "Clipboard unavailable. Select the text to copy manually.")}
                    </span>}
                  </div>
                  <pre data-testid="compiled-text" tabIndex={0} aria-label={isChinese ? "编译输出" : "Compiled output"}
                    className="max-h-[520px] overflow-auto whitespace-pre-wrap break-words rounded bg-ink p-3 font-mono text-[14px] leading-relaxed text-text">
                    {context.text || (isChinese ? "没有可编译的上下文。" : "No text was emitted for this query.")}
                  </pre>
                </section>

                <div className="min-w-0 space-y-3">
                  <section className="rounded border border-line bg-panel p-3">
                    <h3 className="mb-2 text-[16px] font-semibold text-text">
                      {isChinese ? "上下文分块" : "Blocks"}
                    </h3>
                    {context.blocks.length === 0 && <p className="text-[12px] text-muted">{isChinese ? "没有纳入的上下文分块。" : "No included context blocks."}</p>}
                    {context.blocks.map((block) => (
                      <div key={block.kind} className="mb-3 rounded bg-ink p-3">
                        <div className="mb-2 flex flex-wrap items-center gap-2">
                          <span className="break-words text-[14px] font-semibold text-text">
                            {block.kind}
                          </span>
                          <span className="text-[12px] text-muted">
                            {block.tokens} {isChinese ? "Token" : "tokens"} · {block.items.length} {isChinese ? "条" : "items"}
                          </span>
                        </div>
                        <ul className="space-y-0.5">
                          {block.items.map((item) => (
                            <li key={item.id} className="whitespace-pre-wrap break-words text-[14px] leading-relaxed text-text">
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
                      className="rounded border border-line bg-panel p-3"
                    >
                      <h3 className="mb-2 flex items-center gap-2 text-[16px] font-semibold text-text">
                        <AlertTriangle size={16} /> {context.omitted.length} {isChinese ? "条省略" : "omitted"}
                      </h3>
                      <p className="mb-3 text-[14px] leading-relaxed text-muted">
                        {isChinese ? "这些记忆相关，但没有纳入预算。输出会说明省略情况，避免静默截断被误认为完整。" : "These were relevant but did not fit. The model is told so in the output; a silent truncation would look complete."}
                      </p>
                      <ul className="space-y-0.5">
                        {context.omitted.slice(0, 6).map((entry) => (
                          <li key={entry.id} className="whitespace-pre-wrap break-words text-[14px] leading-relaxed text-text">
                            · {entry.content}{entry.reason && <span className="block text-[12px] text-muted">{entry.reason}</span>}
                          </li>
                        ))}
                      </ul>
                      {context.omitted.length > 6 && (
                        <details className="mt-3 border-t border-line/50 pt-1">
                          <summary data-testid="omitted-expand" className="min-h-[44px] cursor-pointer rounded py-3 text-[14px] font-medium text-text focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-600">
                            {isChinese ? `查看其余 ${context.omitted.length - 6} 条省略记录` : `View ${context.omitted.length - 6} more omitted items`}
                          </summary>
                          <ul data-testid="omitted-rest" className="space-y-2">
                            {context.omitted.slice(6).map(entry => (
                              <li key={entry.id} className="whitespace-pre-wrap break-words text-[14px] leading-relaxed text-text">
                                · {entry.content}{entry.reason && <span className="block text-[12px] text-muted">{entry.reason}</span>}
                              </li>
                            ))}
                          </ul>
                        </details>
                      )}
                    </section>
                  ) : (
                    <section
                      data-testid="omitted-panel"
                      className="rounded border border-line bg-panel p-3 text-[14px] text-text"
                    >
                      {isChinese ? "没有省略：未报告预算导致的省略。" : "Nothing omitted: no budget omissions were reported."}
                    </section>
                  )}
                </div>
              </div>
              </>
            )}
          </div>
        ) : null}

        {tab === "timeline" ? inventoryState !== "ready" ? (
          <section className="mx-auto max-w-5xl rounded border border-line bg-panel p-3 text-[14px]">
            {inventoryState === "loading" ? <p role="status">{isChinese ? "正在加载时间线…" : "Loading timeline…"}</p> :
              <p role="alert" className="flex flex-wrap items-center gap-2">{isChinese ? "时间线不可用，未确认记忆数量。" : "Timeline unavailable. Memory counts are unverified."}
                <button data-testid="timeline-retry" type="button" onClick={() => void loadMemories()} className="min-h-[44px] rounded border border-line px-3 py-2">{isChinese ? "重试" : ix("Retry")}</button>
              </p>}
          </section>
        ) : (
          <div className="mx-auto max-w-5xl">
            {filterBar(isChinese?"按内容、主题或 ID 查找记忆":ix("Filter by memory, topic or ID"),visibleNodes.length,stats.nodes)}
            {paging&&<div className="ix-paging" data-testid="inventory-paging">
              <button disabled={paging.reading||!paging.canBack} onClick={paging.back}>{isChinese?"上一页":ix("Previous page")}</button>
              <span role="status">{paging.reading?(isChinese?"正在读取…":ix("Loading…")):paging.failed?(isChinese?"读取失败":"Read failed"):(isChinese?"第 "+paging.page+" 页 · 当前页计数":"Page "+paging.page+" · Counts on this page")}</span>
              {paging.failed?<button onClick={paging.retry}>{isChinese?"重试":ix("Retry")}</button>:
                <button disabled={paging.reading||!paging.canNext} onClick={paging.next}>{isChinese?"下一页":ix("Next page")}</button>}
            </div>}
            {corrected && <p role="status" className="mb-3 text-[14px]">{isChinese ? "已保存新版本。" : ix("Corrected memory saved.")}</p>}
            {correction && <form className="mb-3 space-y-3 rounded border border-line bg-panel p-3" data-testid="correction-form"
              onSubmit={(event) => { event.preventDefault(); void applyCorrection(); }}
              onKeyDown={(event) => { if (event.key === "Escape" && !correcting) { event.preventDefault(); cancelCorrection(); } }}>
              <label className="grid gap-2 text-[14px]">{isChinese ? "修正后的记忆" : ix("Corrected memory")}
                <textarea ref={correctionField} aria-label={isChinese ? "修正后的记忆" : ix("Corrected memory")} value={correctedText} onChange={(event) => setCorrectedText(event.target.value)}
                  disabled={correcting} rows={3} required maxLength={64_000} className="rounded border border-line bg-ink p-2" />
              </label>
              <p className="text-[14px] text-muted">{isChinese ? "原始版本" : ix("Original version")} · {correction.content}</p>
              <div className="flex gap-3 text-[14px]">
                <button disabled={correcting || correctedText.trim() === correction.content || !correctedText.trim()} type="submit" className="min-h-[44px] rounded border border-line px-3 py-2 disabled:opacity-50">{correcting ? (isChinese ? "保存中…" : ix("Saving…")) : (isChinese ? "保存修正" : ix("Save correction"))}</button>
                <button disabled={correcting} type="button" onClick={cancelCorrection} className="min-h-[44px] rounded border border-line px-3 py-2">{isChinese ? "取消" : ix("Cancel")}</button>
              </div>
            </form>}
            <p className="mb-3 text-[14px] leading-relaxed text-muted">
              {isChinese ? "修正不会覆盖原记录。被替代的事实保留 " : "A correction never overwrites a row. The superseded fact keeps an "}
              <span className="font-mono text-text">invalidated_at</span>{isChinese ? "，仍可查询当时的认知。活动度是当前衰减权重 " : ' and stays queryable for "what did we believe then". Activity is the instantaneous decay weight '}
              <span className="font-mono text-faint">w_i</span>.
            </p>

            <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
              <section className="rounded border border-line bg-panel p-3">
                <h3 className="mb-2 flex items-center gap-2 text-[14px] font-semibold text-text">
                  <CircleDot size={14} /> {isChinese ? "当前有效" : ix("Current")} ({liveNodes.length})
                </h3>
                <ul data-testid="live-list" className="space-y-1">
                  {liveNodes.length === 0 && <li className="text-[14px] text-muted">{term ? noMatch : isChinese ? "没有当前记忆。" : "No live memories yet."}</li>}
                  {liveNodes.map((node) => (
                    <li
                      key={node.id}
                      data-testid={`live-${node.id}`}
                      className="flex flex-wrap items-start gap-2 rounded bg-ink p-2"
                    >
                      {node.is_guardrail ? (
                        <ShieldAlert size={8} className="mt-0.5 shrink-0 text-amber-500" />
                      ) : (
                        <CircleDot size={8} className="mt-0.5 shrink-0 text-emerald-600" />
                      )}
                      <span className="min-w-0 flex-1 whitespace-pre-wrap break-words text-[14px] leading-relaxed text-text">
                        {node.content}
                        {node.paused&&<span className="ix-graph-badge" data-state="paused">{isChinese?"已暂停检索":ix("Retrieval paused")}</span>}
                        <button type="button" className="ix-evidence-link" onClick={()=>graphAt(node.id)}>{isChinese?"查看记忆来源":ix("Inspect memory source")}</button>
                        <span className="mt-1 block text-[12px] text-muted">{isChinese ? "有效起始：" : "Valid from: "}<time dateTime={node.valid_from}>{node.valid_from.slice(0, 19).replace("T", " ")}</time></span>
                        {node.valid_to && <span className="block text-[12px] text-muted">{isChinese ? "有效截止：" : "Valid until: "}<time dateTime={node.valid_to}>{node.valid_to.slice(0, 19).replace("T", " ")}</time></span>}
                      </span>
                      <span className="shrink-0 font-mono text-[12px] text-muted">
                        {node.activity.toFixed(3)}
                      </span>
                      {!node.is_guardrail && (node.valid_to === null ? <button disabled={correcting} onClick={(event) => beginCorrection(node, event.currentTarget)} className="min-h-[44px] shrink-0 rounded border border-line px-3 py-2 text-[14px] text-text hover:bg-panel disabled:opacity-50">
                        {isChinese ? "修正" : ix("Correct")}
                      </button> : <span className="text-[12px] leading-relaxed text-muted" data-testid={`bounded-correction-${node.id}`}>
                        {isChinese ? "已设定有效截止时间；无法直接修正。" : "Validity has an end date; direct correction is unavailable."}
                      </span>)}
                    </li>
                  ))}
                </ul>
              </section>

              <section className="rounded border border-line bg-panel p-3">
                <h3 className="mb-2 flex items-center gap-2 text-[14px] font-semibold text-text">
                  <CircleSlash size={14} /> {isChinese ? "已替代／失效" : ix("Superseded")} ({deadNodes.length})
                </h3>
                <ul data-testid="dead-list" className="space-y-[3px]">
                  {deadNodes.map((node) => (
                    <li
                      key={node.id}
                      data-testid={`dead-${node.id}`}
                      className="rounded bg-ink px-1.5 py-1"
                    >
                      <span className="block whitespace-pre-wrap break-words text-[14px] leading-relaxed text-muted">
                        {node.content}
                      </span>
                      <span className="text-[12px] text-muted">
                        {isChinese ? "失效于" : "invalidated"} <time dateTime={node.invalidated_at ?? undefined}>{node.invalidated_at?.slice(0, 19).replace("T", " ")}</time>
                      </span>
                    </li>
                  ))}
                  {deadNodes.length === 0 ? (
                    <li className="text-[14px] text-faint">{term ? noMatch : isChinese ? "尚无被替代的记忆。" : "Nothing superseded yet."}</li>
                  ) : null}
                </ul>
              </section>
            </div>

            <div className="mt-3 grid grid-cols-1 gap-3 md:grid-cols-2">
              {([
                { key: "future", title: isChinese ? "待生效" : ix("Scheduled"), nodes: futureNodes, empty: isChinese ? "没有待生效记忆。" : "No scheduled memories.", useEnd: false },
                { key: "expired", title: isChinese ? "已过期" : ix("Expired"), nodes: expiredNodes, empty: isChinese ? "没有已过期记忆。" : "No expired memories.", useEnd: true },
              ]).map(group => <section key={group.key} className="min-w-0 rounded border border-line bg-panel p-3">
                <h3 className="mb-2 text-[14px] font-semibold text-text">{group.title} ({group.nodes.length})</h3>
                <ul data-testid={`${group.key}-list`} className="space-y-1">
                  {group.nodes.length === 0 && <li className="text-[14px] text-muted">{term ? noMatch : group.empty}</li>}
                  {group.nodes.map(node => <li key={node.id} data-testid={`${group.key}-${node.id}`} className="rounded bg-ink p-2">
                    <p className="break-words text-[14px] text-text">{node.content}</p>
                    <p className="mt-1 text-[12px] text-muted">{group.useEnd ? (isChinese ? "有效截止：" : "Valid until: ") : (isChinese ? "有效起始：" : "Valid from: ")}
                      <time dateTime={group.useEnd ? node.valid_to ?? undefined : node.valid_from}>{(group.useEnd ? node.valid_to : node.valid_from)?.slice(0, 19).replace("T", " ") ?? "—"}</time>
                    </p>
                  </li>)}
                </ul>
              </section>)}
            </div>

            <section className="mt-3 min-w-0 rounded border border-line bg-panel p-3">
              <h3 className="mb-1 text-[14px] font-semibold text-text">{isChinese ? "已归档" : ix("Archived")} ({archivedNodes.length})</h3>
              <p className="mb-2 text-[12px] text-muted">{isChinese ? "归档记录保留用于回顾，不参与当前检索，也不能直接修正。" : "Archived records remain available for review, but are excluded from retrieval and direct correction."}</p>
              <ul data-testid="archived-list" className="space-y-1">
                {archivedNodes.length === 0 && <li className="text-[14px] text-muted">{term ? noMatch : isChinese ? "尚无归档记忆。" : "No archived memories."}</li>}
                {archivedNodes.map(node => <li key={node.id} data-testid={`archived-${node.id}`} className="rounded bg-ink p-2">
                  <p className="break-words text-[14px] text-text">{node.content}</p>
                  <p className="mt-1 text-[12px] text-muted">{isChinese ? "归档于：" : "Archived at: "}<time dateTime={node.archived_at ?? undefined}>{node.archived_at?.slice(0, 19).replace("T", " ")}</time></p>
                </li>)}
              </ul>
            </section>

            <section className="mt-3 rounded border border-line bg-panel p-3">
              <h3 className="mb-2 text-[14px] font-semibold text-text">
                {isChinese ? "因果关系" : "Causal edges"} ({visibleEdges.length}{moreEdges?"+":""})
              </h3>
              <ul data-testid="edge-list" className="grid grid-cols-1 gap-1 md:grid-cols-2">
                {visibleEdges.length === 0 && <li className="text-[14px] text-muted">{term ? (isChinese?"没有匹配的关系。":"No matching relationships.") : isChinese ? "尚无因果关系。" : "No causal relationships yet."}</li>}
                {visibleEdges.map((edge) => (
                  <li key={edge.id} className="flex flex-wrap items-center gap-1 break-all text-[12px]">
                    <span className="font-mono text-muted">{edge.from}</span>
                    <span className="font-medium text-text">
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
          <section className="mx-auto max-w-4xl rounded border border-line bg-panel p-3 text-[14px]">
            {commitsState === "loading" ? <p role="status">{isChinese ? "正在加载提交…" : "Loading commit history…"}</p> :
              <p role="alert" className="flex flex-wrap items-center gap-2">{isChinese ? "无法读取提交历史。" : "Commit history unavailable."}
                <button data-testid="commits-retry" type="button" onClick={() => void loadCommits()} className="min-h-[44px] rounded border border-line px-3 py-2">{isChinese ? "重试" : ix("Retry")}</button>
              </p>}
          </section>
        ) : (
          <div className="mx-auto max-w-4xl">
            {filterBar(isChinese?"按提交说明、哈希或日期查找":"Filter by message, hash or date",visibleCommits.length,commits.length)}
            {rollbackMessage ? (
              <div
                data-testid="rollback-message"
                role="status" className="mb-2 flex items-center gap-2 rounded border border-line bg-panel p-3 text-[14px] text-text"
              >
                <Check size={9} /> {rollbackMessage}
              </div>
            ) : null}

            <p className="mb-3 text-[14px] leading-relaxed text-muted">
              {isChinese ? "每次修改都会追加一条提交及其操作。回滚按逆序重放操作；请先确认预览。" : "Every mutation records an append-only commit with its operations. Rollback replays them in reverse, which makes the restore exact rather than approximate."}
            </p>

            {rollbackBusy && <p data-testid="rollback-pending" role="status" className="mb-3 rounded border border-line bg-panel p-3 text-[14px] text-muted">{isChinese ? "正在处理回滚请求…" : "Processing rollback request…"}</p>}
            {rollbackPreview && <section data-testid="rollback-preview" className="mb-3 space-y-2 rounded border border-line bg-panel p-3 text-[14px]">
              <h3 ref={rollbackHeading} tabIndex={-1} className="font-semibold">{isChinese ? "回滚预览" : "Rollback preview"}</h3>
              <p className="text-muted">{isChinese ? `将回滚 ${rollbackPreview.commits.length} 个提交（自选定提交起，不含已回滚项）。` : `${rollbackPreview.commits.length} commit(s) will be reverted, from the selected commit onward, excluding already-reverted commits.`}</p>
              <ul className="max-h-44 overflow-auto text-[14px]">{rollbackPreview.commits.map((commit) => <li key={commit.id}>#{commit.id} · {commit.message}</li>)}</ul>
              {rollbackPreview.changes.length > 0 && <details>
                <summary>{isChinese ? "所选提交的操作" : "Operations in the selected commit"}</summary>
                <ul>{rollbackPreview.changes.map((change, index) => <li key={`${change.target}-${index}`}>{change.summary}</li>)}</ul>
              </details>}
              <div className="flex gap-3">
                <button disabled={rollbackBusy || rollbackPreview.commits.length === 0}
                  onClick={() => void doRollback(rollbackPreview.commitId, rollbackPreview.receipt)}
                  className="min-h-[44px] rounded border border-rose-600 px-3 py-2 disabled:opacity-50">{isChinese ? "确认回滚" : "Confirm rollback"}</button>
                <button className="min-h-[44px] rounded border border-line px-3 py-2" onClick={cancelRollback}>{isChinese ? "取消" : ix("Cancel")}</button>
              </div>
            </section>}
            <ul data-testid="commit-list" className="space-y-1">
              {commits.length === 0 && <li className="text-[12px] text-muted">{isChinese ? "尚无提交。" : "No commits yet."}</li>}
              {term && commits.length>0 && visibleCommits.length===0 && <li className="text-muted">{isChinese?"没有匹配的提交。":"No matching commits."}</li>}
              {visibleCommits.map((commit) => (
                <li
                  key={commit.id}
                  data-testid={`commit-${commit.id}`}
                  className="flex flex-wrap items-center gap-2 rounded border border-line bg-panel px-3 py-2"
                >
                  <GitCommitVertical size={12} className="shrink-0 text-faint" />
                  <span className="min-w-0 break-all font-mono text-[12px] text-text">{commit.hash}</span>
                  <span className="min-w-0 flex-1 basis-48 break-words text-[14px] text-text">
                    {commit.message}
                  </span>
                  <span className="shrink-0 text-[12px] text-muted">
                    {commit.op_count} {isChinese ? "项操作" : "ops"}
                  </span>
                  <span className="shrink-0 text-[12px] text-muted">
                    {commit.created_at.slice(0, 19).replace("T", " ")}
                  </span>
                  <button
                    data-testid={`rollback-${commit.id}`}
                    disabled={rollbackBusy}
                    onClick={(event) => { rollbackTrigger.current = event.currentTarget; void doRollback(commit.id); }}
                    className="flex min-h-[44px] shrink-0 items-center gap-2 rounded border border-line px-3 py-2 text-[14px] text-text hover:bg-ink disabled:opacity-50"
                  >
                    <RotateCcw size={14} /> {isChinese ? "预览回滚" : "Preview rollback"}
                  </button>
                </li>
              ))}
            </ul>
          </div>
        ) : null}

        {tab === "benchmark" && <BenchmarkPanel locale={locale} />}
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
                  className="ml-auto min-h-10 rounded border border-line px-3 py-2 text-xs text-text hover:bg-line/40 disabled:opacity-50"
                >
                  {conflictsBusy ? (isChinese ? "扫描中…" : "scanning…") : (isChinese ? "预览扫描" : "Preview scan")}
                </button>
              </div>
              <label className="block text-xs text-muted">
                {isChinese ? "本次扫描的实体别名 · 每行一个标识及别名，用逗号分隔。编辑后重新扫描。" :
                  "Aliases for this scan · One ID and its aliases per line, comma separated. Rescan after editing."}
                <textarea data-testid="conflict-aliases" rows={2} maxLength={32768} disabled={aliasesLocked} value={aliasRows}
                  onChange={event => { setAliasRows(event.target.value); clearConflictScan(); setScanError(""); }} placeholder="edge-1, gateway, 网关"
                  className="my-2 block w-full rounded border border-line bg-transparent p-2 text-text" />
              </label>
              <div className="mb-2 flex items-center gap-3 text-xs">
                <button disabled={aliasesLocked} data-testid="aliases-save" className="min-h-10 rounded border border-line px-3 text-sm disabled:opacity-40"
                  onClick={() => {
                    if (window.confirm(isChinese ? "替换此项目的别名表？留空将清空。" : "Replace this project's aliases? Empty input clears the directory.")) void loadConflicts("save");
                  }}>{isChinese ? "保存到项目" : "Save to project"}</button>
                <button className="min-h-10 rounded border border-line px-3 text-sm disabled:opacity-40" disabled={conflictsBusy} onClick={() => { if (!aliasesDirty || window.confirm(isChinese ? "放弃未保存的别名修改？" : "Discard unsaved alias changes?")) void loadConflicts("reload"); }}>
                  {isChinese ? "重新加载" : "Reload saved"} · v{directoryRevision ?? "–"}
                </button>
              </div>
              <p data-testid="conflict-scan-status" role="status" className="mb-2 text-xs text-muted">
                {aliasesDirty ? (isChinese ? "别名修改未保存。" : "Alias changes are not saved.") : (isChinese ? "已保存的别名表。" : "Saved alias directory.")}{" "}
                {conflictScanKind === "preview" ? (isChinese ? "预览结果，不写入项目。" : "Preview result only; nothing saved.") :
                  conflictScanKind === "saved" ? (isChinese ? "已扫描保存的版本。" : "Saved revision scanned.") :
                    (isChinese ? "尚无当前扫描结果。" : "No current scan result.")}
              </p>
              {scanError && <p role="alert" className="text-xs text-red-400">{isChinese && scanError === "Save outcome unknown. Reload saved aliases before trying again." ? "保存结果未知，请重新加载已保存的别名后再试。" : scanError}</p>}
              <p className="text-[11px] leading-relaxed text-muted">
                {isChinese ? "仅当同时有效的两条事实对相同对象和属性给出不兼容的值时，才报告冲突。时间重叠不等同于冲突，修正也不等同于冲突。以下建议仅供人工核查，不会自动执行。" :
                  <>Two facts conflict when they assert <em>incompatible values</em> for the same subject and attribute while both are live. Temporal overlap alone is not a conflict, and a supersession is a replacement, not a conflict. Every suggestion below is a proposal; none is applied.</>}
              </p>
            </section>

            {conflicts === null ? (
              <p className="px-3 text-[11px] text-muted">
                {conflictsBusy ? (isChinese ? "正在扫描事实…" : "Scanning every live fact…") : (isChinese ? "尚未扫描。" : "Not scanned yet.")}
              </p>
            ) : conflicts.conflicts.length === 0 ? (
              <p data-testid="conflicts-empty" className="px-3 text-[11px] text-muted">
                {isChinese ? `已检查 ${conflicts.examined} 条事实，未发现冲突。` :
                  `No conflicts across ${conflicts.examined} examined fact${conflicts.examined === 1 ? "" : "s"}.`}{" "}
                {conflicts.unparsed.length > 0
                  ? (isChinese ? `其中 ${conflicts.unparsed.length} 条未能解析出断言，不能据此认定它们无冲突。` : `${conflicts.unparsed.length} yielded no parsable assertion, so this is not a clean bill of health for those.`)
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
                            if(!memory||previewOnly)return <button className="ix-evidence-link" onClick={()=>{requestedId.current=side.nodeId;setTab("timeline");}}>{isChinese?"在时间线定位":"Locate on timeline"}</button>;
                            return (memory.valid_to === null ? <button className="mt-1 rounded border border-line px-2 py-1 text-xs disabled:opacity-50" disabled={correcting} onClick={() => beginCorrection(memory)}>
                              {isChinese ? "查看原文并修正" : "Review evidence and correct"}
                            </button> : <p data-testid={`bounded-conflict-correction-${memory.id}`} className="mt-1 text-xs text-muted">
                              {isChinese ? "已设定有效截止时间；无法直接修正。" : "Validity has an end date; direct correction is unavailable."}
                            </p>);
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
                  {isChinese ? "两个时间点对比" : "Two points in time"}
                </h2>
              </div>
              <p className="mb-2 text-[11px] leading-relaxed text-muted">
                {isChinese ? "只读：比较两个日期的有效状态，并非重建当时已记录或已知的事实。修正会表现为一项移除与一项新增，只有已记录的 REPLACED_BY 关系才能将它们配对，不依赖文字相似度。" :
                  <>Read-only comparison of effective validity at two dates, not a reconstruction of what was recorded or known at the time. A supersession shows up as one removal and one addition; pairing them requires the recorded <code className="text-muted">REPLACED_BY</code> edge, not textual similarity.</>}
              </p>

              <div className="flex flex-wrap items-center gap-2">
                <label htmlFor="diff-before" className="text-xs font-medium text-muted">{isChinese ? "起点（本地时间）" : "Before (local time)"}</label>
                <input
                  data-testid="diff-before" id="diff-before"
                  type="datetime-local"
                  disabled={diffBusy}
                  value={diffBefore}
                  onChange={(event) => { setDiffBefore(event.target.value); clearComparison(); setError(null); }}
                  className="min-h-10 rounded border border-line bg-ink px-3 py-2 font-mono text-xs text-text outline-none focus:border-blue-600"
                />
                <label htmlFor="diff-after" className="text-xs font-medium text-muted">{isChinese ? "终点（本地时间）" : "After (local time)"}</label>
                <input
                  data-testid="diff-after" id="diff-after"
                  type="datetime-local"
                  disabled={diffBusy}
                  value={diffAfter}
                  onChange={(event) => { setDiffAfter(event.target.value); clearComparison(); setError(null); }}
                  className="min-h-10 rounded border border-line bg-ink px-3 py-2 font-mono text-xs text-text outline-none focus:border-blue-600"
                />
                <button
                  data-testid="diff-run"
                  onClick={() => void runDiff()}
                  disabled={diffBusy}
                  className="flex min-h-[44px] items-center gap-1.5 rounded border border-line bg-panel px-3 py-2 text-[14px] font-medium text-text hover:border-accent disabled:opacity-40"
                >
                  <Play size={10} />
                  {diffBusy ? (isChinese ? "对比中…" : "comparing") : (isChinese ? "对比" : "Compare")}
                </button>
              </div>

              {diffResult ? (
                <div className="mt-3 space-y-3" data-testid="diff-result">
                  <p className="text-[12px] text-muted" data-testid="diff-effective-bounds">{isChinese ? "有效时间对比：" : "Effective comparison: "}{shortTime(diffResult.before)} → {shortTime(diffResult.after)}</p>
                  <div className="flex flex-wrap gap-2 text-[12px]">
                    <span className="rounded border border-emerald-500/45 bg-emerald-500/10 px-2 py-1 text-text">
                      +{diffResult.counts.added} {isChinese ? "新增" : "added"}
                    </span>
                    <span className="rounded border border-rose-500/45 bg-rose-500/10 px-2 py-1 text-text">
                      −{diffResult.counts.removed} {isChinese ? "移除" : "removed"}
                    </span>
                    <span className="rounded border border-amber-500/45 bg-amber-500/10 px-2 py-1 text-text">
                      ~{diffResult.counts.changed} {isChinese ? "替换" : "changed"}
                    </span>
                    <span className="rounded border border-line bg-panel px-2 py-1 text-muted">
                      {diffResult.counts.unchanged} {isChinese ? "不变" : "unchanged"}
                    </span>
                  </div>

                  {diffResult.changed.length > 0 ? (
                    <div>
                      <div className="mb-2 text-[12px] font-semibold text-muted">
                        {isChinese ? "替换的事实" : "Replaced"}
                      </div>
                      <div className="space-y-1.5">
                        {diffResult.changed.map((pair) => (
                          <div
                            key={pair.to.id}
                            className="space-y-2 rounded border border-line bg-panel p-3 text-[14px]"
                          >
                            <div data-testid="diff-previous-fact" className="break-words rounded border-l-2 border-rose-500 bg-rose-500/10 px-2 py-1.5 text-text">
                              <span className="mr-2 text-[12px] font-semibold">{isChinese ? "旧版本 −" : "Previous −"}</span>{pair.from.content}
                            </div>
                            <div data-testid="diff-current-fact" className="break-words rounded border-l-2 border-emerald-500 bg-emerald-500/10 px-2 py-1.5 text-text"><span className="mr-2 text-[12px] font-semibold">{isChinese ? "新版本 +" : "Current +"}</span>{pair.to.content}</div>
                            <div className="text-[12px] text-muted">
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
                      <div className="mb-2 text-[12px] font-semibold text-muted">
                        {isChinese ? "新生效事实" : "Newly true"}
                      </div>
                      <ul className="space-y-1 text-[14px] text-text">
                        {diffResult.added.map((node) => (
                          <li className="break-words rounded border-l-2 border-emerald-500 bg-emerald-500/10 px-2 py-1.5" key={node.id}>+ {node.content}</li>
                        ))}
                      </ul>
                    </div>
                  ) : null}

                  {diffResult.removed.length > 0 ? (
                    <div>
                      <div className="mb-2 text-[12px] font-semibold text-muted">
                        {isChinese ? "不再有效的事实" : "No longer true"}
                      </div>
                      <ul className="space-y-1 text-[14px] text-text">
                        {diffResult.removed.map((node) => (
                          <li className="break-words rounded border-l-2 border-rose-500 bg-rose-500/10 px-2 py-1.5" key={node.id}>− {node.content}</li>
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
                  {isChinese ? "安全规则校验" : "Guardrail verifier"}
                </h2>
              </div>
              <p className="mb-2 text-[11px] leading-relaxed text-muted">
                {isChinese ? "只读：依据适用规则检查拟执行的命令，不会执行任何命令。使用确定性正则表达式而非模型；只有实际执行了规则检查才有参考价值，PASS 并不代表批准或保证安全。" :
                  <>Read-only check of a proposed command against applicable rules. No command is executed here. Deterministic pattern checks, not a model; <code className="text-muted">enforced</code> indicates whether a rule was checked. A pass is not approval or a safety guarantee.</>}
              </p>

              <div className="flex gap-2">
                <input
                  data-testid="verify-input"
                  disabled={verifyBusy}
                  value={verifyAction_} maxLength={8192} aria-label={isChinese ? "拟执行命令" : "Proposed action"}
                  onChange={(event) => { setVerifyAction_(event.target.value); clearVerification(); setError(null); }}
                  onKeyDown={(event) => {
                    if (event.key === "Enter") void runVerify();
                  }}
                  placeholder="git push --force origin main"
                  spellCheck={false}
                  className="min-h-10 flex-1 rounded border border-line bg-ink px-3 py-2 font-mono text-xs text-text outline-none placeholder:text-faint focus:border-blue-600"
                />
                <button
                  data-testid="verify-run"
                  onClick={() => void runVerify()}
                  disabled={verifyBusy || verifyAction_.trim().length === 0}
                  className="flex items-center gap-1.5 rounded border border-blue-800 bg-blue-950/40 px-3 py-1.5 text-[11px] text-blue-300 hover:bg-blue-950/70 disabled:opacity-40"
                >
                  <Play size={10} />
                  {verifyBusy ? (isChinese ? "校验中…" : "checking…") : (isChinese ? "校验" : "Verify")}
                </button>
              </div>

              <div className="mt-2">
                <p className="py-2 text-sm text-muted">{isChinese ? "校验范围" : "Verification scope"}</p>
                <div className="mt-2 grid gap-2 sm:grid-cols-3">
                  {([
                    ["project", isChinese ? "项目" : "Project"],
                    ["environment", isChinese ? "环境" : "Environment"],
                    ["principal", isChinese ? "操作者" : "Principal"],
                  ] as const).map(([key, label]) => <label key={key} className="grid gap-1 text-xs text-muted">
                    {label}
                    <input className="min-h-10 rounded border border-line bg-ink px-3 py-2 text-sm text-text"
                      value={verifyScope[key]} maxLength={80} disabled={verifyBusy}
                      onChange={(event) => { setVerifyScope({ ...verifyScope, [key]: event.target.value }); clearVerification(); setError(null); }} />
                  </label>)}
                </div>
              </div>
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
                    onClick={() => { setVerifyAction_(sample); clearVerification(); setError(null); }}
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
                    : (verifyResult.verdict !== "PASS" || !verifyResult.enforced)
                      ? "border-amber-900 bg-amber-950/20"
                      : "border-emerald-900 bg-emerald-950/20"
                }`}
              >
                {!!verifyResult.skippedScopedRules && <p className="mb-2 text-xs text-muted">{isChinese
                  ? `有 ${verifyResult.skippedScopedRules} 条范围策略未校验（范围缺失或不匹配），原因见下方说明。`
                  : `${verifyResult.skippedScopedRules} scoped policies were not evaluated (missing scope or non-match). See reasons below.`}</p>}
                <div className="flex items-center gap-2">
                  {verifyResult.verdict === "PASS" && verifyResult.enforced ? (
                    <ShieldCheck size={18} className="shrink-0 text-text" aria-hidden="true" />
                  ) : verifyResult.verdict === "BLOCKED" ? (
                    <ShieldX size={18} className="shrink-0 text-text" aria-hidden="true" />
                  ) : (
                    <ShieldAlert size={18} className="shrink-0 text-text" aria-hidden="true" />
                  )}
                  <span
                    data-testid="verify-verdict"
                    className="font-mono text-[16px] font-semibold text-text"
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

                {!verifyResult.enforced && <p role="status" className="mt-2 text-[14px] font-medium text-text">{isChinese ? "没有执行可自动检查的规则。这不代表获准执行。" : "No mechanically enforceable rule was checked. This is not approval."}</p>}
                <p className="mt-1.5 text-[14px] text-text">{verifyResult.interpretation}</p>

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
                          <p className="mt-1 break-all font-mono text-[12px] text-text">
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
                  {isChinese ? "规则库" : "Rule library"}
                </h3>
                <span className="font-mono text-[10px] text-faint">
                  {verifyLibraryState === "ready" ? `${verifyRules.filter((rule) => rule.enforceable).length}/${verifyRules.length} enforceable` : verifyLibraryState === "loading" ? (isChinese ? "加载中…" : ix("Loading…")) : (isChinese ? "不可用" : "Unavailable")}
                </span>
              </div>
              {verifyLibraryState === "error" && <p role="alert" className="text-[14px] text-text">{isChinese ? "规则库不可用。" : "Rule library unavailable."} <button type="button" onClick={() => void loadVerifyRules()}>{isChinese ? "重试" : ix("Retry")}</button></p>}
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
    </div>
  );
}
