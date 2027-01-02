# CortexDB

[![Release](https://img.shields.io/badge/release-v2.2.0-19744c)](https://github.com/cndoin/CortexDB/releases/tag/v2.2.0)
[![CI](https://github.com/cndoin/CortexDB/actions/workflows/ci.yml/badge.svg)](https://github.com/cndoin/CortexDB/actions/workflows/ci.yml)
[![License](https://img.shields.io/badge/license-MIT-5856d6)](LICENSE)

**Local memory for your AI agents.** Keep each agent’s private notes separate, share selected work across projects, and take your conversations with you when you change computers.

**[Download for Windows x64](https://github.com/cndoin/CortexDB/releases/download/v2.2.0/CortexDB-Studio-2.2.0-windows-x64.zip)** · [Universal Studio 2.2.0](https://github.com/cndoin/CortexDB/releases/download/v2.2.0/CortexDB-Studio-2.2.0.zip) · [简体中文](README.zh-CN.md) · [First run](docs/quick-start.md) · [Move to another device](docs/device-migration.md) · [Release files and checksums](https://github.com/cndoin/CortexDB/releases/tag/v2.2.0)

![Studio with overlapping project spaces and member access controls](docs/images/studio/studio-en.png)

## Start with a sample

**Windows 10/11 x64** users can extract the [offline build](docs/windows-studio.md) and start at step 2. It includes Node.js and the built interface. Before upgrading, back up the library and use `Check Clients.cmd` to find registrations pointing at another installation.

1. For the universal build, install **Node.js 22+ and npm**. Extract the [Studio ZIP](https://github.com/cndoin/CortexDB/releases/download/v2.2.0/CortexDB-Studio-2.2.0.zip) to a permanent, writable folder. First launch installs pinned dependencies and builds the interface locally. It needs a network connection unless the packages are cached.
2. Open **Try Demo.cmd** on Windows or **Try Demo.command** on macOS. On Linux, run `npm run demo` in `runtime`. Demo data is isolated. When ready, open **Open Studio.cmd**, **Open Studio.command** or run `npm run studio`.
3. Keep the terminal open. Follow the printed local link if a tab does not open. Use **Connect locally** with the session code to manage other libraries and client profiles. Preview changes before you apply them, then restart affected clients. Press **Ctrl+C** to stop.

Studio runs in your browser. Pick English, 简体中文, 日本語, 한국어, Deutsch, Français, Español or Português. Inspector navigation and graph controls follow this choice. Some advanced diagnostics use English. The examples use synthetic conversations. Clients run the models and decide when to call memory tools.

## Which agent sees what?

| Space | MiniMax Code | DeepSeek Harness | Codex |
| --- | --- | --- | --- |
| Design | Read/write | Read/write | — |
| Engineering | — | Read-only | Read/write |

DeepSeek can read both spaces. MiniMax and Codex have no shared library here. To share a decision with all three, add them to the same space or copy selected lines. An agent with access to two projects can still repeat information between them. Review the permissions you give it.

In **Memory network**, create a space, select two or more agents and set each role. Saving a draft keeps it in this browser. Preview and confirm automatic registrations or merge the exported fragment for manual clients. Check the client's MCP tool list after restarting. Changes across multiple profiles can succeed independently. Refresh status before retrying.

Switch between **Plan**, matching configurations and checked connections. Run the sharing check to test readback, read-only enforcement and isolation in disposable libraries. Matched registrations are checked for tool discovery. Confirm calls in the restarted clients separately. [Client profiles and verification](docs/agent-group-management.zh-CN.md)

## Find a decision and keep its history

- Use **Ctrl+K** or **⌘K** to search open libraries by message, author, bookmark or date. Open the result in its original conversation.
- Correct a message now or schedule a replacement. Keep the original speaker, bookmark and version history. Return from Inspector to the draft you were writing.
- Pause retrieval to exclude ordinary memories from subsequent searches. Archive and Trash only organize the view. Review the affected records before permanent deletion.
- Compare a forwarded message to its source while both libraries are accessible. Confirm each update individually.

| Conversations | Moving to another computer |
| --- | --- |
| ![Search, edit, pin and archive conversations](docs/images/studio/studio-chats.png) | ![Select libraries to export](docs/images/studio/studio-transfer.png) |
| Import selected messages, bookmark a decision, archive a thread or restore it from Trash. | Export a password-protected `.cortexdb` file. Preview it on the new machine. Skip an occupied library or restore it under a new name. |

**Before upgrading**, back up existing stores and keep any encryption keys separately. Registrations and older databases stay where they are. Configuration changes do not move data. [Migration guide](docs/device-migration.md) covers encrypted stores, large libraries, standard JSON exchange and recovery.

## Install the CLI or SDK

```sh
npm install -g --ignore-scripts https://github.com/cndoin/CortexDB/releases/download/v2.2.0/cndoin-cortexdb-2.2.0.tgz
cortexdb --version
cortexdb studio --manage-agents
```

For single-library use run `cortexdb studio`. To inspect a Codex registration, start with `cortexdb install --target codex --isolated --dry-run`. Review the paths, remove `--dry-run` to apply, then run `cortexdb doctor --target codex --isolated`. Use `cortexdb init-rules` for project guidance. The ZIP also exposes the CLI in `runtime` via `npm run --silent cli -- --version` after first launch.

```sh
npm install --ignore-scripts https://github.com/cndoin/CortexDB/releases/download/v2.2.0/cndoin-cortexdb-2.2.0.tgz
```

### Private stores and project groups

| Store | Default path |
| --- | --- |
| Codex | `~/.cortexdb/agents/codex/memory.db` |
| Claude Code | `~/.cortexdb/agents/claude-code/memory.db` |
| Design | `~/.cortexdb/shared/design/memory.db` |
| Default library without a target | `~/.cortexdb/memory.db` |

Private defaults are per client type under your OS account. For separate accounts of the same client, select different explicit database paths. Use `--isolated` to ignore inherited database overrides. The ZIP uses absolute paths for registration, so keep its directory in place. Local management requires the session code. [Group management](docs/agent-group-management.zh-CN.md) · [Client evidence](docs/agent-compatibility-checklist.md) · [Validation](docs/experiments/release-2.2.0.zh-CN.md)

### Configuration compatibility

**33 configuration targets** include one generic MCP JSON option. The counts describe configuration support. Signed-in client testing is tracked separately.

- **15 automatic named-group writers:** WorkBuddy, Kimi Code, Codex, Claude Code, Claude Desktop, Cursor, Windsurf, Devin, Cline, Roo Code, native GitHub Copilot CLI, Gemini CLI, Qwen Code, Kiro, OpenCode V2.
- **18 manual named-group exports:** MiniMax Code, Pi (with adapter), ZCode, Antigravity, CodeBuddy, Qoder, generic MCP JSON, DeepSeek Harness, Hermes, OpenClaw, LangChain, Continue IDE, Continue CLI, OpenCode V1, Zed, Amp, LM Studio, legacy editor-managed VS Code. Continue can also be installed automatically for its ordinary private registration.

For example, `cortexdb memory-group export research --target deepseek-harness --access read-only` prints the extra group fragment. Download/merge only the named entry and retain private/other entries. DSH uses one stable `cortexdb-group-<slug>.cordis.yml` per group, each `--patch` argument passed once; replace the same file instead of appending a duplicate insert. Use UTF-8 output in PowerShell. Local manager can download new fragments containing necessary local paths; do not share them casually.

We exercised native Codex App Server and DeepSeek Harness tool calls on Windows. MiniMax Code approved and revoked its project registration. An independent MCP client tested that launcher. Signed-in model calls remain unverified. See the [compatibility checklist](docs/agent-compatibility-checklist.md) for versions and historical checks.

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

Choose **Inspector** in the Studio sidebar. With the CLI, `cortexdb ui --port 4000` opens Studio at `/studio` and serves the Inspector at `/` on the same local port. The two views share your theme and English or Chinese preference. First launch builds the interface locally.

![Inspector showing the current billing timeout, its superseded value and three related memories](docs/images/inspector/graph-en.png)

Follow a numbered card or use the connection list. In this example the old timeout points to the new one. Dashed outlines mark invalidated or archived records. Use the arrows above the map to retrace your steps. **Browse memory relationships** opens the inventory and exact ID lookup. **Search memories** jumps to retrieval and ranking.

| To investigate | Open |
| --- | --- |
| A changed answer | [Timeline](docs/images/inspector/timeline-zh.png) for validity or [Commits](docs/images/inspector/commits-zh.png) for a rollback preview |
| Missing context | [Context](docs/images/inspector/context-zh.png) for the budget and omissions or [Retrieval](docs/images/inspector/comparison-zh.png) to compare modes |
| A library or client | [Management](docs/images/inspector/sharing-zh.png) for access, import, export, policies, review, models, usage and storage |

[All Inspector views and controls](docs/inspector-ux-principles.md) · [Dark theme](docs/images/inspector/graph-dark.png) · [Mobile layout](docs/images/inspector/graph-mobile.png). These screenshots use synthetic records in the 2.2.0 production build. The ZIP demo uses a separate example in Chinese.

**Intel macOS (x64):** bundled ONNX Runtime does not support local neural embeddings; USearch HNSW uses exact scoped retrieval fallback there. The model panel distinguishes unsupported runtime from missing files and disables enabling neural retrieval. Lexical/graph retrieval, local token counting and named memory groups do not require ONNX. This is not a blanket platform or performance guarantee; consult actual CI and [platform scope](docs/agent-compatibility-checklist.md).

Token count is estimated by default; configure a matching local generation tokenizer via `CORTEXDB_TOKENIZER_PATH` for exact token counting of that compiler output, not the full external model prompt. [Local operations](docs/local-operations.md).

## Interfaces and evidence

For the 2.2.0 checks, see the [validation record](docs/experiments/release-2.2.0.zh-CN.md) and [Actions runs](https://github.com/cndoin/CortexDB/actions). [Earlier group workload](https://github.com/cndoin/CortexDB/pull/4#issuecomment-8175783505) and [client probes](https://github.com/cndoin/CortexDB/pull/4#issuecomment-8175785958) refer to their original revisions.

- MCP advertises eight canonical tools (legacy aliases remain compatible); each named group has a separate core namespace.
- REST and SDK use the same core handlers: health plus eight tool routes. For authenticated HTTP and tenant/project roles use [project isolation](docs/project-isolation.md), not the named local group feature. SQLite is not a distributed database.
- REST and MCP mutations wait up to 15 seconds for the SQLite writer. A structured `database_busy` rejection confirms that this attempt never started. After a lost response, verify the outcome. For a keyed memory write, replay the **same request ID and payload**. [Write recovery and stability tests](docs/runtime-stability-probe.md)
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
