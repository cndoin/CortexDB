/**
 * Unified competitive benchmark harness (Phase 8 / module 20).
 *
 * Compares CortexDB (Blended & Routed) against built-in fair baselines
 * (BM25-Filtered, Static-Graph-PPR-Filtered, Long-Context token baseline) and
 * any external memory system (Mem0, Graphiti, HippoRAG, Cognee, Qdrant, etc.)
 * via a language-agnostic JSONL stdin/stdout adapter protocol:
 *
 *   --adapter mem0="python scripts/adapters/mem0_adapter.py"
 *
 * Adapter JSONL protocol:
 *   -> {"op":"ingest","facts":[...],"edges":[...]}
 *   <- {"ok":true,"ingestMs":123}
 *   -> {"op":"query","id":"q1","query":"...","topK":10,"now":1700000000000}
 *   <- {"ids":["mem_000001","mem_000002",...],"tokens":420}
 *
 * Usage:
 *   npx tsx scripts/compare-systems.ts [--noise 5000] [--limit 510] [--out report.json] [--adapter name=cmd]
 */

import { execSync, spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { cpus, totalmem } from "node:os";
import { createInterface } from "node:readline";
import { generateCorpus, ndcgAtK, recallAtK, SEED, staleLeakage, type BenchmarkQuery } from "../src/benchmark/corpus.js";
import { buildRetrievers } from "../src/benchmark/retrievers.js";
import { DEFAULT_CONFIG } from "../src/engine/types.js";
import { MemoryService } from "../src/storage/service.js";

interface SystemSummary {
  name: string;
  tier: "ours" | "fair-baseline" | "long-context" | "external";
  ingestMs: number;
  recallAt5: number;
  recallAt10: number;
  ndcgAt10: number;
  mrr: number;
  staleLeakPct: number;
  meanLatencyMs: number;
  p50LatencyMs: number;
  p95LatencyMs: number;
  meanContextTokens: number;
  rssMiB: number;
}

interface ResolvedQuery {
  id: string;
  text: string;
  relevantIds: string[];
  staleIds: string[];
}

function estimateTokens(text: string): number {
  return Math.max(1, Math.ceil(text.length / 4));
}

function percentile(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * p))];
}

function mrrOf(rankedIds: string[], expected: Set<string>): number {
  for (let i = 0; i < rankedIds.length; i++) {
    if (expected.has(rankedIds[i])) return 1 / (i + 1);
  }
  return 0;
}

function gitSha(): string {
  try {
    return execSync("git rev-parse --short HEAD", { encoding: "utf8" }).trim();
  } catch {
    return "unknown";
  }
}

async function runExternalAdapter(
  name: string,
  command: string,
  facts: Array<{ id: string; content: string; topic: string; session_id: string; is_guardrail: boolean; valid_from: string; invalidated_at: string | null }>,
  edges: Array<{ from: string; to: string; kind: string }>,
  queries: ResolvedQuery[],
  now: number,
): Promise<SystemSummary> {
  const child = spawn(command, { shell: true, stdio: ["pipe", "pipe", "inherit"] });
  const lines = createInterface({ input: child.stdout });
  const iterator = lines[Symbol.asyncIterator]();

  const rpc = async (payload: unknown): Promise<Record<string, unknown>> => {
    child.stdin.write(JSON.stringify(payload) + "\n");
    const next = await iterator.next();
    if (next.done) throw new Error(`External adapter "${name}" closed stdout unexpectedly.`);
    return JSON.parse(next.value) as Record<string, unknown>;
  };

  try {
    const t0 = performance.now();
    const ingestRes = await rpc({ op: "ingest", facts, edges });
    const ingestMs = typeof ingestRes.ingestMs === "number" ? ingestRes.ingestMs : performance.now() - t0;

    let r5 = 0, r10 = 0, ndcg = 0, mrr = 0, leak = 0, tokens = 0;
    const latencies: number[] = [];

    for (const q of queries) {
      const qStart = performance.now();
      const res = await rpc({ op: "query", id: q.id, query: q.text, topK: 10, now });
      latencies.push(performance.now() - qStart);
      const ids = Array.isArray(res.ids) ? (res.ids as string[]).slice(0, 10) : [];
      const expectedSet = new Set(q.relevantIds);
      r5 += recallAtK(ids, q.relevantIds, 5);
      r10 += recallAtK(ids, q.relevantIds, 10);
      ndcg += ndcgAtK(ids, q.relevantIds, 10);
      mrr += mrrOf(ids, expectedSet);
      leak += staleLeakage(ids, q.staleIds, 10);
      tokens += typeof res.tokens === "number" ? res.tokens : 0;
    }

    const n = Math.max(1, queries.length);
    return {
      name,
      tier: "external",
      ingestMs,
      recallAt5: (r5 / n) * 100,
      recallAt10: (r10 / n) * 100,
      ndcgAt10: (ndcg / n) * 100,
      mrr: mrr / n,
      staleLeakPct: (leak / n) * 100,
      meanLatencyMs: latencies.reduce((a, b) => a + b, 0) / n,
      p50LatencyMs: percentile(latencies, 0.5),
      p95LatencyMs: percentile(latencies, 0.95),
      meanContextTokens: tokens / n,
      rssMiB: process.memoryUsage().rss / (1024 * 1024),
    };
  } finally {
    child.stdin.end();
    child.kill();
  }
}

