// Verify the pushed tree on GitHub matches what was built and measured locally.
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";

const cred = spawnSync("git", ["credential", "fill"], {
  input: "protocol=https\nhost=github.com\n\n",
  encoding: "utf8",
});
const token = /^password=(.+)$/m.exec(`${cred.stdout ?? ""}`)?.[1] ?? "";
if (!token) {
  console.error("no stored credential");
  process.exit(1);
}

interface TreeEntry {
  path: string;
  type: string;
}

async function api<T>(path: string): Promise<{ status: number; data: T }> {
  const response = await fetch(`https://api.github.com${path}`, {
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "cortexdb-verify",
    },
  });
  return { status: response.status, data: (await response.json()) as T };
}

interface SystemRow {
  name: string;
  tier: string;
  stale_leakage_pct: number;
}

interface RemoteReport {
  corpus: { queries: number };
  systems: SystemRow[];
}

async function main(): Promise<void> {
  const localHead = spawnSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).stdout.trim();

  const remoteHead = await api<{ sha?: string }>("/repos/cndoin/CortexDB/commits/main");
  console.log(`local HEAD:  ${localHead.slice(0, 7)}`);
  console.log(`remote main: ${String(remoteHead.data.sha ?? "?").slice(0, 7)}`);
  console.log(`in sync:     ${remoteHead.data.sha === localHead}`);

  const tree = await api<{ tree: TreeEntry[]; truncated: boolean }>(
    "/repos/cndoin/CortexDB/git/trees/main?recursive=1"
  );
  const paths = tree.data.tree.filter((n) => n.type === "blob").map((n) => n.path);
  console.log(`remote blobs: ${paths.length}`);

  const required = [
    "tests/corpus.test.ts",
    "src/benchmark/corpus.ts",
    "src/benchmark/retrievers.ts",
    "src/benchmark/run-benchmark.ts",
    "src/benchmark/cli.ts",
    "BENCHMARK_RESULTS.json",
    "BENCHMARK_RESULTS.md",
    "README.md",
  ];

  let missing = 0;
  for (const path of required) {
    if (!paths.includes(path)) {
      console.log(`MISSING: ${path}`);
      missing++;
    }
  }

  const leaked = paths.filter(
    (p) => p.startsWith("node_modules/") || p.endsWith(".db") || p.endsWith(".log")
  );
  console.log(`leaked artifacts: ${leaked.length}`);

  // The results the world sees must be the ones this run produced.
  const remoteJson = await fetch(
    "https://raw.githubusercontent.com/cndoin/CortexDB/main/BENCHMARK_RESULTS.json"
  ).then((r) => r.text());
  const localJson = readFileSync("BENCHMARK_RESULTS.json", "utf8");
  console.log(`BENCHMARK_RESULTS.json matches remote: ${localJson === remoteJson}`);

  const remoteReadme = await fetch(
    "https://raw.githubusercontent.com/cndoin/CortexDB/main/README.md"
  ).then((r) => r.text());
  const localReadme = readFileSync("README.md", "utf8");
  console.log(`README matches remote: ${localReadme === remoteReadme}`);

  const parsed = JSON.parse(remoteJson) as RemoteReport;
  console.log(`remote query count: ${parsed.corpus.queries} (expected 460)`);
  console.log(`remote systems:     ${parsed.systems.length} (expected 6)`);

  const tiers: Record<string, number> = {};
  for (const system of parsed.systems) {
    tiers[system.tier] = (tiers[system.tier] ?? 0) + 1;
  }
  console.log(`remote tiers:       ${JSON.stringify(tiers)}`);

  const unfilteredLeak = parsed.systems
    .filter((s) => s.tier === "unfiltered")
    .map((s) => `${s.name}=${s.stale_leakage_pct}%`);
  console.log(`unfiltered leakage: ${unfilteredLeak.join(", ")}`);

  const ok =
    remoteHead.data.sha === localHead &&
    missing === 0 &&
    leaked.length === 0 &&
    parsed.corpus.queries === 460 &&
    parsed.systems.length === 6 &&
    localJson === remoteJson &&
    localReadme === remoteReadme;

  console.log(`\n${ok ? "OK" : "FAILED"}`);
  process.exit(ok ? 0 : 1);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
