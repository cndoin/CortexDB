# CortexDB

**[中文](README.zh-CN.md) · [Documentation](docs/index.md) · [Releases](https://github.com/cndoin/CortexDB/releases) · [MIT](LICENSE)**

[![CI — default branch](https://github.com/cndoin/CortexDB/actions/workflows/ci.yml/badge.svg?branch=next%2Fcortexdb-v2)](https://github.com/cndoin/CortexDB/actions/workflows/ci.yml)
[![Public release](https://img.shields.io/badge/release-v2.0.0--beta.3-orange)](https://github.com/cndoin/CortexDB/releases/tag/v2.0.0-beta.3)

**Local-first, version-aware memory for AI Agents.** CortexDB uses SQLite, MCP and temporal-causal retrieval to keep corrections, history and evidence instead of silently overwriting facts.

> **Version boundary:** the published package is **v2.0.0-beta.3**. This development candidate, [`acabc72`](https://github.com/cndoin/CortexDB/commit/acabc72d3e6b0f0a06d07f711d944cd8bcdcd6e1), adds opt-in named memory groups, overlapping memberships and authorized local management. These features are **not in beta.3**. Both are beta-stage software, not a GA or production-stability guarantee. Check [CI runs and their actual platforms](https://github.com/cndoin/CortexDB/actions) rather than interpreting the default-branch badge as candidate evidence.

![Current installed Inspector: dark activity heatmap and memory dashboard](docs/images/inspector-2026-12-29/overview-dark.png)

*Real production Inspector on the tested `acabc72` package, using a disposable synthetic database (475 records, 359 persisted commits). The heatmap distinguishes commits, record operations and active hours; these are not model calls. [Light theme screenshot](docs/images/inspector-2026-12-29/overview-light.png) · [Capture provenance](docs/experiments/readme-refresh-2026-12-29.md).*

<details><summary>Light theme — same synthetic ledger</summary>

![Light Inspector](docs/images/inspector-2026-12-29/overview-light.png)

</details>

## What it does

- Remember facts with validity intervals, update history and typed relations; query current or historical evidence.
- Search with lexical/graph retrieval and replacement redirects; optional local neural embeddings where supported.
- Compile context with a token budget, report omissions/deficits, verify mechanically evaluable guardrails, and distinguish uncertainty from permission.
- Inspect history and activity, preview rollbacks, backup/restore and import/export. Use MCP, REST or SDKs.
- **Development candidate:** separate default memories per Agent type and explicitly add independent named project groups without replacing the private server.

CortexDB stores facts and relations submitted to tools. It is not an automatic importer of provider chat histories, a model training system or an OS security sandbox.

## Install the published beta.3

Node.js **22+**; installing dependencies requires registry access or a populated cache. CortexDB itself does not require a model API account. Use the pinned GitHub tarball (compiled CLI), not a mutable branch or unrelated unscoped package.

```bash
npm install -g --ignore-scripts https://github.com/cndoin/CortexDB/releases/download/v2.0.0-beta.3/cndoin-cortexdb-2.0.0-beta.3.tgz
cortexdb --version
cortexdb install --target codex --db ./codex-memory.db --dry-run
# after reviewing the profile and database path:
cortexdb install --target codex --db ./codex-memory.db
cortexdb doctor --target codex --db ./codex-memory.db
cortexdb ui --db ./codex-memory.db
```

Restart the Agent completely after saving configuration. The beta.3 default database is still the legacy `~/.cortexdb/memory.db`; The example deliberately selects a separate `codex-memory.db`; use a different durable absolute path per Agent, and keep the same working directory if using a relative path. Candidate-only flags below require the candidate. The installer merges known config layouts and backs up changes; unknown structures are refused. Optionally use `cortexdb init-rules` in a project after reviewing its instruction block.

For a local SDK: `npm install --ignore-scripts https://github.com/cndoin/CortexDB/releases/download/v2.0.0-beta.3/cndoin-cortexdb-2.0.0-beta.3.tgz`; import `@cndoin/cortexdb` or `@cndoin/cortexdb/stdio`. Verify the release SHA-256 manifest.

[Beta.3 acceptance](docs/release-beta3-acceptance.zh-CN.md) · [Native/profile setup](docs/local-operations.md#install-in-a-single-project-or-print-a-configuration).

## Development candidate — private memory and named shared projects

**Source/testing instructions, not a newly published package.** Use the exact revision:

```bash
git clone https://github.com/cndoin/CortexDB.git
cd CortexDB
git fetch origin acabc72d3e6b0f0a06d07f711d944cd8bcdcd6e1
git checkout --detach acabc72d3e6b0f0a06d07f711d944cd8bcdcd6e1
npm ci --ignore-scripts
npm run build
```

From this checkout use `node dist/cli.js …`; in an installed build of the same revision this is `cortexdb …`.

### Private by default (user-level, not the current project)

```bash
node dist/cli.js install --target codex --isolated --dry-run
node dist/cli.js install --target codex --isolated
node dist/cli.js doctor --target codex --isolated
node dist/cli.js ui --target codex --isolated
```

| Store | Candidate default path |
|---|---|
| Codex private | `~/.cortexdb/agents/codex/memory.db` |
| Claude Code private | `~/.cortexdb/agents/claude-code/memory.db` |
| Group modeling | `~/.cortexdb/shared/modeling/memory.db` |
| Legacy default | `~/.cortexdb/memory.db` |

`~` is the operating-system user's home on Windows/macOS/Linux, not the current repo. Isolation is per Agent **type**, not different accounts of the same client; use different explicit database paths for that. `--isolated` ignores inherited database overrides. Plain `ui` without a target/path/group still opens the legacy default. User/profile config location is resolved independently from database selection: for Codex/Claude Code use their real user-level profiles; trust and permissions remain native-client decisions. Generic workspace `.mcp.json` can be read by multiple clients and is not used for automatic targeted group registration. Continue IDE's group configuration is workspace-local/manual.

Old registrations are not automatically isolated; review and reconfigure if they previously shared a store. No history is copied or deleted by changing registrations.

### Overlapping groups, explicitly opt in

| Memory space | Codex | Claude Code | DeepSeek Harness |
|---|:---:|:---:|:---:|
| Private | independent | independent | independent |
| modeling | ✓ | ✓ | — |
| research | — | ✓ | ✓ (manual) |

```bash
node dist/cli.js memory-group join modeling --target codex --dry-run
node dist/cli.js memory-group join modeling --target codex
node dist/cli.js memory-group join modeling --target claude-code --dry-run
node dist/cli.js memory-group join modeling --target claude-code
node dist/cli.js memory-group join research --target claude-code --dry-run
node dist/cli.js memory-group join research --target claude-code
node dist/cli.js memory-group status --json
node dist/cli.js ui --share-group modeling
```

Each group adds one extra named MCP server `cortexdb-group-<slug>`, retaining private and other registrations. Slugs are 1–17 lowercase letters/digits/hyphens, begin with letter/digit, and exclude reserved Windows names. Group members can read/write/correct/delete their group memory. No automatic transitive data sharing occurs; overlapping agents may actively relay data they can access.

For exit, preview `memory-group leave modeling --target claude-code --dry-run`, then run without dry-run and restart. This removes only a matching extra registration, not the database or other servers. Previously read content cannot be revoked. Legacy `install --share-group` switches one default store; it is not additive membership.

After actual first use creates the group database, `memory-group probe modeling --target codex` checks five read-only tools by discovery; no model call, memory write or empty database creation. This does not certify signed-in model tool use.

![Actual overlapping projects and independent Agent memberships](docs/images/inspector-2026-12-29/agent-groups-light.png)

*Actual local status from synthetic native registrations: Codex belongs to both groups, Claude is already in one and a second join is drafted. DeepSeek Harness is planned/manual, not already installed. [Mobile layout fixture](docs/experiments/agent-groups-ui/mobile-zh.png).*

### Optional local management

```bash
node dist/cli.js ui --manage-agents
# or choose a private store for inspection while managing registrations:
node dist/cli.js ui --target codex --isolated --manage-agents
```

In **Management → Agent memory sharing**, explicitly enter the session token printed in the local terminal. Read the resolved-profile status, draft several overlapping groups, select Join/Leave, preview, confirm, apply and refresh status. Restart affected Agents. The snapshot is not a live model session or a full-device inventory.

Ordinary Inspector startup does **not** enable Agent configuration writes. Offline plans, status-file imports, CLI previews and batch JSON downloads are available without a token. Authorized local management uses same-origin loopback, a token kept only in the page session, and short-lived single-use preview receipts. Native batch plans allow at most 100 operations / 128 KiB and are **not atomic across files**; partial failure requires fresh status and preview, never blind retry. Manual export targets still require native import.

![Actual authenticated local preview before configuration write](docs/images/inspector-2026-12-29/agent-preview-light.png)

*Actual authenticated preview of a synthetic registration; the confirm checkbox is unchecked and no configuration write occurred. A manual group fragment is separately downloadable.*

### Configuration compatibility

Candidate: **24 configuration shapes**, not 24 verified signed-in models.

- **13 automatic named-group writers:** Codex, Claude Code, Claude Desktop, Cursor, Windsurf, Devin, Cline, Roo Code, native GitHub Copilot CLI, Gemini CLI, Qwen Code, Kiro, OpenCode V2.
- **11 manual named-group exports:** DeepSeek Harness, Hermes, OpenClaw, LangChain, Continue IDE, Continue CLI, OpenCode V1, Zed, Amp, LM Studio, legacy editor-managed VS Code. Continue can also be installed automatically for its ordinary private registration.

For example, `node dist/cli.js memory-group export research --target deepseek-harness` prints the extra group fragment. Download/merge only the named entry and retain private/other entries. DSH uses one stable `cortexdb-group-<slug>.cordis.yml` per group, each `--patch` argument passed once; replace the same file instead of appending a duplicate insert. Use UTF-8 output in PowerShell. Local manager can download new fragments containing necessary local paths; do not share them casually.

Native evidence spans seven clients, at different levels: Codex App Server 0.172.0-alpha.2, Claude Code 2.1.358, DSH 0.4.0-rc.1, Qwen Code 0.34.0, Gemini CLI 0.74.1, OpenCode V2 2.6.7 and Hermes 0.19.0 (ordinary MCP; **not** native named-group validation). Native config/registry/discovery, protocol calls, signed-in model calls and production stability are distinct evidence. See [compatibility checklist and exact test scopes](docs/agent-compatibility-checklist.md).

<details><summary>Ordinary/private client registration paths</summary>

These examples describe normal/private registration, with exact scope and detected paths depending on the client. Do not infer named-group automatic writing from this table.

| Agent | Config location | Format | Registration or export command |
|---|---|---|---|
| **Claude Code** | `~/.claude.json` or `$CLAUDE_CONFIG_DIR/.claude.json` | JSON | `cortexdb install --target claude-code` |
| **OpenAI Codex CLI** | `~/.codex/config.toml` or `$CODEX_HOME/config.toml` | TOML | `cortexdb install --target codex` |
| **Cursor** | `~/.cursor/mcp.json` | JSON | `cortexdb install --target cursor` |
| **Devin** | `%APPDATA%/devin/mcp_config.json` on Windows, `$XDG_CONFIG_HOME/devin/mcp_config.json` or `~/.config/devin/mcp_config.json` elsewhere | JSON | `cortexdb install --target devin` |
| **Windsurf** | `~/.codeium/windsurf/mcp_config.json` | JSON | `cortexdb install --target windsurf` |
| **Cline** | `~/.cline/data/settings/cline_mcp_settings.json` or existing legacy VS Code settings | JSON | `cortexdb install --target cline` |
| **Roo Code** | VS Code `globalStorage/rooveterinaryinc.roo-cline/settings/mcp_settings.json` | JSON | `cortexdb install --target roo-code` |
| **GitHub Copilot** | `~/.copilot/mcp-config.json` or `$COPILOT_HOME/mcp-config.json` | JSON | `cortexdb install --target copilot` |
| **Continue** | `.continue/mcpServers/cortexdb.json` in the current workspace | JSON | `cortexdb install --target continue --create` |
| **Claude Desktop** | `claude_desktop_config.json` (OS-specific, below) | JSON | `cortexdb install --target claude-desktop` |
| **Gemini CLI** | `~/.gemini/settings.json` | JSON | `cortexdb install --target gemini` |
| **Qwen Code** | `~/.qwen/settings.json` or `$QWEN_HOME/settings.json` | JSON | `cortexdb install --target qwen-code` |
| **Kiro IDE / CLI** | `~/.kiro/settings/mcp.json` (CLI V3 profile can override with `KIRO_HOME`) | JSON | `cortexdb install --target kiro` |
| **OpenCode V2** | existing native user config | JSON | `cortexdb install --target opencode` |
| **Hermes** | `~/.hermes/config.yaml` | YAML (exported JSON shape is valid YAML) | `cortexdb mcp-config --target hermes --core-tools` then merge the fragment |
| **DeepSeek Harness** | Standalone Cordis overlay, no profile overwrite | JSON (YAML-compatible) | `cortexdb mcp-config --target deepseek-harness --core-tools` then use `dsh web --patch` |
| **Other MCP clients** | client-specific | client-specific | `cortexdb mcp-config --target <profile>` |

</details>

## Inspector and platform limits

Use `cortexdb ui --port 4000` to select an alternate port. First startup builds the Inspector locally; later runs reuse the build. Historical screenshots below are actual synthetic-ledger captures from older development revisions, not new candidate evidence.

| Overview / graph | Context / history | Management |
|---|---|---|
| Activity heatmap, retrieval relations and redirects | Token counts, omissions, historical corrections and commits | Imports/exports, policies, candidate review, models, token usage, database status, candidate Agent group management |

![Actual memory relationship inspector](docs/images/inspector-2026-12-29/graph-light.png)

*Current graph view, showing a synthetic billing correction and connected prior facts. The invalidated predecessor remains inspectable; no model call was needed.*

<details><summary>Older validated Inspector captures (illustrative)</summary>

![Graph retrieval](screenshots/inspector-graph.png)
![Context compiler](screenshots/inspector-context.png)
![Archived benchmark panel](screenshots/inspector-benchmark.png)
![Guardrail verification](screenshots/verifier.png)

[Capture provenance](screenshots/README.md) · [Historical deep/light/mobile gallery](docs/inspector-ux-principles.md).

</details>

**Candidate Intel macOS (x64):** bundled ONNX Runtime does not support local neural embeddings; USearch HNSW uses exact scoped retrieval fallback there. The model panel distinguishes unsupported runtime from missing files and disables enabling neural retrieval. Lexical/graph retrieval, local token counting and named memory groups do not require ONNX. This is not a blanket platform or performance guarantee; consult actual CI and [platform scope](docs/agent-compatibility-checklist.md).

Token count is estimated by default; configure a matching local generation tokenizer via `CORTEXDB_TOKENIZER_PATH` for exact token counting of that compiler output, not the full external model prompt. [Local operations](docs/local-operations.md).

## Interfaces and evidence

**Code-candidate verification (2026-12-29, `acabc72`):** [CI](https://github.com/cndoin/CortexDB/actions/runs/52456986484), [exact installed workload](https://github.com/cndoin/CortexDB/pull/4#issuecomment-8175783505), [native-client fixture evidence](https://github.com/cndoin/CortexDB/pull/4#issuecomment-8175785958). The code candidate passed Linux x64/ARM64 (1,924 each), Windows and Intel macOS (1,917 each, seven explicit platform-specific skips, zero failures), 118 browser tests, and ten of eleven CI jobs at the recorded snapshot; Apple Silicon macOS had not received a runner. Docs and Python SDK passed separately. The 600-second independent installed workload performed 2,712 corrections and 2,785 exact replays with no unexpected errors and five databases passing integrity checks. No external model calls or production guarantees. These figures identify the tested code revision, not a rolling badge or later documentation-only commit.

- MCP advertises eight canonical tools (legacy aliases remain compatible); each named group has a separate core namespace.
- REST and SDK use the same core handlers: health plus eight tool routes. For authenticated HTTP and tenant/project roles use [project isolation](docs/project-isolation.md), not the named local group feature. SQLite is not a distributed database.
- Run `cortexdb serve --port 7399` for local REST or `cortexdb serve --openapi` for the generated spec.
- [Disposable correction/restart demonstration](examples/README.md) · [Installed package tests](docs/installed-agent-smoke.md) · [Development validation](DEVELOPMENT_STATUS.md).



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

## Development and contribution

```bash
npm run typecheck
npm test
npm run test:python
npm run e2e
```

[Technical whitepaper](WHITEPAPER.md) · [Architecture decisions](docs/decisions/README.md) · [Historical technical reference and negative results](TECHNICAL_REFERENCE.md) · [Chinese technical reference](TECHNICAL_REFERENCE.zh-CN.md) · [Benchmark JSON](BENCHMARK_RESULTS.json) · [Ablation data](ABLATION_RESULTS.json) · [Roadmap](ROADMAP.md) · [Changelog](CHANGELOG.md) · [Security](SECURITY.md) · [Contributing](CONTRIBUTING.md) · [Code of conduct](CODE_OF_CONDUCT.md) · [License](LICENSE).