function parseArgs(argv: string[]) {
  let noise = 5000;
  let limit = 0;
  let outPath = "";
  const adapters: Array<{ name: string; command: string }> = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--noise" && argv[i + 1]) noise = Number(argv[++i]);
    else if (argv[i] === "--limit" && argv[i + 1]) limit = Number(argv[++i]);
    else if (argv[i] === "--out" && argv[i + 1]) outPath = argv[++i];
    else if (argv[i] === "--adapter" && argv[i + 1]) {
      const spec = argv[++i];
      const eq = spec.indexOf("=");
      if (eq <= 0) throw new Error(`Invalid --adapter "${spec}". Expected name=command.`);
      adapters.push({ name: spec.slice(0, eq), command: spec.slice(eq + 1) });
    }
  }
  return { noise, limit, outPath, adapters };
}

async function main(): Promise<void> {
  const { noise, limit, outPath, adapters } = parseArgs(process.argv.slice(2));
  const corpus = generateCorpus({ noiseRecords: noise });
  const endOfTimeline = Math.max(...corpus.facts.map((f) => f.at));
  const now = (endOfTimeline + 3600) * 1000;

  const service = new MemoryService({ dbPath: ":memory:", config: { ...DEFAULT_CONFIG, now, trace: false } });
  const ingestStart = performance.now();

  const indexById = new Map<number, string>();
  const loadRows = corpus.facts.map((f, i) => {
    const id = `mem_${String(i).padStart(6, "0")}`;
    indexById.set(i, id);
    return {
      id,
      content: f.content,
      source: (f.is_guardrail ? "USER_STATED" : "AI_INFERRED") as "USER_STATED" | "AI_INFERRED",
      topic: f.topic,
      session_id: f.session,
      is_guardrail: f.is_guardrail,
      valid_from: new Date(f.at * 1000).toISOString(),
    };
  });
  service.bulkLoad(loadRows);

  const chainMembers = new Map<string, { index: number; stage: number; id: string }[]>();
  corpus.facts.forEach((fact, index) => {
    if (!fact.chain_id) return;
    const list = chainMembers.get(fact.chain_id) ?? [];
    list.push({ index, stage: fact.chain_stage, id: indexById.get(index)! });
    chainMembers.set(fact.chain_id, list);
  });

  const invalidations: { id: string; at: string }[] = [];
  const linksToCreate: { from: string; to: string; kind: "REPLACED_BY" }[] = [];
  for (const [, members] of chainMembers) {
    members.sort((a, b) => a.stage - b.stage);
    for (let i = 0; i + 1 < members.length; i++) {
      invalidations.push({
        id: members[i].id,
        at: new Date((corpus.facts[members[i].index].at + 1800) * 1000).toISOString(),
      });
      linksToCreate.push({ from: members[i].id, to: members[i + 1].id, kind: "REPLACED_BY" });
    }
  }
  if (invalidations.length) service.bulkInvalidate(invalidations);

  const allLinks = [
    ...linksToCreate,
    ...corpus.links
      .map((link) => {
        const from = indexById.get(link.from);
        const to = indexById.get(link.to);
        return from && to ? { from, to, kind: link.kind } : null;
      })
      .filter((l): l is { from: string; to: string; kind: "REPLACED_BY" } => l !== null),
  ];
  if (allLinks.length) service.bulkLink(allLinks);
  service.refresh(now);
  const ingestMs = performance.now() - ingestStart;

  const rawQueries: BenchmarkQuery[] = limit > 0 ? corpus.queries.slice(0, limit) : corpus.queries;
  const queries: ResolvedQuery[] = rawQueries.map((q, i) => ({
    id: `q_${i}`,
    text: q.text,
    relevantIds: q.relevant.map((idx) => indexById.get(idx)!),
    staleIds: q.stale.map((idx) => indexById.get(idx)!),
  }));

  const summaries: SystemSummary[] = [];
  const { retrievers } = buildRetrievers(service.store, { ...DEFAULT_CONFIG, now, trace: false });

  for (const retriever of retrievers) {
    if (retriever.tier !== "fair" && retriever.tier !== "ours") continue;
    let r5 = 0, r10 = 0, ndcg = 0, mrr = 0, leak = 0, tokens = 0;
    const latencies: number[] = [];

    for (const q of queries) {
      const t0 = performance.now();
      const hits = retriever.search(q.text, 10);
      latencies.push(performance.now() - t0);
      const ids = hits.map((h) => h.id);
      const expectedSet = new Set(q.relevantIds);
      r5 += recallAtK(ids, q.relevantIds, 5);
      r10 += recallAtK(ids, q.relevantIds, 10);
      ndcg += ndcgAtK(ids, q.relevantIds, 10);
      mrr += mrrOf(ids, expectedSet);
      leak += staleLeakage(ids, q.staleIds, 10);
      tokens += hits.reduce((sum, h) => sum + estimateTokens(String(service.store.getNode(h.id)?.content ?? "")), 0);
    }

    const n = Math.max(1, queries.length);
    summaries.push({
      name: retriever.name,
      tier: retriever.tier === "ours" ? "ours" : "fair-baseline",
      ingestMs,
      recallAt5: (r5 / n) * 100,
      recallAt10: (r10 / n) * 100,
      ndcgAt10: (ndcg / n) * 100,
      mrr: mrr / n,
      staleLeakPct: (leak / n) * 100,
      meanLatencyMs: latencies.reduce((a, b) => a + b, 0) / n,
      p50LatencyMs: percentile(latencies, 0.5),
      p95LatencyMs: percentile(latencies, 0.95),
      meanContextTokens: tokens / n,
      rssMiB: process.memoryUsage().rss / (1024 * 1024),
    });
  }

  // CortexDB Routed mode
  {
    let r5 = 0, r10 = 0, ndcg = 0, mrr = 0, leak = 0, tokens = 0;
    const latencies: number[] = [];
    for (const q of queries) {
      const t0 = performance.now();
      const res = service.routeQuery(q.text, { topK: 10, now });
      latencies.push(performance.now() - t0);
      const ids = res.trace.ranked.map((r) => r.node.id);
      const expectedSet = new Set(q.relevantIds);
      r5 += recallAtK(ids, q.relevantIds, 5);
      r10 += recallAtK(ids, q.relevantIds, 10);
      ndcg += ndcgAtK(ids, q.relevantIds, 10);
      mrr += mrrOf(ids, expectedSet);
      leak += staleLeakage(ids, q.staleIds, 10);
      tokens += res.trace.ranked.reduce((sum, r) => sum + estimateTokens(r.node.content), 0);
    }
    const n = Math.max(1, queries.length);
    summaries.push({
      name: "CortexDB-Routed",
      tier: "ours",
      ingestMs,
      recallAt5: (r5 / n) * 100,
      recallAt10: (r10 / n) * 100,
      ndcgAt10: (ndcg / n) * 100,
      mrr: mrr / n,
      staleLeakPct: (leak / n) * 100,
      meanLatencyMs: latencies.reduce((a, b) => a + b, 0) / n,
      p50LatencyMs: percentile(latencies, 0.5),
      p95LatencyMs: percentile(latencies, 0.95),
      meanContextTokens: tokens / n,
      rssMiB: process.memoryUsage().rss / (1024 * 1024),
    });
  }

  // Long-context full-corpus reference (all live facts stuffed into prompt)
  const liveNodes = service.store.allNodes().filter((n) => !n.invalidated_at);
  const fullContextTokens = liveNodes.reduce((sum, n) => sum + estimateTokens(String(n.content ?? "")), 0);
  summaries.push({
    name: "Long-Context-Full-Live",
    tier: "long-context",
    ingestMs: 0,
    recallAt5: 100,
    recallAt10: 100,
    ndcgAt10: 100,
    mrr: 1,
    staleLeakPct: 0,
    meanLatencyMs: 0,
    p50LatencyMs: 0,
    p95LatencyMs: 0,
    meanContextTokens: fullContextTokens,
    rssMiB: process.memoryUsage().rss / (1024 * 1024),
  });

  if (adapters.length > 0) {
    const invMap = new Map(invalidations.map((x) => [x.id, x.at]));
    const adapterFacts = loadRows.map((row) => ({
      ...row,
      invalidated_at: invMap.get(row.id) ?? null,
    }));
    for (const adapter of adapters) {
      summaries.push(
        await runExternalAdapter(adapter.name, adapter.command, adapterFacts, allLinks, queries, now),
      );
    }
  }

  const report = {
    meta: {
      gitSha: gitSha(),
      node: process.version,
      platform: process.platform,
      arch: process.arch,
      cpu: cpus()[0]?.model ?? "unknown",
      ramGiB: Number((totalmem() / 1024 ** 3).toFixed(1)),
      seed: `0x${SEED.toString(16)}`,
      facts: corpus.facts.length,
      liveFacts: liveNodes.length,
      queries: queries.length,
      noise,
      generatedAt: new Date().toISOString(),
    },
    systems: summaries,
  };

  console.log("| System | Tier | R@5 | R@10 | NDCG@10 | MRR | Stale | p50 ms | p95 ms | Avg Tokens |");
  console.log("|---|---|---:|---:|---:|---:|---:|---:|---:|---:|");
  for (const s of summaries) {
    console.log(
      `| ${s.name} | ${s.tier} | ${s.recallAt5.toFixed(1)}% | ${s.recallAt10.toFixed(1)}% | ${s.ndcgAt10.toFixed(1)}% | ${s.mrr.toFixed(3)} | ${s.staleLeakPct.toFixed(1)}% | ${s.p50LatencyMs.toFixed(2)} | ${s.p95LatencyMs.toFixed(2)} | ${Math.round(s.meanContextTokens)} |`,
    );
  }

  if (outPath) {
    writeFileSync(outPath, JSON.stringify(report, null, 2) + "\n", "utf8");
    console.log(`\nWrote competitive report to ${outPath}`);
  }

  service.close();
}

await main();
