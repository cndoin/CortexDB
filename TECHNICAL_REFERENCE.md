# CortexDB 2.2.0 technical reference

> Installation, client registration and interface instructions cover 2.2.0. The engineering notes retain experiments and negative findings from development tree `0fd4af06e334888250aab4a05400bca035a369cf`. Benchmark, latency and scale figures belong to the cited runs. See [validation status](DEVELOPMENT_STATUS.md) for the scope of later checks.

[![CI](https://github.com/cndoin/CortexDB/actions/workflows/ci.yml/badge.svg)](https://github.com/cndoin/CortexDB/actions/workflows/ci.yml)
[![Release](https://img.shields.io/badge/release-v2.2.0-19744c)](https://github.com/cndoin/CortexDB/releases/tag/v2.2.0)
[![Node 22+](https://img.shields.io/badge/node-22%2B-3c873a)](https://nodejs.org)
[![MCP](https://img.shields.io/badge/MCP-8%20core%20tools-6e56cf)](https://modelcontextprotocol.io)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue)](LICENSE)

[Setup](README.md) · [中文技术参考](TECHNICAL_REFERENCE.zh-CN.md) · [Moving devices](docs/device-migration.md) · [Client compatibility](docs/agent-compatibility-checklist.md)

**A deterministic AI memory engine, powered by TC-SynPPR (Temporal-Causal Synaptic Personalized PageRank).**

Facts get corrected, terminology changes and decisions depend on earlier events. CortexDB records when a fact held, when it was recorded and how it relates to later evidence. The Inspector shows these connections for the selected database.

<p align="center">
  <img src="docs/images/inspector/graph-en.png" alt="CortexDB 2.2.0 Inspector showing the memory graph" width="880">
</p>

## Install CortexDB 2.2.0

The [Windows x64 offline build](https://github.com/cndoin/CortexDB/releases/download/v2.2.0/CortexDB-Studio-2.2.0-windows-x64.zip) includes Node.js and the production interface. See [installation and rollback](docs/windows-studio.md) and [multi-profile setup](docs/agent-group-management.zh-CN.md).

For the universal ZIP or CLI, use Node.js 22 or later with npm. Either installation path needs a supported platform with prebuilt dependencies and network access or a populated package cache. CortexDB itself does not require a model account.

- **Studio ZIP.** Extract [CortexDB Studio 2.2.0](https://github.com/cndoin/CortexDB/releases/download/v2.2.0/CortexDB-Studio-2.2.0.zip) to a permanent writable folder. Launch **Try Demo** for a separate sample library or **Open Studio** for local management. On any platform run `npm run demo` or `npm run studio` in `runtime`. After first launch, replace `cortexdb` in the commands below with `npm run --silent cli --` from that directory. Project commands run relative to that directory.
- **CLI.** The GitHub release tarball contains the compiled CLI. The following command skips dependency lifecycle scripts, including optional accelerator downloads. The unscoped npm package named `cortexdb` belongs to another project.

```bash
npm install -g --ignore-scripts https://github.com/cndoin/CortexDB/releases/download/v2.2.0/cndoin-cortexdb-2.2.0.tgz
cortexdb --version
cortexdb install --target codex --isolated --dry-run
```

Review the profile and database paths. If the preview matches your intent, register **only that client**, restart it and check the registration.

```bash
cortexdb install --target codex --isolated
cortexdb doctor --target codex --isolated --json
```

For the SDK, run `npm install --ignore-scripts https://github.com/cndoin/CortexDB/releases/download/v2.2.0/cndoin-cortexdb-2.2.0.tgz` inside your Node project. Import `@cndoin/cortexdb` or `@cndoin/cortexdb/stdio`. Use the release `SHA256SUMS` to verify downloaded files.

### Private registrations

The installer backs up a changed existing profile as `<name>.<timestamp>.bak`. Start your client once if the profile is missing. Preview `--create` for that client if needed. The installer skips unchanged registrations. To add project instructions, review `cortexdb init-rules --dry-run` in the intended project before running `cortexdb init-rules`.

Each row below previews one registration or prints a fragment. Remove `--dry-run` only after checking the selected profile. The `--isolated` flag selects `~/.cortexdb/agents/<target>/memory.db` even if `CORTEXDB_PATH` or `CORTEXDB_NAMESPACE` is set. Without that flag, inherited overrides can direct several clients to the same database. For separate accounts of one client type, choose distinct profiles and explicit `--db` paths. Keep the installation directory in place because registrations use absolute paths.

| Agent | Profile or export destination | Format | Registration or export |
|---|---|---|---|
| **Claude Code** | `~/.claude.json` or `$CLAUDE_CONFIG_DIR/.claude.json` | JSON | `cortexdb install --target claude-code --isolated --dry-run` |
| **OpenAI Codex CLI** | `~/.codex/config.toml` or `$CODEX_HOME/config.toml` | TOML | `cortexdb install --target codex --isolated --dry-run` |
| **WorkBuddy** | `~/.workbuddy/mcp.json` | JSON | `cortexdb install --target workbuddy --isolated --dry-run` |
| **Kimi Code** | `~/.kimi/mcp.json` or `$KIMI_SHARE_DIR/mcp.json` | JSON | `cortexdb install --target kimi-code --isolated --dry-run` |
| **Cursor** | `~/.cursor/mcp.json` | JSON | `cortexdb install --target cursor --isolated --dry-run` |
| **Devin** | `%APPDATA%/devin/mcp_config.json` on Windows, `$XDG_CONFIG_HOME/devin/mcp_config.json` or `~/.config/devin/mcp_config.json` elsewhere | JSON | `cortexdb install --target devin --isolated --dry-run` |
| **Windsurf** | `~/.codeium/windsurf/mcp_config.json` | JSON | `cortexdb install --target windsurf --isolated --dry-run` |
| **Cline** | `~/.cline/data/settings/cline_mcp_settings.json` or existing legacy VS Code settings | JSON | `cortexdb install --target cline --isolated --dry-run` |
| **Roo Code** | VS Code `globalStorage/rooveterinaryinc.roo-cline/settings/mcp_settings.json` | JSON | `cortexdb install --target roo-code --isolated --dry-run` |
| **GitHub Copilot** | `~/.copilot/mcp-config.json` or `$COPILOT_HOME/mcp-config.json` | JSON | `cortexdb install --target copilot --isolated --dry-run` |
| **Continue** | `.continue/mcpServers/cortexdb.json` in the current workspace | JSON | `cortexdb install --target continue --create --isolated --dry-run` |
| **Claude Desktop** | `claude_desktop_config.json` (OS-specific, below) | JSON | `cortexdb install --target claude-desktop --isolated --dry-run` |
| **Gemini CLI** | `~/.gemini/settings.json` or `$GEMINI_CLI_HOME/.gemini/settings.json` | JSON | `cortexdb install --target gemini --isolated --dry-run` |
| **Qwen Code** | `~/.qwen/settings.json` or `$QWEN_HOME/settings.json` | JSON | `cortexdb install --target qwen-code --isolated --dry-run` |
| **Kiro IDE / CLI** | `~/.kiro/settings/mcp.json` (CLI V3 profile can override with `KIRO_HOME`) | JSON | `cortexdb install --target kiro --isolated --dry-run` |
| **OpenCode V2** | `$XDG_CONFIG_HOME/opencode/opencode.json` or `~/.config/opencode/opencode.json` | JSON, `mcp.servers` | `cortexdb install --target opencode --isolated --dry-run` |
| **Hermes** | `~/.hermes/config.yaml` | YAML (exported JSON shape is valid YAML) | `cortexdb mcp-config --target hermes --isolated --core-tools` then merge the fragment |
| **DeepSeek Harness** | Standalone Cordis overlay, no profile overwrite | JSON (YAML-compatible) | `cortexdb mcp-config --target deepseek-harness --isolated --core-tools` then use `dsh web --patch` |
| **Other MCP clients** | client-specific | client-specific | `cortexdb mcp-config --target <profile> --isolated` |

If two clients resolve to the same profile, choose distinct paths before installing. For example, `KIMI_SHARE_DIR` pointing to `~/.workbuddy` would route both clients to one `mcp.json`. An ambiguous OpenCode JSON/JSONC pair or a JSON file containing comments requires manual review. Use `--project-only` for a supported workspace target or `--config /path/to/file` for one explicit profile. A generic `.mcp.json` may have multiple readers and requires an explicit database or group.

Once the database exists, `cortexdb doctor --target codex --isolated --probe` tests read-only local MCP discovery for a matching registration. A successful probe verifies neither native client approval nor a signed-in model call. With `--json`, check the reported status (`ready`, `first_use` or `not_ready`) in addition to the exit code. [Setup and verification](docs/local-operations.md#install-in-a-single-project-or-print-a-configuration) · [Installed-package evidence](docs/installed-agent-smoke.md)

### Studio and Inspector

Both `cortexdb studio` and `cortexdb ui` print a loopback URL ending in `/studio`. Choose **Inspector** in Studio or open `/` on the same host and port. For example, `cortexdb ui --target codex --isolated` selects the Codex private store. To inspect a shared group, stop the first process and use `cortexdb ui --share-group modeling`. Use `--db <path>` to select a custom database. First launch builds the web interface locally. Later launches reuse the build.

To manage profiles, use **Open Studio** or run `cortexdb studio --manage-agents`. The URL ends in `/studio#network`. Select **Connect locally** and enter the session code from that terminal. For the advanced matrix, open `/#agent-memory` on the same server and enter the code there. Keep the code private. Stopping the server invalidates it.

### Overlapping memory groups

Each group adds a server named `cortexdb-group-<name>` and a separate database under `~/.cortexdb/shared/<name>/memory.db`. In this example, Claude Code can read `modeling` and edit `research`. Codex belongs only to `modeling`. DeepSeek Harness receives a read-only export for `research`.

![Inspector shared-group permissions matrix, shown in Simplified Chinese](docs/images/inspector/matrix-zh.png)

The screenshot shows a separate draft with MiniMax Code and DSH in `design`, and DSH and Codex in `build`. The pending changes still need review. The commands below preview the `modeling` and `research` example.

```bash
cortexdb memory-group join modeling --target codex --access read-write --dry-run
cortexdb memory-group join modeling --target claude-code --access read-only --dry-run
cortexdb memory-group join research --target claude-code --access read-write --dry-run
cortexdb memory-group export research --target deepseek-harness --access read-only
```

Review each preview, then repeat the intended joins without `--dry-run`. Merge the DSH fragment as a separate Cordis overlay. Restart affected clients and open each group using a writer before its first read-only connection. Confirm automatic registrations with `cortexdb memory-group status --json`. After first use, run `cortexdb memory-group probe modeling --target codex` for local discovery. Manual exports require verification in their native clients.

An agent can belong to multiple groups. Access does not propagate between them, though a member can relay information. Joining does not copy private stores or historical conversations. Leaving removes only the matching registration. To preview removal, run `cortexdb memory-group leave modeling --target claude-code --dry-run`. The older `cortexdb install --target codex --share-group modeling` form redirects the default registration. It does not add a second one.

See [Agent group management (中文)](docs/agent-group-management.zh-CN.md) and [adapter evidence](docs/agent-compatibility-checklist.md). Review [device migration](docs/device-migration.md) before upgrading or moving data. A Studio archive transfers selected libraries. Client registrations still have to point to the destination installation.

### First-run commands

| Command | What it does |
|---|---|
| `cortexdb install --target codex --isolated --dry-run` | Previews one profile without changing it. Omitting the target selects all supported user profiles. |
| `cortexdb init-rules --dry-run` | Previews project instructions for `AGENTS.md`, `CLAUDE.md` and `.cursorrules`. |
| `cortexdb studio` or `cortexdb ui` | Starts Studio and Inspector for the selected database. Without overrides the default is `~/.cortexdb/memory.db`. |
| `cortexdb mcp` | Runs MCP on stdio by default. Clients normally launch this connection. |
| `cortexdb doctor --target codex --isolated` | Checks the server, database, Node version and selected registration. |
| `cortexdb mcp-config --target workbuddy --isolated` | Prints a private configuration fragment without editing the profile. |

<details>
<summary><b>Manual setup</b> — if you would rather edit the file yourself</summary>

Use an absolute path to `dist/mcp/server.js` and a separate database path per client. The first writer creates the database. Generate a fragment for the selected client with `cortexdb mcp-config --target <profile> --isolated` to avoid path and format errors.

**JSON clients using a top-level stdio command** include Claude Code, WorkBuddy, Kimi Code and Cursor. This example uses the WorkBuddy library. Cline's native profile uses a nested `transport` object. Generate its fragment with `--target cline`.

```json
{
  "mcpServers": {
    "cortexdb": {
      "command": "node",
      "args": ["/absolute/path/to/CortexDB/dist/mcp/server.js"],
      "env": { "CORTEXDB_PATH": "/absolute/path/to/.cortexdb/agents/workbuddy/memory.db" }
    }
  }
}
```

Merge that `cortexdb` key into any existing `mcpServers` object. Do not replace the object:
the other servers in it are how the rest of your setup works.

**Hermes Agent** (`~/.hermes/config.yaml`, manual export only):

Run `cortexdb mcp-config --target hermes --isolated --core-tools` and merge the generated `mcp_servers.cortexdb` mapping into the existing YAML configuration. Do not replace the entire file. The native client must accept the workspace and tool permissions according to its own policy.

**OpenAI Codex CLI** (`~/.codex/config.toml`):

```toml
[mcp_servers.cortexdb]
command = "node"
args = ["/absolute/path/to/CortexDB/dist/mcp/server.js"]

[mcp_servers.cortexdb.env]
CORTEXDB_PATH = "/absolute/path/to/.cortexdb/agents/codex/memory.db"
```

On Windows the paths need doubled backslashes inside the TOML strings
(`"C:\\Users\\you\\CortexDB\\dist\\mcp\\server.js"`). The installer does that escaping for you.

**Claude Desktop config locations:**

| OS | Path |
|---|---|
| macOS | `~/Library/Application Support/Claude/claude_desktop_config.json` |
| Windows | `%APPDATA%\Claude\claude_desktop_config.json` |
| Linux | `~/.config/Claude/claude_desktop_config.json` |

Restart the client after editing. A config change is not picked up by a running process,
which is the single most common reason an install appears not to have worked.

</details>

<details>
<summary><b>What <code>init-rules</code> appends</b></summary>

The block is fenced by `<!-- cortexdb:protocol:start -->` and `<!-- cortexdb:protocol:end -->`,
so a second run replaces it rather than appending a copy. It is deliberately four call sites
long — a longer protocol gets skimmed and then ignored.

It covers: read memory before answering questions about prior decisions; write a fact when one
is established (and supersede rather than duplicate); record causation with typed edges; check
guardrails before destructive actions; and reinforce only what verifiably succeeded.

</details>


## The three claims

### 1. A correction is an interval, not an overwrite

Every fact carries `valid_from` and `invalidated_at`. Superseding a fact does **not** delete it: the old row keeps an end bound, and a `REPLACED_BY` edge points at the current truth.

This is not sentimentality about history. It is what makes stale-fact leakage a *measurable quantity* instead of an invisible one. A store that silently overwrites cannot tell you whether it answered with a fact that stopped being true three weeks ago — it has no record that the fact ever existed.

$$
\text{live}(n, t) = \begin{cases} 1 & \text{if } \text{invalidated\_at}(n) = \varnothing \ \lor\ t < \text{invalidated\_at}(n) \\ 0 & \text{otherwise} \end{cases}
$$

### 2. Recency matters, but not equally for every fact

$$
w_i = \mathbb{1}\!\left[\text{invalidated}_i = \varnothing\right] \cdot \alpha_i \cdot \left(0.15 + 0.85 \cdot e^{-\Delta t_i / \left(\tau_0 (1 + \gamma \ln(1 + c_i))\right)}\right)
$$

| symbol | meaning | default |
|---|---|---|
| $\alpha_i$ | source authority: `USER_STATED` → 1.0, `AI_INFERRED` → 0.6 | — |
| $\Delta t_i$ | seconds since last activation | — |
| $\tau_0$ | base timescale | 3600 s |
| $\gamma$ | validation stretch | 0.35 |
| $c_i$ | times this fact has been reconfirmed | — |

Two details are load-bearing:

- **The $0.15$ floor.** Decay approaches 15% of authority, never zero. A fact that is merely *old* must stay reachable; old is not the same as wrong.
- **$\ln(1 + c_i)$.** Reconfirmation extends the timescale logarithmically — diminishing returns, not immortality.

### 3. A rename must be walkable

This is the piece that earns its keep, and the one I got wrong first.

If "the events bucket" is renamed to "the audit stream", a user who has not seen the rename asks with the **old** words. A lexical or vector retriever then does one of two bad things: returns the dead fact, or returns nothing at all. Filtering dead rows is not a fix — it converts a wrong answer into a missing one.

TC-SynPPR splits "where does the query enter the graph" from "what may I show the user":

- An invalidated node **can be seeded**, so stale vocabulary still lands on it.
- ALL of its outgoing transition mass is then routed along `REPLACED_BY` to the live successor.
- It is **never returned** — the output ranking applies $w_i = 0$ to it.

$$
M_{ij} = \begin{cases} \dfrac{\phi(\text{kind}(i \to j))}{\sum_{k} \phi(\text{kind}(i \to k))} & \text{live } i \\[6pt] \mathbb{1}\!\left[j = \text{redirect}(i)\right] & \text{invalidated } i \text{ with a live successor} \end{cases}
$$

Causal edge weights $\phi$: `CAUSED_BY` 1.0, `SUPPORTS` 1.0, `CONSTRAINED_BY` 1.5, `REPLACED_BY` 2.0.

The walk itself is damped power iteration:

$$
r^{(t+1)} = (1 - d)\,p + d\,M\,r^{(t)}, \qquad d = 0.85
$$

---

## Architecture

```mermaid
flowchart TB
    subgraph clients["Clients"]
        MCP["MCP client<br/>(Claude Code, Codex, DSH)"]
        UI["Web Inspector<br/>(Next.js)"]
        CLI["Benchmark CLI"]
    end

    subgraph surface["Surfaces"]
        SRV["MCP stdio server<br/>8 core tools"]
        API["REST routes<br/>health + 8 tools"]
    end

    subgraph svc["MemoryService"]
        direction TB
        UP["upsert / recordCausal<br/>reinforce / rollback"]
        QR["query / compileContext<br/>explain / timeline"]
    end

    subgraph engine["TC-SynPPR engine"]
        direction TB
        IDX["Corpus index<br/>inverted postings + IDF"]
        SEED["Seed vector<br/>similarity × compressed decay"]
        TRANS["Transition matrix<br/>φ weights + REPLACED_BY redirect"]
        PPR["Power iteration<br/>d=0.85, ≤20 iters"]
        COMP["Context compiler<br/>hard token ceiling"]
    end

    subgraph store["SQLite (WAL)"]
        direction TB
        NODES[("memory_nodes<br/>bi-temporal")]
        EDGES[("memory_edges<br/>typed, weighted")]
        FTS[("memory_fts<br/>FTS5 porter")]
        COMMITS[("memory_commits<br/>+ commit_ops")]
        VEC[("memory_embeddings<br/>Float32 blobs, content-keyed")]
    end

    MCP --> SRV
    UI --> API
    CLI --> QR
    SRV --> UP
    SRV --> QR
    API --> UP
    API --> QR

    UP --> NODES
    UP --> EDGES
    UP --> COMMITS
    QR --> IDX --> SEED --> TRANS --> PPR
    QR --> COMP

    NODES -.-> IDX
    EDGES -.-> TRANS
    EMB -.->|cached by content hash| VEC
    COMMITS -.->|rollback replays ops| NODES

    style engine fill:#12161f,stroke:#2f6fd0,color:#d7e0ee
    style store fill:#12161f,stroke:#1f2633,color:#d7e0ee
    style svc fill:#0f141c,stroke:#1f2633,color:#d7e0ee
```

---

## Benchmark

Six systems share a fixed-seed synthetic corpus, query set and grader, separated into two fairness tiers. The tables below are transcribed from the **same historical** [BENCHMARK_RESULTS.json](BENCHMARK_RESULTS.json) run at `2026-12-09T22:05:13.869Z` (not a new run on this revision); see the [rendered report](BENCHMARK_RESULTS.md) and its per-query evidence. That historical JSON did not capture machine/commit/model-file hashes. New runs record provenance.

**Corpus:** 6,820 facts, 300 overwrite/evolution chains (mixed lengths), 1,950 planned edge insert attempts (historical report did not record persisted edge count), 5,000 distractors and 510 queries under seed `0x5eed1234`. Query counts are fixed, and the generator validates grading references and lexical separation.

**Embedding mode of this run:** `Xenova/all-MiniLM-L6-v2@q8` (real neural vectors, not TF-IDF). Use `npm run benchmark -- --local-neural --output-dir data/benchmarks` to require an available local model without remote download or fallback. For an offline sparse-only test, use `npm run benchmark -- --no-neural --output-dir data/benchmarks`. Do not compare their results as if they were one run.

### Tier A — shared invalidation knowledge

All systems have invalidation filtering, but this is a system-level comparison, not a single-variable ablation. The current Static-Graph-PPR uses sparse TF-IDF seeds even in neural runs; TC-SynPPR can blend lexical and neural evidence, while Dense-Neural-Filtered uses dense cosine alone. The historical report lacks commit-level representation provenance, so it cannot establish that the seed representations were identical. These results do not isolate the temporal or redirect mechanism and do not establish superiority on external tasks.

| System | R@5 | R@10 | NDCG@10 | MRR | Labelled stale leak | Labelled stale share | Hijack | p50 ms | p99 ms |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| BM25-Filtered | 43.53% | 46.08% | 40.96% | 0.394 | 0.00% | 0.00% | 0.00% | 10.78 | 13.81 |
| Dense-Neural-Filtered | 39.41% | 42.75% | 36.96% | 0.351 | 0.00% | 0.00% | 0.00% | 6.21 | 8.72 |
| Static-Graph-PPR-Filtered | 83.73% | 86.27% | 65.17% | 0.583 | 0.00% | 0.00% | 0.00% | 16.88 | 20.83 |
| TC-SynPPR | 95.10% | 95.69% | 70.09% | 0.616 | 0.00% | 0.00% | 0.00% | 3.76 | 5.56 |

### Tier B — unfiltered measurement (not a fair contest)

These systems have no invalidation filtering. Their rows are a measurement of the effect of missing temporal state, not a competitive win.

| System | R@5 | R@10 | NDCG@10 | MRR | Labelled stale leak | Labelled stale share | Hijack | p50 ms | p99 ms |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| BM25-Unfiltered | 40.39% | 43.73% | 28.74% | 0.240 | 32.40% | 8.06% | 0.00% | 3.29 | 4.42 |
| Standard-Dense-RAG-Unfiltered | 35.69% | 40.00% | 25.89% | 0.213 | 28.92% | 7.98% | 0.00% | 6.50 | 9.19 |

Labelled stale leak is the mean fraction of each query's known stale answer set returned; queries with no stale labels count as zero. Labelled stale share is the mean fraction of the returned window matching those labels. Neither is the share of queries with *any* invalidated row in the corpus. New reports separately record that latter metric; it was not captured by the historical report.

### By query kind (Recall@10)

The deep-migration category stresses multi-stage redirects with competing branches. Composite names in the current generator may share lexical tokens with the live terminus; it is **not** a zero-lexical-overlap test. The separate old-vocabulary two-stage migration category validates its lexical separation.

| System | Update (100) | Multi-hop (200) | Old vocab (50) | New vocab (50) | Deep migration (50) | Guardrail (60) |
|---|---:|---:|---:|---:|---:|---:|
| BM25-Filtered | 100.00% | 0.00% | 0.00% | 100.00% | 80.00% | 75.00% |
| Dense-Neural-Filtered | 100.00% | 0.00% | 4.00% | 98.00% | 34.00% | 83.33% |
| Static-Graph-PPR-Filtered | 100.00% | 75.00% | 100.00% | 100.00% | 98.00% | 68.33% |
| TC-SynPPR | 100.00% | 99.50% | 98.00% | 100.00% | 100.00% | 66.67% |
| BM25-Unfiltered | 100.00% | 0.00% | 0.00% | 100.00% | 58.00% | 73.33% |
| Standard-Dense-RAG-Unfiltered | 99.00% | 0.00% | 0.00% | 94.00% | 18.00% | 81.67% |

### Where CortexDB loses and what the benchmark does not establish

- On guardrails, TC-SynPPR reaches 66.67%, behind Dense-Neural-Filtered (83.33%) and BM25-Filtered (75.00%).
- On two-stage migration using old vocabulary, TC-SynPPR reaches 98%, behind Static-Graph-PPR-Filtered (100%). On five-stage chains it reaches 100% versus 98% for Static-Graph-PPR-Filtered.
- NDCG@10 is 70.09% versus 65.17% for Static-Graph-PPR-Filtered, a 4.92-point difference. Finding an answer within ten hits does not imply it ranks first.
- The recorded latency values are specific to the historical run, not a future latency guarantee. No external-task, production-scale or hardware-independent performance claim follows from this synthetic experiment.

## Quick start from source

```bash
git clone --branch v2.2.0 https://github.com/cndoin/CortexDB.git
cd CortexDB
npm ci --ignore-scripts
npm run build          # dist/cli.js + dist/mcp/server.js + the inspector
node dist/cli.js install --target codex --isolated --dry-run
```

The install uses SQLite binaries bundled with the pinned dependency. Skipping
dependency lifecycle scripts avoids npm's implicit C++ build, then the explicit
build prepares the CLI, Studio and Inspector. Run `node dist/cli.js studio` for the web interface
or `node dist/cli.js serve` for REST. After checking the preview, run
`node dist/cli.js install --target codex --isolated` to configure Codex.

For an installed npm package, `cortexdb init-rules` adds the memory instructions
to the current project. From the source checkout, use `node dist/cli.js init-rules`.

**Try the core memory behavior first:** [run the disposable temporal recovery demo](examples/README.md). It verifies correction, restart, idempotent retry, and both current and historical results through the compiled CLI and Python SDK, without touching your memory database.

For the engine itself:

```bash
npm run benchmark      # writes BENCHMARK_RESULTS.json + .md
npm test               # unit and MCP tests
npm run typecheck      # tsc --noEmit, zero errors
npm run dev            # inspector on http://127.0.0.1:3100
```

### Development and operations

See the [technical whitepaper](WHITEPAPER.md), the [architecture decision records](docs/decisions/README.md), the
[Chinese README](README.zh-CN.md), [roadmap](ROADMAP.md), [validation status](DEVELOPMENT_STATUS.md), and
[changelog](CHANGELOG.md).

The [documentation index](docs/index.md) links the installation steps, operating guides and evaluation reports. The Documentation workflow builds the searchable site and uploads a preview artifact.

For continuous document capture, periodic consolidation and metadata-only project audit, see
[local operations](docs/local-operations.md) and [project isolation](docs/project-isolation.md).

The decision records are where the reasoning behind the shape of this system lives: why there are two clocks, why the
guardrail block is injected rather than ranked, why erasure is a separate operation from invalidation. Each one names what
was rejected and what test holds it true — `tests/decisions.test.ts` fails the build if a record cites evidence that no
longer exists.

```bash
node dist/cli.js db-check --db ./memory.db
# Optional read-only aggregate check of legacy erased-request digests
node dist/cli.js db-privacy-check --db ./memory.db
node dist/cli.js db-checkpoint --db ./memory.db
node dist/cli.js db-backup ./memory-snapshot.db --db ./memory.db
node dist/cli.js db-restore ./memory-snapshot.db --db ./restored.db
```

Backup and restore use SQLite snapshots and require a new destination on a filesystem
that supports hard links. Before upgrading a database, back it up and stop earlier
CortexDB processes that may still be writing to it. Start recovery from the restored
file by passing its path as `--db` or `CORTEXDB_PATH`.

Set `CORTEXDB_NAMESPACE` to a lowercase project name to select a separate local
database. `--db` and `CORTEXDB_PATH` take precedence. Use `CORTEXDB_READ_ONLY=1` for an MCP
client that reads an existing database. This mode hides mutation tools and opens SQLite
read-only. Its retrieval path uses sparse search, which can run without writing to the
embedding cache. Separate files and read-only handles operate within the host account's
file permissions. Every MCP write is marked `AI_INFERRED`; user-confirmed constraints
can be written in the local Inspector.

Studio and Inspector open the selected database, creating a new one on first use if needed. For an isolated sample, launch **Try Demo** in the ZIP or run `npm run demo` inside its `runtime` folder. Sample data stays under `runtime/sample`. The Playwright suite uses its own test setup.

The SQLite migration adds explicit rollback markers and rebuilds the FTS index from
stored text. New batch commits record each change, and rollback rejects older commits
whose logs do not contain enough information to restore nodes and links exactly.
A prior node image must retain the previous text (plain or sealed); a missing
prior text is not reconstructed from the current row. An intentionally redacted
after-image is still valid. Modern incomplete undo images fail integrity and
backup admission; an older readable ledger may instead refuse exact rollback.
Keep a verified database backup if you need to restore a point before one of those commits.

| Setting | Behavior |
|---|---|
| `CORTEXDB_NEURAL=1` | Loads a local MiniLM encoder for MCP and REST. Enables the vector path and neural Blended retrieval when requested. |
| `CORTEXDB_FILE_KEY_FILE` | Opt into whole-file encryption with an existing 32-byte key file and the optional SQLite3 Multiple Ciphers addon. [Whole-file encryption](docs/local-operations.md#encrypt-the-active-sqlite-database) |
| `CORTEXDB_MEMORY_MODE=low` | Use packed graph rows and smaller retrieval caches for lexical and graph queries. |
| `CORTEXDB_GRAPH_CACHE=1` | Persist the graph’s compressed adjacency in SQLite and reuse it when topology matches. |
| `CORTEXDB_SEARCH_WORKERS=1` | Run compatible MCP and REST searches in a separate read-only worker. Supports up to eight workers in a compiled CLI. |
| `CORTEXDB_HOT_VECTORS=1024` | Keep up to 1024 decoded vectors per neural snapshot in LRU order. Cold bytes stay in RAM, compressed for INT8 entries. Zero disables decoded caching. Unset loads all vectors as before. Full scans and ANN construction still decode candidates. |
| `CORTEXDB_VECTOR_STORAGE=int8` | Store new vector-cache entries as quantized bytes. The default writes Float32, and either setting reads mixed caches. |
| `CORTEXDB_EMBEDDING_MODEL` | Selects the bundled or optional multilingual MiniLM when neural retrieval is enabled. [Local model setup](docs/local-operations.md#select-a-local-embedding-model) |
| `CORTEXDB_MODEL_DIR` | Overrides the bundled MiniLM directory. Use an absolute path for a custom directory when the client starts outside the repo. |
| `CORTEXDB_TOKENIZER_PATH` | Loads the target generation model’s `tokenizer.json` and `tokenizer_config.json` directly from a local directory for exact context compilation in MCP, REST and Inspector, without ONNX inference. Each uses its estimator when this setting is absent. |
| `CORTEXDB_HYBRID=1` | Enables experimental dense and lexical candidate fusion when neural retrieval is enabled. |

The 510-query synthetic corpus was rerun with the same quantized MiniLM encoder. The
historical benchmark files in this repository preserve the original published run.

| Run | Recall@10 | NDCG@10 | Rule Recall@10 | Stale-fact leakage |
|---|---:|---:|---:|---:|
| Original code, `ba6d7fd` | 96.67% | 71.98% | 75.00% | 0% |
| Reproduced blended seeds, `643192c` | 95.69% | 70.09% | 66.67% | 0% |
| Reproduced experimental hybrid, `643192c` | 93.14% | 63.98% | 88.33% | 0% |

In the paired run, Hybrid improved rule recall by 21.7 percentage points and lowered
overall recall by 2.55 points, so it remains opt-in. Both modes used the same 510 queries
and 6,820 synthetic memories. See the [reproduction details and raw results](docs/benchmarks/retrieval-2026-12-10.md).

```bash
npm run benchmark -- --local-neural --suffix .blended --output-dir data/benchmarks
npm run benchmark -- --local-neural --hybrid --suffix .hybrid --output-dir data/benchmarks
npm run benchmark -- --suites --output-dir data/benchmarks
```

### Use it as an MCP server

The private registration table above gives the install commands. For manual setup, `cortexdb mcp-config --target kimi-code --isolated` prints the complete JSON fragment for Kimi Code. Review any existing `mcpServers` entries before merging it. A shared project `.mcp.json` may make every entry visible to other clients in that workspace.

`cortexdb mcp` runs the same server on stdio without any config, which is the quickest
way to check that it starts on a machine where the paths are still unknown.

| Tool | What it does |
|---|---|
| `memory_search` | Unified retrieval across lexical, entity, graph and (if loaded) dense paths |
| `memory_write` | Store a fact; `replaces` closes predecessors and wires `REPLACED_BY` |
| `memory_context` | Compile a task context under a whole-response token ceiling |
| `memory_history` | Versions and evidence for one fact, optionally following replacements |
| `memory_link` | Link two facts with a typed causal edge |
| `memory_feedback` | Record an execution outcome; reinforces only what verifiably succeeded |
| `memory_verify` | Check a proposed command against stored guardrails **before** running it |
| `memory_manage` | Authorised maintenance: stats, conflicts, related, rollback, erase, retention, capture, promote |

Use `{"query":"Why did the deployment fail?", "mode":"routed"}` with MCP
`memory_search` or HTTP `POST /v1/search` to execute the adaptive plan. The response
lists the planned paths and reports their execution status, candidate count and time.
`memory_context` and `POST /v1/context` accept the same mode before compiling the
ranked results. `lexical`, `semantic` and `graph` select individual strategies.
Explicit `hybrid` runs lexical, graph and available vector retrieval. Explicit
`blended` runs the single TC-SynPPR comparison path. Omit `mode` to keep the existing default.
See the [paired 510-query comparison](docs/benchmarks/routed-retrieval-2026-12-10.md).

For a scoped search, pass `topic` and/or `session_id` to `memory_search` or `POST /v1/search`. Both are exact matches within the current project. A supplied scope applies to all candidates and graph edges. Use `as_of` for a historical query. With the local encoder enabled, try `"vector_index":"ivf"`, `"vector_index":"ivf-pq"`, or `"vector_index":"hnsw"` for experimental candidate generation. The HNSW mode intentionally uses an exact scoped scan at up to 512 eligible embeddings. Larger scopes can use the optional USearch native addon, with exact fallback if the addon or candidate pool is unavailable. Intel macOS currently uses the exact scoped fallback instead of USearch 2.26.5, and its bundled ONNX Runtime 1.30.0 does not support local neural embeddings. Default lexical retrieval and the local tokenizer do not require ONNX. The vector path uses exact cosine to rerank candidates and switches to an exact scan for small scopes. [Faiss index reference](https://github.com/facebookresearch/faiss/wiki/Faiss-indexes) · [USearch Node.js SDK](https://unum-cloud.github.io/USearch/javascript/index.html)

Project admins can rate an executed path through `memory_manage` (`op: "route_feedback"`) or `POST /v1/manage`, passing the query, `path`, `helpful`, and a UUID `request_id`. The database stores the intent and vote. Reuse the UUID for retries. Set `use_feedback: true` on a routed search to apply the project’s recent ratings after at least five votes for a path. The response explains the weight adjustment.

Default discovery can also include fifteen legacy names such as `memory_upsert` and `memory_rollback_preview`. Each maps to a core operation. Use `--core-tools` at installation to advertise only the core set. Managed named groups use that profile automatically. Writers see eight core tools. A read-only connection advertises five and restricts `memory_manage` to permitted operations.

The tool descriptions state what the engine **cannot** do. `memory_reinforce` says so explicitly: the engine cannot distinguish a task that succeeded from an agent that believes it succeeded, so reinforcing a wrong answer entrenches the wrong answer.

### Executable guardrails

Context injection is advice. `memory_verify` provides a decision for a host interlock, not permission to execute.
A `REQUIRE_CONFIRMATION` token is action-bound correlation metadata only; CortexDB has no approval/execute endpoint
that consumes it. The guard hook denies this verdict pending independent operator review:

```jsonc
// call
{ "action": "git push --force origin main" }

// result (measured, not illustrative)
{ "verdict": "DENY",
  "evaluated": true,
  "summary": "denied by guard-force-push: a force-push rewrites history that other people have already pulled",
  "interpretation": "Do not run this. The fired rules name the violation and the matched text.",
  "fired": [{
    "id": "guard-force-push",
    "text": "Never force-push to a shared branch.",
    "effect": "block",
    "severity": "block",
    "kind": "anti-pattern",
    "matched": "git push --force",
    "explanation": "a force-push rewrites history that other people have already pulled"
  }]}
```

`action` is the only required argument. `principal`, `project` and `environment` scope which rules apply;
there is deliberately **no context query**, because an earlier version searched for rules and a rule that
did not rank was not applied -- which is the failure this interlock exists to remove. Every stored rule
that applies is evaluated, whether or not retrieval would have surfaced it.

**`UNDECIDED` is not approval, and reading `verdict` alone is not enough.** Five verdicts exist:
`ALLOW`, `WARN`, `DENY`, `REQUIRE_CONFIRMATION` and `UNDECIDED`. A confirmation is its own outcome
because "stop and ask" is neither "proceed" nor "refuse" -- collapsing it into either would lose the
distinction the rule was written to make.

`UNDECIDED` means a rule *could have prevented* this action but cannot be evaluated mechanically -- a
prose rule with no pattern. Its `interpretation` reads "NOT approved". An agent that reads only the
JSON and stops at a verdict must still not conclude it was approved, which is why the payload carries
a sentence saying so.

`DENY`, `WARN` and `REQUIRE_CONFIRMATION` all populate `fired`, and every entry names the rule, the
kind (`anti-pattern` or `required-pattern`), the matched text and why.
**A pattern lives inside the rule's own text**, not in a separate column:

```
Never drop a column without a verified backup first. forbid: /ALTER\s+TABLE[^;]*DROP\s+COLUMN/
Never force-push to a shared branch.               forbid: /git\s+push[^\n]*--force(?![-a-z])/
Never run a migration on production directly.      forbid: /\bmigrate\b[^\n]*--production/
```

`forbid:` is an anti-pattern: the action must not match it. Severity is read from the prose rather than
stored separately -- `never` and `must not` are a `block`, `confirm`/`ask`/`sign-off` are a confirmation,
`warn`/`prefer`/`should` are advice. That is deliberate: the operator writes the severity when they
write the sentence, and a second field to keep in sync would be a second thing to get wrong.

**`require:` exists but is far narrower than it looks, and this is a real limitation.** It means "this
action MUST match X", so it fires on every action that does not -- including actions the rule was never
about. Measured: a rule written `Always regenerate the lockfile. require: /npm\s+(?:install|ci)/`
returns `DENY` for "reorder the imports in main.ts", which has nothing to do with lockfiles. There is no
conditional form ("if the action touches package.json, then it must run npm install"), so `require:` is
only usable for an invariant that genuinely holds of every action in scope. Use `forbid:` for
everything else; a prohibition is conditional by nature, which is why it is the shape nearly every real
rule takes.

Patterns are compiled case-insensitively and without flags, so repeated verification is deterministic --
a guardrail that can be argued with is not a guardrail, and neither is one whose verdict drifts.

**A rule reaches `memory_verify` whether or not retrieval found it.** Measured: a rule with zero words
in common with the action it must block still fires when 200 unrelated facts are in the store, because
`memory_verify` reads the guardrail set directly instead of running a search first. That is the whole
point of separating the interlock from retrieval.

Two real false positives are recorded as tests, because both would have taught a user to disable the interlock:

- `DELETE FROM orders WHERE id = 42` was blocked as an unfiltered delete. The negative lookahead `(?!WHERE)` let the regex engine backtrack to a shorter `\w+` match. Fixed by applying the lookahead to the statement tail.
- `rm -rf ./node_modules` was blocked as a root delete. The `\.` alternative matched the leading `.`. Fixed by anchoring the token end.

A rule that is only prose is reported as `enforceable: false` rather than silently passing. A malformed regex is reported as a **violation**, because a rule that cannot be compiled is broken, not satisfied.


---

### Auto-capture that cannot quietly become belief

An agent that extracts facts and writes them as facts produces a store holding its own guesses with the
same standing as things you said. Three months later nobody can tell which was which, and the memory is
now a transcript with opinions -- worse than no memory, because it is confidently wrong.

So capture and belief are separate operations:

```jsonc
// call
{ "op": "capture", "text": "The deploy pipeline requires a manual approval. Never force-push to main." }

// result
{ "candidate_count": 2,
  "stored": 0,
  "candidates": [
    { "content": "Never force-push to main.", "confidence": 0.8,
      "because": "normative statement: a rule or a prohibition" },
    { "content": "The deploy pipeline requires a manual approval.", "confidence": 0.5,
      "because": "declarative statement about a subject" }],
  "note": "2 candidate(s) extracted. NONE ARE STORED and none are searchable: a candidate becomes a
           fact only through op=promote with evidence (test, commit, user or runtime)." }
```

**Promotion requires evidence from a closed set**, and the set is closed on purpose: `test`, `commit`,
`user`, `runtime`. "The model was confident" is not on the list, because confidence is not evidence and
a system that accepts it can always justify itself. A test result must NAME the test -- "a test passed"
with nothing named is indistinguishable from an assertion.

```jsonc
{ "op": "promote",
  "content": "The deploy pipeline requires a manual approval.",
  "evidence": [{ "kind": "test", "ref": "tests/deploy.test.ts::requires approval",
                 "at": "2026-05-31T00:00:00.000Z" }] }

// result
{ "promoted": true, "alpha": 0.46, "node_id": "mem_...",
  "note": "Promoted with alpha 0.46, which is capped below the 0.6 a user statement receives.
           Evidence made this a fact; it did not make it a user's word." }
```

The cap is the whole point of the distinction surviving into the ranking: corroboration can raise an
extraction toward what a user stated and never past it. Evidence older than 90 days is refused, because
a test result from three months ago says nothing about today's code.

Extraction is deterministic -- pattern and structure over text, no model, no temperature -- so a
disagreement can be located in a pattern rather than in a sample, and two runs over the same text
produce the same candidates in the same order.
## Using it from code

Two ways in. An agent uses the MCP tools; a program uses the SDK.

**The SDK** calls the same eight core tools over MCP. To try it locally, set the same private `CORTEXDB_HTTP_TOKEN` in two terminals. Start the server in the first terminal using a new example database. Leave this terminal running.

```bash
# Bash. Setting the port selects MCP over HTTP.
CORTEXDB_HTTP_PORT=7777 cortexdb mcp --db ./sdk-example.db
```

Run the following module in the second terminal after installing the SDK. MCP records a write from a client as `AI_INFERRED`. Confirm user-authored constraints through a user-controlled interface such as the Inspector.

```ts
import { CortexClient } from "@cndoin/cortexdb";

const token = process.env.CORTEXDB_HTTP_TOKEN;
if (!token) throw new Error("Set CORTEXDB_HTTP_TOKEN in this terminal");
const cortex = new CortexClient({ url: "http://127.0.0.1:7777/mcp", token });
try {
  await cortex.write({ content: "the billing timeout is ninety seconds", topic: "billing" });
  const hits = await cortex.search("billing timeout", { topK: 10 });
  const packed = await cortex.context("billing timeout", { maxTokens: 800 });
  const check = await cortex.verify("publish billing changes");
  console.log(hits, packed, check.verdict, check.interpretation);
} finally {
  await cortex.close();
}
```

Closing the client releases its HTTP session. Concurrent
first calls share one handshake. Pass an `AbortController`'s `signal` to the client to
cancel outstanding HTTP requests. Closing still works after cancellation.

`ToolError` reports a tool failure. Inspect its outcome and recovery guidance before retrying. `TransportError` can indicate cancellation, a timeout
or a network failure. A write may already have committed when the response was lost.
Check the result before retrying. `ProtocolError` indicates an invalid protocol response.

For a local child process, see [the Node stdio client and plugin guide](docs/plugins.md).

**The HTTP transport** is opt-in and stdio remains the default, because a desktop agent spawns
its server. HTTP lets agents share a project across processes and caps request bodies. Non-loopback
bindings require authentication. Set `CORTEXDB_TENANCY_FILE` to grant each client a project-scoped
reader, writer or admin credential. The same configuration works with REST. [Multi-tenant setup](docs/project-isolation.md)

---
## Rate limiting is keyed on the credential, not the address

```bash
CORTEXDB_HTTP_RATE_LIMIT=60 CORTEXDB_HTTP_RATE_WINDOW_MS=60000 cortexdb serve --port 7399 --token "$TOKEN"
```

60 requests per minute, 429 with `Retry-After` past that, and `X-RateLimit-Remaining` on the way through so a client can
slow down before it is refused.

**Why the key is the token.** A public API limits per IP address. This server usually runs on loopback, where *every*
agent on the machine is `127.0.0.1` — a per-IP limit would let one runaway agent starve all the others. The bearer
token is the only per-client identity this surface has, so that is what the bucket is keyed on. With no token there is no
identity to key on and the limit applies to the whole surface, which is the honest reading: an unauthenticated loopback
server cannot tell its callers apart.

**Why a token bucket rather than a fixed window.** A fixed window lets a client spend its whole allowance in the last
millisecond of one window and again in the first of the next, doubling the effective peak. A bucket refills continuously,
so the configured rate is the actual rate.

Four properties are asserted rather than assumed, because each is the difference between a limit and a lockout:

| Property | What it prevents |
|---|---|
| A refused request does not consume | a client retrying at the advertised interval would be starved forever |
| The bucket does not bank while idle | a long-idle client spending many windows at once |
| Idle buckets are pruned | one map entry per token ever seen — the limiter itself becoming the exhaustion vector |
| `/health` is never throttled | a busy server being marked dead and restarted under load |

The check runs **after authentication and before routing**: after auth because the key is the credential, before routing
because a 404 also costs. So a request with a wrong token is `401` even when the allowance is spent — an auth failure is
not something the limiter can attribute to a client — while a tokened client's 404s do consume the allowance and bound
enumeration.

`CORTEXDB_HTTP_RATE_LIMIT=""` is a startup error, not "disabled". `Number("")` is `0`, and here `0` means *no limit*, so a
typo would have removed the protection while looking like a successful configuration. `0` stays expressible for an
operator who wants to switch it off in a file without deleting the line.
## Credentials are redacted before they are stored

A memory engine is where an agent writes down what it learned, and what it learned sometimes includes a key someone
pasted. Redaction runs on every write, before the row exists:

```jsonc
// memory_write
{ "content": "the prod key is AKIAIOSFODNN7EXAMPLE for deploy", "topic": "ops" }

// stored, and returned
{ "content": "the prod key is [redacted:aws-access-key] for deploy" }
```

**Injection defence and redaction are separate on purpose.** Injection asks *who wrote this* — is the text giving
instructions? Redaction asks *what is in it* — is the text a credential? A trustworthy author can paste a key, and an
attacker writing injection text may leak nothing. Conflating them would either miss pasted secrets or treat a leaked
key as an attack.

**A detector that flags everything is worse than none**, because the operator learns to click past it. Every pattern
is anchored on a shape prose does not have, and two of them verify before reporting:

| Pattern | Verification |
|---|---|
| `password:` / `token:` assignment | rejected when the value is a *reference*: `process.env.TOKEN`, `${API_KEY}`, `<your token>` |
| 16-digit number | rejected unless it passes a Luhn sum — an order id or build number is not a card |

Measured: **10/10** credential shapes found, **0/10** prose false positives, including the 16-digit order id and build
number a shape-only rule would have flagged. Detected: provider keys (`sk-`, `ghp_`, `xox`), AWS key ids, JWTs, bearer
headers, PEM private keys, connection strings with inline passwords, and Luhn-valid card numbers.

**The policy is redact-and-store, not refuse.** Refusing loses the fact along with the secret; an agent that cannot
record "the staging database is at host db-3" because a password shared the sentence will stop recording entirely,
leaving the store with neither the secret nor the knowledge. `service.strictScreening = true` opts into refusal for
high-confidence credentials.

**What it cannot do, stated rather than implied:** it cannot find a secret with no recognisable shape. `the password is
hunter2` is stored unchanged — there is no delimiter to anchor a pattern on, and a detector claiming to catch it would
be claiming natural-language understanding. That case is pinned in `tests/redact.test.ts` so the limit stays visible.
## REST API, for callers that are not a model

MCP is a protocol for a model talking to a tool. It is the wrong shape for a build script, a CI job, a
dashboard or `curl`, and every one of those is a real consumer of a memory engine.

```bash
cortexdb serve --port 7399            # loopback, no auth
cortexdb serve --openapi > openapi.json   # print the spec and exit
```

```bash
curl -s localhost:7399/v1/write -H 'content-type: application/json' \
  -d '{"content":"the primary region is Osaka","topic":"infra"}'
# {"result":{"id":"mem_8c1178aa-...","content":"the primary region is Osaka", ...}}

curl -s localhost:7399/v1/search -H 'content-type: application/json' \
  -d '{"query":"primary region","top_k":3}' | jq '.result.ranked[0].content'
# "the primary region is Osaka"
```

**There is no second implementation.** Every route dispatches into the same `HANDLERS` table the MCP tools
use, so a behaviour cannot be fixed in one surface and left broken in the other, and a divergence is a test
failure rather than two code paths drifting. The nine routes are `/health` plus one for each core tool;
`openApiDocument()` is generated *from* that route array, so the spec cannot claim an endpoint the router
does not serve.

**The auth rule is the MCP transport's rule.** A non-loopback bind without a token is refused at startup,
not warned about — a shared memory database reachable from the network without authentication is a write
target, and the failure mode is not "someone reads my notes" but "someone rewrites what my agent believes".
Auth is checked before routing, so an unauthenticated scanner cannot enumerate paths from 401-versus-404.

**Errors are typed, not 500.** A validation failure is a 400 carrying the handler's own message, because
that message names the field. Only an unexpected throw is a 500, and it does not echo its text — a 5xx body
can otherwise leak a path or a query.

| Status | Means |
|---|---|
| 400 | The body or a field was invalid; the message says which |
| 401 | A token is required and was missing or wrong |
| 403 | The project's credential does not allow the requested scope or operation |
| 404 / 405 | No such route / wrong method for an existing route |
| 413 | Body over the 1 MB ceiling, enforced while reading |
| 503 | The per-request deadline expired |

REST can use project credentials and per-credential rate limiting. [Multi-tenant setup](docs/project-isolation.md)

## The Inspector

Start `cortexdb ui`, open the printed link, then select **Inspector** or visit `/` on the same port. The panels use the database selected at startup.

| Panel | Shows |
|---|---|
| **Overview** | Database activity and links to common operations |
| **Graph** | Browse incoming and outgoing connections. Select a memory to inspect its neighbors, or search to examine ranked results, seeds and retrieval paths. |
| **Context** | The compiled XML returned to the caller, block-by-block counting and omissions; host prompt overhead is not included |
| **Timeline** | Live and superseded memories, activity weights, typed edges, and a correction workflow that keeps the original version |
| **Commits** | Hash, message, operation count, and preview with confirmation before rollback |
| **Diff / Conflicts** | Compare changes and review conflicting facts |
| **Benchmark** | The measured table, by-kind breakdown, and the runner's own verdict — including the losses |
| **Guardrail** | Type a command and see the verdict, matching rules and matched text |
| **Retrieval** | Run two retrieval modes against the same corpus and compare ranking overlap, route execution and latency |
| **Management / Import & export** | Download portable JSON or JSONL. Preview and confirm a merge of up to 8 MiB. Existing and previously allocated IDs and their incoming relationships are skipped. The files contain plaintext even when the database is encrypted. For larger imports, use `cortexdb db-import` |
| **Management / Policies** | Create, edit and disable literal-phrase guardrails. Saved rules are used by Inspector verification and MCP `memory_verify` |
| **Management / Candidate review** | Review captured candidates before accepting or rejecting them |
| **Management / Models** | View local ONNX model availability and cached vectors. Enable or disable neural retrieval for the running Inspector process |
| **Management / Token usage** | Context tokens, budgets, omissions and counts by block for this database across Inspector sessions |
| **Management / Database status** | SQLite schema, journal and WAL size, row and cache counts, and Inspector process memory and uptime |
| **Management / Agent memory sharing** | Plan overlapping memberships and roles. Local application requires management mode, the terminal code, a preview and confirmation. |

---

## What is in the tests

The Node and Playwright suites cover the engine and its browser workflows.

### The V2 engine

- **A superseded fact is never returned, but still seeds the query** — and the two clocks are
  asserted separately. A fact can stop being *true* at one instant and stop being *recorded* at
  another, so `valid_to` and `invalidated_at` are closed by different rules, and a test asserts each.
- **A future-dated successor does not retire the current record.** Closing the record clock at
  `now` for a successor that is not yet true leaves the interval `[now, successor)` with no answer at
  all. Found by writing the two-clock logic, not by a hypothesis.
- **The exact solver and the iterative solver agree to 1e-6** on a graph with a dangling node, and
  the stationary distribution conserves mass. The exact solution by Gaussian elimination is a
  reference, so the iterative path has something to be wrong against.
- **A stored edge weight reaches the matrix.** The fixture goes through the real write path, because
  an earlier version of `edgeWeight()` silently dropped `edge.weight` and reduced every transition to
  `φ` alone. No arithmetic test could have caught it.
- **The router independently gathers guardrails and reports budget deficits.** This test exists because the first
  version gated guardrail injection on the query being a policy question, and a `procedural` question
  — "how many invoices were retried" — reached no rule at all. Procedural questions are precisely the
  ones that precede a destructive action.
- **A conflict is two live assertions about the same subject, not two facts in one topic.** The
  previous check grouped by `topic`, so "the timeout is 30 seconds" and "the retry limit is three"
  came back as a conflict. An operator shown that report learns to dismiss the panel.
- **`UNDECIDED` is not approval, and it is not a blanket either.** A prose rule that could have
  prevented an action makes the verdict `UNDECIDED`; a vague informational rule does not, because a
  verdict that is always `UNDECIDED` carries no information.
- **The context budget applies to the whole serialised response.** Measured on the bytes delivered,
  not on the memory text: the previous compiler under-counted by roughly a factor of two.
- **A response that drops every guardrail reports `INFEASIBLE` with a deficit**, rather than
  reporting `COMPRESSED` while the rules are gone.
- **A constraint does not decay at all** — exactly 1.0, not 0.9999 — and **superseding a rule is
  refused in the write path**, because replacing a rule silently stops enforcing it.
- **The ablation is a script, and its negative results are in the repository.** Ten configurations,
  two corpora, and the finding that only `φ` measurably contributes. See `ABLATION_RESULTS.json`.

### The earlier engine

- An invalidated node is never in the output ranking, **but can still seed a query** — the two halves of the redirect, which must hold simultaneously or the migration case silently degrades to "filter dead rows".
- Total mass is preserved at 1.0 across iterations, including dangling redistribution.
- `REPLACED_BY` sends **all** of an invalidated node's mass to its successor, and never to another corpse.
- A correction undoes to *exactly* the prior state — rollback replays recorded operations in reverse.
- The compiled context **never** exceeds its budget, swept across 14 budget sizes from 10 to 2,000 tokens.
- An unrelated guardrail does not outrank the fact that was asked for (this was a real bug; the regression test is named after it).
- **The CSR solver equals a dense reference multiply**, on five random graphs of increasing size plus a graph with dangling nodes and a 2-cycle, to 1e-12 on every rank. An optimisation that computes a different number is a bug, so the equivalence is checked rather than asserted.
- **The CSR solver does 5,000 nodes in under 3 ms**, measured in the test rather than claimed in a comment.
- **The real ONNX model produces 384-d unit vectors** and separates related from unrelated sentences that share no vocabulary. The test *skips* when the model is unavailable — a skipped test is honest; one that passes against the fallback embedder is not.
- **Embedding cache keys include the model id**, so switching models cannot silently serve the old vectors.
- **The guardrail verifier regression covers known positive and negative examples**: real destructive commands block, `git push --force-with-lease` and `rm -rf ./node_modules` do not. Both false positives were found by these tests and fixed.
- **RRF does not lift a rule on a factual question.** This test caught a real design flaw: a decaying weight was not enough, because RRF compares *ranks* and a rank-1 lexical hit wins regardless of how small its weight is. Only a threshold gate fixed it.
- **The corpus validates itself with 24 tests, four of which are negative:** they mutate a valid corpus and assert the validator *catches* it — a leaked multi-hop term, a two-answer query, duplicate graded content, a too-small sample. A validator that always returns `[]` would pass a naive test suite and protect nothing.
- **Cross-tier separation is asserted through the API**, not by scraping the table: Tier B must have a non-zero stale-leakage figure while every Tier A system is exactly 0. If that invariant ever breaks, the "stale leakage" column has gone back to being decorative.
- **The installer refuses to damage a config it cannot parse**, and that refusal is tested. A user's `~/.claude.json` holds their history and their other MCP servers; an installer that "fixes" a file it does not understand is an installer that deletes it. Same rule for a TOML file that would not parse: it fails before writing rather than leaving the agent unable to start.
- **Every writer is idempotent, and the test asserts on the second run.** `install` gets run twice whenever a user is unsure whether it worked. A second run must report `unchanged` and make no backup, not rewrite the file. The rules block uses fenced markers for the same reason: appending on every run is the obvious implementation and it ruins a rules file after three runs.
- **The installer writes nothing outside the location it was told about.** This is a regression test for a real defect: with `--create` it wrote Cline and Claude Desktop configs into the tester's genuine `%APPDATA%` on a machine that has neither installed. `--create` now means "write the file for an agent whose root already exists", not "manufacture an installation tree".

Historical early-engine snapshot, not the current test count:

```
tests 541 · pass 541 · fail 0
e2e   17 · pass 17 · fail 0
```

---

## Things that are honestly not done

- **The neural encoder does not improve multi-hop, and it actively hurts it if you let it dominate the seed.** Measured: multi-hop recall is 99.5% with a sparse seed, 17.5% with a pure neural seed, 62.5% with a mean-centred neural seed, and 96.7% once the two are blended. The 99.5% is one query of 200 short of a perfect score, so the sparse seed is the only configuration that is effectively complete. The root cause is in the diagnosis rather than the tuning — the correct root-cause fact ranks ~1,504th of 1,820 by semantic similarity to its own symptom query, because the corpus builds those pairs to share *no* meaning as well as no vocabulary. A sentence encoder is the wrong tool for that, and the code now says so instead of hiding a blend constant.
- **The vector baseline is still not a strong dense retriever.** It is `all-MiniLM-L6-v2`, a 22 MB quantized model. A larger encoder or a cross-encoder reranker may improve semantic tasks; that requires matched measurement. It is real and local and needs no API key, which is the claim being made — not that it is state of the art.
- **Token counts are estimated by default.** The historical estimator uses `⌈latin/3.6⌉ + wide_chars` with CJK/Hangul/Kana counted as one token each. A matching local generation tokenizer can be configured via `CORTEXDB_TOKENIZER_PATH` for exact counts of the compiler output, rather than an estimate. Host-added prompt/tool overhead is outside that count.
- **Convergence is not always reached in 20 iterations.** The spec's `maxIterations: 20` and `tolerance: 1e-6` are mutually unreachable for a concentrated seed: the $(1-d)p$ term re-injects the same mass every iteration, so the step bottoms out near $0.15\|p\|$ — measured at $\approx 0.0775$. The solver reports `converged: false` with the real residual rather than asserting success. Ranking in that historical diagnostic was observed to be stable; the flag reports the actual convergence result rather than a guarantee.
- **Guardrail recall is a historical loss, not a win.** In the archived table above, TC-SynPPR has 66.67%, behind Dense-Neural-Filtered (83.33%) and BM25-Filtered (75.00%). Earlier fusion experiments used different configurations; do not compare those values as a single matched run.
- **The 0.00% hijack rate is measured on this corpus, not guaranteed on yours.** It holds over the benchmark's 450 factual queries, and `scripts/diagnose-hijack-scope.ts` re-confirms 0/10 on a set of ordinary factual questions against the full 6,820-fact corpus. But the 14-fact demonstration corpus does hijack: *"Where does the events bucket store things?"* returns the guardrail *"Never run a schema migration without taking a verified backup first."* at rank 1, above the correct answer at rank 2. That is a real false positive. The mechanism is corpus size — with fourteen facts a rule needs to outrank only a handful of competitors, and with 6,820 it does not. This is a historical demo observation; the screenshots were replaced in later revisions and must not be used as proof of that specific old result.
- **Guardrail enforcement is regex-only.** A rule expressible as a pattern is enforced deterministically; a rule stored as prose is `enforceable: false` and cannot block anything. There is no model judging intent, which is a deliberate tradeoff — a guardrail that can be argued with is not a guardrail — but it means most natural-language rules are advisory.
- **Historical latency:** the archived table reports TC-SynPPR p50/p99 3.76/5.56 ms, BM25-Filtered 10.78/13.81 ms and Dense-Neural-Filtered 6.21/8.72 ms. TC-SynPPR was faster at both percentiles in this one measured filtered comparison, not a production or hardware-independent guarantee. See the original benchmark report and its limitations.
- **Historical scale probe: 10,000 facts is inside the target; 100,000 is 5.5% above it.** Measured, `service.query` mean
  over 10 queries per size: **1.77 ms at 10k, 9.73 ms at 50k, 21.10 ms at 100k** -- after reordering one
  loop (see below), from 4.30 / 23.54 / 47.41 before it. The earlier pre-optimization 47.41 ms was about 2.4× the 20 ms target; the later 21.10 ms measurement remained 1.10 ms (5.5%) above the target. The measurements are specific to this experiment and do not establish linear scaling under other workloads. The cost is the scoring loop over the
  in-memory index, not database I/O. **1,000,000 facts is not claimed**: exact vector scan alone
  extrapolates to 255 ms there against a 100 ms target.

  THE OPTIMISATION, because it is instructive: `activityWeight` parses two ISO timestamps and evaluates
  two `Math.exp` calls, and it was being called for every node BEFORE the `score <= 0` test that discards
  the result. On a concentrated query almost no node holds mass, so the cost was paid and thrown away.
  Moving the skip ahead of the call is safe because a node with neither rank nor seed mass scores
  `0 * boost = 0` and is discarded either way -- and a guardrail boost multiplying zero is still zero.
  Quality is unchanged bit for bit, which is the condition for calling it an optimisation at all.

  A measurement trap worth recording: the first version of this measurement used a clock taken BEFORE
  the writes, so every fact was not-yet-true, the solver converged early, and 100k appeared to take
  39.17 ms with zero results. **The premature-exit number looks faster**, which is one more reason
  latency does not enter any quality conclusion here. `npm run measure:scan` and `npx tsx scripts/profile-scale.ts --sizes 100000`
  reproduce the historical numbers.
- **The benchmark is synthetic.** It measures behaviour on a problem with known properties, not on anyone's real memory. A real distribution would have messier chains, ambiguous subjects, and facts that are partly true — none of which are modelled.
- **SQLite is single-writer.** WAL helps concurrent readers, but this is not a distributed system and does not pretend to be.
- **Agent credentials grant project access.** REST and MCP HTTP can isolate tenant/project pairs into separate databases with role-based access. The project bearer model has no per-user identity provider or credential-level attribution in the commit ledger. [Multi-tenant setup](docs/project-isolation.md)
- **The installer edits files it does not own, and that cannot be made risk-free.** A `~/.claude.json` may hold history, preferences and other MCP servers. The mitigations are real — timestamped backup first, textual splice instead of parse-and-reserialise for TOML, refusal to touch a file that will not parse, atomic rename — but a config format that changes shape will break this before it breaks anything else. `--dry-run` exists for that reason.
- **Agent registration is not a native client acceptance test.** A detected file alone does not guarantee that the client has registered CortexDB or can launch it. Review the supported formats and scope in [local operations](docs/local-operations.md). The manual snippets above exist for exactly that case, and `install` never silently decides you do not want an agent you named explicitly.
- **`init-rules` depends on the agent reading the file.** `AGENTS.md` and `CLAUDE.md` are conventions, not a protocol. An agent that ignores its instruction file will ignore this block too; the rules reduce the chance of the agent forgetting the tools, they do not enforce it. Only `memory_verify` enforces anything, and only rules with patterns.


---

## Layout

```
src/engine/     types, text layer, CSR graph, embedder, RRF, guardrails, TC-SynPPR, compiler
src/storage/    SQLite store with bi-temporal + commits, MemoryService
src/mcp/        MCP stdio server (8 core tools)
src/cli/        agent registry, config writers, rules generator, command dispatch
src/benchmark/  corpus generator + validator, six retrievers, runner, CLI
app/            Next.js inspector (6 API routes + 6 panels)
tests/          engine, storage, corpus, CSR, embedder, RRF, guardrails, MCP, installer
e2e/            Playwright
scripts/        build steps + the diagnostics used to find the bugs described below
```

`scripts/` is kept on purpose. Every file in it is a measurement that disproved a guess — the seed collapse, the corpus aliasing bug, the guardrail boost, the residual mismatch. Deleting them would hide how the current behaviour was arrived at.

---

## Post-mortem: the bugs the benchmark found

The benchmark was written to test the algorithm. It mostly found bugs in the benchmark, the corpus, and my own text layer — which is the useful outcome and worth recording.

**1. A recency floor that drowned lexical evidence.** The seed vector added `0.05 × w_i` to *every* node as a tie-breaker. Over 844 nodes that floor was applied to all of them, L1 normalisation scaled the real signal down, and a query whose answer shared little vocabulary lost to unrelated but recent nodes. Recall collapsed to **8.41%**. Fixed by removing the floor entirely and pruning seeds to the top candidates.

**2. Dead nodes could not be seeded.** With `w_i` used for seeding, an invalidated node scored 0 and the query never landed on it — so the `REPLACED_BY` redirect could never fire. The mechanism was implemented and unreachable. Fixed by splitting `activityWeight` (ranking, zeroes dead nodes) from `seedWeight` (seeding, keeps them reachable).

**3. Age could overturn relevance.** Multiplying similarity by the full decay meant a fact written sixteen days later beat the one the query actually named. "billing rate limit" lost to "gateway rate limit" purely on recency. Fixed by compressing the seed decay to `0.5 + 0.5√w`, so recency breaks ties instead of deciding them.

**4. The corpus aliased its own answers.** Two independent bugs. First, several chains shared `(service, config)` pairs, so one query had many valid answers while the grader accepted one. Then, even with unique pairs, the *config name* alone was shared by ~15 chains, so a query naming only the config matched all of them near-equally and the newest won. Both produced numbers that looked like algorithm failures and were measurement failures. Fixed by making every `(qualifier, parameter)` pair unique.

**5. Plain Jaccard collapsed distinct facts.** Two memories sharing a sentence template ("The X procedure was revised after the Nth incident: it now requires…") scored 0.83 similarity and one was discarded, though the differing words carried all the meaning. Fixed with inverse-frequency weighting inside the compiler, where boilerplate counts for little and the subject counts for a lot.

A sixth was found by looking at a screenshot rather than by a test: the inspector displayed a residual curve ending at `1.7e-6` beside a reported residual of `7.75e-2`. `explain()` had been recomputing the trace from already-normalised seeds. Fixed by recording frames inside `solve()` so the curve is by construction the run that produced the ranking.

### Six more, found when the sample sizes were expanded

Every one of these was invisible at 6–16 samples and became obvious at 200.

**7. A migration question that named the subject.** The old-vocabulary question was originally *"How is the compliance archive configured through the events bucket?"* — and "compliance archive" appears verbatim in the **live** fact. A lexical retriever therefore found the correct answer without ever following the rename. The migration test would have measured nothing while looking like it measured everything. Fixed by naming *only* retired vocabulary in the question, and enforced by an invariant that the live fact may share no content term with it.

**8. A tie reported as a win.** The verdict used `mine >= bestOther`. When `migration_old_vocab` came out 100% for both TC-SynPPR and the static baseline, the table printed **WIN** with a margin of 0.00. A zero margin is not a win. Fixed with a three-state `outcome: win | tie | loss` and an explicit tie branch in both the CLI and the UI.

**9. A margin in the wrong units.** By-kind metrics are fractions while the summary metrics are percentage points. The verdict scaled one and not the other, so a **25-point** gap on multi-hop printed as `0.25` — which reads as a near-tie in the table. Fixed by scaling at the comparison site.

**10. Guardrails that were never buried.** The rules were emitted before the distractors, so they were the *newest* facts in the timeline with nothing after them — the exact opposite of "learned early, then buried under months of work". The rule text and the query set were both fine; the timeline made the test vacuous, and `last_activated_at` reads the timeline. Found by adding an invariant that asserts ≥100 turns follow the last rule, which immediately reported **0**. With the ordering corrected, the rules now sit under 5,000 later turns across 83 corpus hours.

Four of the ten were cases where the instrument was lying, not the thing being measured. Checking that the benchmark *can* fail was worth more than the benchmark.

### And four more, from the performance and embedding work

The upgrade round was supposed to be about speed and neural embeddings. It mostly found places where my own diagnostics were wrong.

**11. A neural seed that destroyed multi-hop recall, and the diagnosis that explained it.** Swapping the sparse seed for 384-d embeddings dropped multi-hop from 100% to **17.5%**. The instinct is to tune the constant until the number recovers. The measurement said something more useful: the best match to a symptom query scored 0.73, the relative floor sat at 0.11, and **1,509 of 1,820 nodes were above the floor**. Taking the top 24 of 1,509 near-identical scores is close to arbitrary, and the correct trigger was not among them.

The cause is that neural cosines have a common baseline — every pair of English sentences scores 0.1–0.3 — so a fixed top-k cut that works on sparse cosines (where unrelated documents score ~0) prunes nothing. Centring recovered 17.5% → 62.5%. Blending sparse and neural at 0.5 recovered it to 96.7%. The blend is documented as a measured compromise, not a discovery: the corpus's multi-hop pairs share no *meaning* either, so the encoder cannot help there and the sparse path does the work.

**12. A diagnostic that reported 73.3% for a configuration scoring 65.0%.** The gap came from building the index by hand instead of through the runner: the script never called `bulkLink`, so `edges: 0` and every system silently fell back to lexical ranking. A benchmark harness that measures a graph system with no graph is not a slightly wrong measurement, it is a different system. The script now creates the edges and prints the count, so the failure is visible next time.

**13. A "placeholder" regex that blocked everything.** One builtin rule carried `requiredPattern: "(?!)"` as a comment-documented no-op. `(?!)` is an always-*failing* assertion, not an always-passing one, so every action became a required-pattern violation and the verifier returned BLOCKED for `npm run build`. The lesson went into the suite: a pattern that is supposed to be inert needs a test, because it is indistinguishable from a bug.

**14. A guardrail gate that let unrelated rules win.** RRF with a plain specificity *weight* did not protect precision, and the test written to check that caught it immediately: at specificity 0.0 on "What is the billing timeout set to?", the rules still took ranks 1 and 2 — because RRF compares **ranks**, so a rank-1 lexical hit contributes the same `1/61` no matter how small its weight. A decaying weight cannot express "this signal is not applicable". Only a threshold gate could, and the measured false-positive hijack rate is 0.00% with the gate versus a rule at the top of every factual answer without it.

Every one of these four was found by measuring, not by reading. Three of them were bugs in the instrument rather than the thing being measured.

### Profiling, and the optimisation that was not where I expected

The CSR rewrite took the solve from ~4 ms to **1.26 ms** on 6,500 nodes, which is the number the module was written for. End-to-end latency did not move: it stayed at ~24 ms, and the breakdown said why —

```
buildTransitions (rebuilt every query)      0.69 ms
buildSeedVector                             20.87 ms   <-- the actual cost
solve (CSR)                                  1.15 ms
encode one query (ONNX)                      1.33 ms
```

`buildSeedVector` was computing a cosine against all 6,820 nodes to discover that most were exactly zero. An inverted index fixed the sparse path (20.9 ms → **1.12 ms**), but not the neural one, until the same diagnostic that explained bug #11 justified pruning there too: the correct multi-hop answer ranks 1,504th by semantic similarity, so it is reached by *walking edges*, not by being semantically close. Pruning the neural candidate set to the vocabulary neighbourhood raised recall slightly (95.69% → 96.67%) and roughly halved p50.

The honest summary is that the scheduled optimisation was worth 1.4 ms and the unscheduled one was worth 17 ms. Only the profiler knew that in advance, and I did not.


---

## Contributing

[CONTRIBUTING.md](CONTRIBUTING.md) explains the two rules that shape everything else: no measurement may be
invented, and no bar may be lowered to make a run green. It also lists the six places where code exists
because a specific bug shipped once — read those tests before changing the code they guard.

[SECURITY.md](SECURITY.md) covers reporting a vulnerability privately.

[CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md) sets the community standard, and states the two rules this project enforces
as conduct rather than as style: **do not claim a measurement you have not run**, and **report the result that did not
work**. Both are enforceable in review, which is what distinguishes them from a values statement.

If you are proposing an algorithm, the issue template asks for a reference implementation, an ablation, and
**the result that would make you abandon the idea**. That last one is not a formality: two rounds were spent
on an experiment that could not fail before anyone noticed the corpus could not discriminate.

---

## Related project

[**OpenForge-30**](https://github.com/cndoin/OpenForge-30) — 30 self-hosted, full-stack SaaS
replacements, each verified by end-to-end tests (745 total). Same preference for measured
claims over asserted ones.

---

## License

CortexDB code: MIT. The bundled embedding model is Apache-2.0; see [model attribution](models/Xenova/all-MiniLM-L6-v2/ATTRIBUTION.md) and [model license](models/Xenova/all-MiniLM-L6-v2/LICENSE).

## Encryption at rest

**What is encrypted with a configured key:** new fact text, encrypted history images and cached embedding values. Existing vector caches are migrated on the first writable open with a key.

IDs, timestamps, `memory_type`, `source`, topics, guard flags, edges and embedding metadata remain queryable in SQLite.
The vector cache authenticates the stored model, dimensions and cache identifier along with each vector. [Upgrade and rotation instructions](docs/local-operations.md#protect-an-existing-vector-cache)

| | |
|---|---|
| Cipher | AES-256-GCM, authenticated: a modified value fails to decrypt instead of decrypting to garbage |
| IV | random 12 bytes per value, so two identical facts never produce identical ciphertext |
| Key | 32 random bytes, generated on first use, stored **outside** the database directory |
| Env override | `CORTEXDB_ENCRYPTION_KEY` (64 hex characters). A passphrase is **refused**, not hashed |
| Rotation | every ciphertext has a version byte; a newer version raises rather than being reinterpreted |
| Missing key | raises. Nothing falls back to plaintext |

See [docs/decisions/encryption-at-rest.md](docs/decisions/encryption-at-rest.md) for the reasoning and the gap this leaves.

> **Status: wired.** Pass `encryptionKey` (32 bytes) and a fact's text is encrypted in the column it is stored in. What
> follows is what that does and does not mean.
>
> **What it covers, and it depends on two other options.** A fact's text is duplicated unless both of these are set:
>
> | option | removes | measured |
> |---|---|---|
> | `fullTextIndex: false` | the FTS table and its FTS5 shadow table | 33.5% of the file; ranking unchanged, identical ids |
> | `redactLedgerContent: true` | `content` in the ledger's after-images | replay reconstructs from the live row |
>
> With both set, an exhaustive scan of every table and column finds the text in exactly one place — `memory_nodes.content` —
> and that is what encryption seals. Without them the primary column is encrypted and two readable copies sit beside it.
> `service.encryptionCoverage()` reports which case a database is in, computed from the file rather than from the options,
> so a caller cannot believe it is covered when it is not.
>
> SQLite file metadata remains readable. Older backups and snapshots keep the protection they had when they were created.
>
> **The ledger's history is sealed, not kept readable.** The pre-write text of a fact is the only record of what it said
> before an update, so it cannot be dropped — rollback would restore the wrong value. It is encrypted instead, and rollback
> decrypts it on the way back in. An earlier version of this file said that copy had to remain readable; that was true only
> while no key existed. Measured: with a key, neither the current nor the previous text appears in the database bytes, and
> undo still restores the exact previous value.
