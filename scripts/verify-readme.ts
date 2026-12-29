/**
 * Cross-check the README's benchmark claims against BENCHMARK_RESULTS.json.
 *
 * The prose table and the JSON are supposed to be the same data. When they disagree, the
 * README is wrong -- and a wrong README is worse than no README because it is what people
 * quote. This script exists so the check is mechanical rather than a careful re-read.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { verifyBenchmarkReadme } from "../src/benchmark/readme-verification.js";

const root = process.cwd();
const report = JSON.parse(readFileSync("BENCHMARK_RESULTS.json", "utf8"));
const readme = readFileSync("README.md", "utf8");

const problems: string[] = [];

function must(condition: boolean, message: string) {
  if (!condition) problems.push(message);
}

// --- benchmark evidence -------------------------------------------------------
problems.push(...verifyBenchmarkReadme(readme, report));

const systems = report.systems as import("../src/benchmark/run-benchmark.js").SystemSummary[];
const ours = systems.find((s) => s.name === "TC-SynPPR");
const fair = systems.filter((s) => s.tier === "fair");
const unfiltered = systems.filter((s) => s.tier === "unfiltered");
must(ours?.tier === "ours", "TC-SynPPR must be in Tier A");
must(report.embedding_model === null || report.embedded_vectors > 0, "neural model recorded without vectors");
for (const system of [...fair, ...(ours ? [ours] : [])]) {
  must(system.stale_leakage_pct === 0, `${system.name}: unexpected labelled stale leakage`);
  must(system.guardrail_hijack_rate_pct === 0, `${system.name}: unexpected rank-one guardrail hijack`);
  must(system.any_invalidated_hit_pct === undefined || system.any_invalidated_hit_pct === 0,
    `${system.name}: unexpected invalidated row in Tier A`);
}
must(unfiltered.length >= 2, "expected at least two unfiltered systems");
for (const system of unfiltered) {
  must(system.stale_leakage_pct > 0, `${system.name}: stale leakage does not discriminate`);
}
const ties = (report.verdict as { outcome: string; beats_all_baselines: boolean }[]).filter(
  (entry) => entry.outcome === "tie"
);
for (const tie of ties) must(!tie.beats_all_baselines, "a tie is marked beats_all_baselines: true");

// --- installer claims ---------------------------------------------------------
//
// The README's compatibility matrix names six agents, their config paths, and a `bin` entry.
// Each of those is a promise a reader can act on, and a stale promise costs more than no
// promise: a developer who follows a wrong path concludes the tool is broken.
{
  const packageJson = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as {
    name: string;
    version: string;
    bin?: Record<string, string>;
    files?: string[];
    scripts?: Record<string, string>;
  };

  must(
    packageJson.bin?.cortexdb === "dist/cli.js",
    "package.json does not expose a `cortexdb` bin at dist/cli.js"
  );
  must(
    packageJson.scripts?.["build:cli"] !== undefined,
    "package.json has no build:cli script, so the bin entry cannot be produced"
  );

  // The native agents the README table advertises.
  const advertised: [string, string][] = [
    ["Claude Code", "~/.claude.json"],
    ["OpenAI Codex CLI", "~/.codex/config.toml"],
    ["Cursor", "~/.cursor/mcp.json"],
    ["Windsurf", "~/.codeium/windsurf/mcp_config.json"],
    ["Cline", "cline_mcp_settings.json"],
    ["Roo Code", "roo-cline/settings/mcp_settings.json"],
    ["Claude Desktop", "claude_desktop_config.json"],
  ];

  for (const [label, pathFragment] of advertised) {
    must(
      readme.includes(label),
      `the README compatibility matrix does not mention ${label}`
    );
    must(
      readme.includes(pathFragment),
      `the README does not state the config path for ${label} (${pathFragment})`
    );
  }

  // The one-command claim has to be the command that actually exists.
  must(
    readme.includes("cortexdb install"),
    "the README does not show `cortexdb install` as the one-command setup"
  );
  must(
    readme.includes("cortexdb init-rules"),
    "the README does not show `cortexdb init-rules`"
  );

  // The distribution channel is a version-pinned GitHub release, not the mutable
  // development branch or unrelated unscoped package. Its filename must match
  // the version the release workflow verifies in the tarball.
  const releaseTarball = "https://github.com/cndoin/CortexDB/releases/download/v" +
    packageJson.version + "/cndoin-cortexdb-" + packageJson.version + ".tgz";
  must(/^2\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(packageJson.version), "invalid V2 release version");
  for (const document of [readme, readFileSync(join(root, "README.zh-CN.md"), "utf8")]) {
    must(!/\bnpx cortexdb\b|npm install -g(?: --ignore-scripts)? cortexdb\b/.test(document),
      "unscoped package belongs to another project");
    const installer = releaseTarball.slice(0, releaseTarball.lastIndexOf("/") + 1) + "CortexDB-Studio-" + packageJson.version + ".zip";
    must(document.includes(installer), "Studio download must use the current release");
    for (const asset of ["docs/device-migration.md", "docs/images/studio/studio-transfer.png",
      "docs/images/studio/studio-chats.png", document === readme ? "docs/images/studio/studio-en.png" : "docs/images/studio/studio-map.png"]) {
      must(document.includes(asset) && existsSync(join(root, asset)), "missing Studio guide or screenshot: " + asset);
    }
    must(document.includes("npm install -g --ignore-scripts " + releaseTarball),
      "installation must use the exact versioned GitHub release tarball");
  }
  must(packageJson.name === "@cndoin/cortexdb", "unexpected npm package identity");
  // Zero-clone support is a claim about the repository, not about the local checkout: it only
  // holds if `prepare` compiles the bundle that `files[]` also ships the inputs for. Checking
  // both halves catches the failure where `prepare` exists but its inputs are excluded from
  // the tarball -- which is exactly what happened, and it failed only for someone running
  // `npx github:cndoin/CortexDB`, never for the person who wrote it.
  must(
    packageJson.scripts?.prepare !== undefined,
    "package.json has no `prepare` script, so `npx github:cndoin/CortexDB` cannot build dist/ on install"
  );
  must(
    packageJson.scripts?.prepare?.includes("build:cli") === true,
    "`prepare` does not run build:cli, so the CLI bundle would be missing after install"
  );
  must(
    !(packageJson.scripts?.prepare?.includes("build") === true && packageJson.scripts.prepare === "npm run build"),
    "`prepare` runs the full build, which includes Next.js; zero-clone install must stay fast"
  );

  for (const input of ["src", "tsconfig.cli.json", "scripts/postbuild-cli.mjs", "app"]) {
    must(
      packageJson.files === undefined || packageJson.files.includes(input),
      `files[] omits ${input}, so \`prepare\` cannot run from the published tarball`
    );
  }

  // Both the CLI and SDK must resolve to the same reviewed distribution.
  must(readme.includes("npm install --ignore-scripts " + releaseTarball),
    "SDK install must use the same versioned release tarball");

  // `cortexdb ui` is advertised in the commands table and the prose.
  must(readme.includes("cortexdb ui"), "the README does not document `cortexdb ui`");
  must(
    readme.includes("--port"),
    "the README does not document the `--port` option for `cortexdb ui`"
  );

  // CI is claimed by a badge; a badge pointing at a missing workflow is a broken image.
  must(
    readme.includes("actions/workflows/ci.yml/badge.svg"),
    "the README does not carry the CI status badge"
  );
  must(
    existsSync(join(root, ".github", "workflows", "ci.yml")),
    ".github/workflows/ci.yml does not exist, so the README's CI badge is broken"
  );

  // The screenshots embedded for visitors must actually be files.
  for (const image of [
    "screenshots/inspector-graph.png",
    "screenshots/inspector-benchmark.png",
    "screenshots/verifier.png",
  ]) {
    must(readme.includes(image), `the README does not embed ${image}`);
    must(existsSync(join(root, image)), `${image} is referenced but missing`);
  }

  // Publishing depends on these; a wrong list ships a package that cannot start.
  for (const required of ["dist", "models"]) {
    must(
      packageJson.files === undefined || packageJson.files.includes(required),
      `package.json files[] omits ${required}, so a published package would not contain it`
    );
  }
}

// --- report -------------------------------------------------------------------
if (problems.length === 0) {
  console.log(`README matches BENCHMARK_RESULTS.json across ${systems.length} systems.`);
  console.log(`  facts=${report.corpus.facts} chains=${report.corpus.chains} queries=${report.corpus.queries} ${report.corpus.edge_insert_attempts === undefined ? "historical_edge_insert_attempts" : "persisted_edges"}=${report.corpus.edges}`);
  console.log(`  tiers: fair=${fair.length} ours=1 unfiltered=${unfiltered.length}`);
  console.log(`  ties: ${ties.length}`);
  console.log(`  unfiltered leakage: ${unfiltered.map((s) => `${s.name}=${s.stale_leakage_pct}%`).join(", ")}`);
  process.exit(0);
}

console.log(`${problems.length} problem(s):`);
for (const problem of problems) console.log(`  - ${problem}`);
process.exit(1);
