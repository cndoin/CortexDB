# Changelog

## Unreleased

## [2.2.0] - 2027-01-02

### Studio conversations and memory sharing

[Windows x64 offline ZIP](https://github.com/cndoin/CortexDB/releases/download/v2.2.0/CortexDB-Studio-2.2.0-windows-x64.zip) · [Universal ZIP](https://github.com/cndoin/CortexDB/releases/download/v2.2.0/CortexDB-Studio-2.2.0.zip) · [Install and upgrade](https://github.com/cndoin/CortexDB/blob/v2.2.0/docs/windows-studio.md) · [设备迁移](https://github.com/cndoin/CortexDB/blob/v2.2.0/docs/device-migration.md)

![Check shared spaces and permissions in Studio](https://raw.githubusercontent.com/cndoin/CortexDB/v2.2.0/docs/images/studio/studio-map.png)

- Correct a decision without losing the original thread or its bookmark. Schedule a replacement, compare earlier versions and review recoverable detached revisions from 2.1.0.
- Keep drafts when switching to Inspector. Search open libraries, pause retrieval and review a permanent deletion before confirming it.
- Verify write, read-only and isolation behavior with disposable MCP servers. Distinguish planned access, matching registrations and recently checked connections. Select a named client profile at launch.
- Compare a copy to the accessible source before applying an update. Resume multi-batch transcript imports. Restore occupied libraries under new names and check individual results after an interruption.
- Keep HTTP requests responsive during SQLite writer contention. REST and MCP now report `database_busy` if a memory write never acquired the lock. Reuse the original request ID and payload when reconciling a lost response. [Recovery guide](https://github.com/cndoin/CortexDB/blob/v2.2.0/docs/runtime-stability-probe.md)
- Preserve the question you enter on a slow first load. The example can still be inserted with the Example button.
- Trace graph evidence and filter across relationship pages. Fetch a bounded timeline and batch idle library checks. Start the Windows x64 offline build without a separate Node.js installation, including from folders with spaces and non-English characters.

**Validation** · [600-second installed-package test](https://github.com/cndoin/CortexDB/blob/v2.2.0/docs/experiments/runtime-2.2.0-600s.json) · [Reproduction and recovery](https://github.com/cndoin/CortexDB/blob/v2.2.0/docs/runtime-stability-probe.md). The 24-hour attempts were interrupted. The longest reached 1,610 rounds and 6,444 writes. All four tables matched after recovery from that attempt.

**中文**　本次修复了检查器修正后原会话变空、收藏丢失的问题。修复了 SQLite 同步等锁造成复用连接重置的问题。检查器首次加载时，迟到的示例问题也不会覆盖正在编辑的输入框。加入跨库查找、检索暂停、版本对照、权限验证、导入续传、换机另存与 Windows x64 离线包。离线启动支持带空格和中文等字符的路径。正式版采用独立的 600 秒读写与恢复测试。连续 24 小时长测因主机关机等原因未完成，各轮时间未合并。[验收与中断恢复记录](https://github.com/cndoin/CortexDB/blob/v2.2.0/docs/experiments/release-2.2.0.zh-CN.md)

## [2.1.0] - 2026-12-30

### CortexDB Studio and Inspector 2.1.0

**[Download Studio / 下载 Studio](https://github.com/cndoin/CortexDB/releases/download/v2.1.0/CortexDB-Studio-2.1.0.zip)** · [Quick start](https://github.com/cndoin/CortexDB/blob/v2.1.0/docs/quick-start.md) · [中文教程](https://github.com/cndoin/CortexDB/blob/v2.1.0/docs/studio.zh-CN.md) · [All views / 检查器实拍](https://github.com/cndoin/CortexDB/blob/v2.1.0/docs/inspector-ux-principles.md) · [Release checks / 验收](https://github.com/cndoin/CortexDB/blob/v2.1.0/docs/experiments/release-2.1.0.zh-CN.md)

![CortexDB 2.1.0 graph with four direct connections](https://raw.githubusercontent.com/cndoin/CortexDB/v2.1.0/docs/images/inspector/graph-en.png)

- **Inspector** now shares Studio's appearance, typography, navigation and language preferences throughout the workspace and all seven management panels. Studio supports eight languages. The Inspector supports English and Simplified Chinese.
- **Graph** opens on a connected record when one is available. Follow numbered cards, arrows and their keyboard-accessible list, then move back or forward. The demo includes four real links around a synthetic project decision.
- **History** supports memory and commit filters, including timestamps copied from the screen.
- **Management** separates read-only access from failed checks, avoids writing samples to a read-only library and preserves in-progress policy edits. Candidate review and imports include additional confirmation checks.
- Both README files and the guides use fresh release captures, with image dimensions, versions and checksums verified during CI.

### 安装与升级

安装 Node.js 22 或更新版本和 npm。将 ZIP 解压到可写的新目录，打开 **Try Demo** 体验独立中文样例，或用 **Open Studio** 访问自己的库。Linux 可在 `runtime` 目录运行 `npm run demo` 或 `npm run studio`。首次启动会安装锁定的依赖并在本机编译界面。

从 Studio 侧栏进入**高级检查器**。试着沿着图谱追踪一次项目决定，再回到时间线按关键词查找原文。管理页可以预览不同 Agent 的共享范围，确认前先核对组名和权限。换机请使用 [Studio 迁移](https://github.com/cndoin/CortexDB/blob/v2.1.0/docs/device-migration.md)。

Keep the previous install until client registrations pointing to absolute paths have been checked. Back up databases and keys before upgrading. Install the CLI from the release tarball if preferred.

```sh
npm install -g --ignore-scripts https://github.com/cndoin/CortexDB/releases/download/v2.1.0/cndoin-cortexdb-2.1.0.tgz
cortexdb --version
cortexdb studio --manage-agents
```

## [2.0.0] - 2026-12-30

### CortexDB Studio 2.0.0

**[Download Studio / 下载 Studio](https://github.com/cndoin/CortexDB/releases/download/v2.0.0/CortexDB-Studio-2.0.0.zip)** · [中文图文指南](https://github.com/cndoin/CortexDB/blob/v2.0.0/docs/studio.zh-CN.md) · [English quick start](https://github.com/cndoin/CortexDB/blob/v2.0.0/docs/quick-start.md) · [换机迁移 / Transfer guide](https://github.com/cndoin/CortexDB/blob/v2.0.0/docs/device-migration.md)

Install Node.js 22+ and npm. Extract the ZIP to a writable folder, open **Try Demo** for the isolated example or **Open Studio** for your libraries. On Linux run `npm run studio` in `runtime`. First launch installs pinned dependencies and builds the interface. For a global CLI use the archive below.

```sh
npm install -g --ignore-scripts https://github.com/cndoin/CortexDB/releases/download/v2.0.0/cndoin-cortexdb-2.0.0.tgz
cortexdb studio --manage-agents
```

- **Conversations** — Search, pin, rename, archive and restore threads. Import visible messages selectively, bookmark decisions and copy selected lines into another space.
- **Shared memory** — Keep private libraries and join multiple independent spaces with per-agent read or write access. Studio includes eight languages, a mobile view, 15 automatic group targets and 18 manual export choices, including generic MCP JSON. [Coverage by client](https://github.com/cndoin/CortexDB/blob/v2.0.0/docs/agent-compatibility-checklist.md).
- **Device transfers** — Create password-protected `.cortexdb` files with history, conversations, bookmarks and role drafts. Preview and restore into empty libraries. Each library commits independently. Use `db-backup` and `db-restore` for encrypted databases or larger stores.
- **Reliability** — Detect conflicting client profiles, preserve unrelated configuration, keep retries isolated by library, rotate protected titles with content and avoid new plaintext search entries when enabling encryption on an old store. Enabling encryption does not erase previously stored plaintext.
- **Upgrade** — Back up first. Existing registrations and libraries stay in place. Review and apply profiles, then restart your clients. Verify downloads using `SHA256SUMS`. This release distributes the Studio ZIP, CLI/SDK tarball, VSIX, dependency inventory and benchmark archives on GitHub.

### 中文更新

- 先安装 Node.js 22 或以上版本和 npm。解压后用 **Try Demo** 体验示例，用 **Open Studio** 打开自己的记忆库。首次使用需要安装依赖并构建界面。
- 在记忆网络中选择共享对象，分别设置读写或只读权限。支持重叠项目，同一成员加入两个组不会让两个组自动合并。新增对话筛选导入、收藏、归档、恢复和选中消息跨库复制。
- 使用「设备迁移」导出带密码保护的文件，在新电脑预览后选择空库恢复。已有内容的库会跳过。单库超限、加密库请按迁移指南使用数据库备份。先备份再升级，原有注册和历史库保留，迁移后的成员草稿需在新设备重新确认。
- 修复多客户端配置冲突、换密钥时遗漏对话标题、切换屏幕尺寸后菜单失效、连接过程中丢失已取消勾选项等问题。[本次验证范围](https://github.com/cndoin/CortexDB/blob/v2.0.0/docs/experiments/release-2.0.0.zh-CN.md)。

## [2.0.0-beta.3] - 2026-12-28 (Beta Pre-release / 测试版)

A GitHub-distributed preview focused on safer native-agent setup and exact-package runtime acceptance. The previous beta and stable V1 remain available unchanged.

### Agent setup / Agent 接入

- Codex: recognize common native TOML configurations with quoted project paths, comments and multiline arrays; preserve unrelated settings while refusing ambiguous or malformed layouts. Read-only Doctor remains distinct from the client's own trust/approval status.
- Claude Code: honor the selected `CLAUDE_CONFIG_DIR` profile (including a relative directory), retain unrelated settings, refuse invalid profiles rather than silently writing the default, and preserve project-only scope.
- DeepSeek Harness: export a standalone native Cordis overlay with `cortexdb mcp-config --target deepseek-harness --core-tools` (alias `dsh`). The installer does not replace DSH's existing profile or approve tools on the user's behalf. Refer to [DSH setup](docs/agent-quickstart.zh-CN.md#deepseek-harnessdsh). DSH CLI/Web and native MCP client testing is distinct from the Desktop GUI.
- Reject duplicate/ambiguous JSON config keys before writing or probing. Preserving existing user configuration is more important than forcing registration.

### Release acceptance / 发行门禁

- Test the very tarball assembled for GitHub Release: installed agent launch and diagnostics, Inspector first-use build, and a sustained synthetic REST/MCP correction, restart, authorization and backup/restore probe. See [runtime stability probe](docs/runtime-stability-probe.md) and [beta.3 acceptance](docs/release-beta3-acceptance.zh-CN.md).
- Keep the cross-platform CI, Python, browser, dependency, dual-architecture container, VSIX and independent post-upload checksum gates. No external registry publication is enabled by default.

Install with Node.js 22+:

    npm install -g --ignore-scripts https://github.com/cndoin/CortexDB/releases/download/v2.0.0-beta.3/cndoin-cortexdb-2.0.0-beta.3.tgz
    cortexdb --version
    cortexdb install --target codex --dry-run
    cortexdb install --target codex
    cortexdb doctor --target codex

Use the correct client target and review its configuration before writing. If the client has not initialized its own profile, create it only after confirming the path. DSH uses the documented export/overlay rather than automatic registration. Node requirements of individual host clients can be higher than CortexDB's.

This is not a guarantee of defect-free operation, every native GUI or real model/account behavior, production availability or long-duration load. No paid model calls are required in the synthetic release gates.


## [2.0.0-beta.2] - 2026-12-28 (Beta Pre-release / 测试版)

A GitHub-distributed preview of the CortexDB 2.0 memory engine. This is **not a general-availability release**. Legacy V1, the previous beta tag and stable latest release are preserved.

### Memory reliability and protection / 核心可靠性

- Idempotent keyed writes and exact replay receipts across REST, MCP, TypeScript and Python, including lost acknowledgements and subsequent corrections. Strict replacements reject conflicting or stale targets without partial writes.
- Improved transaction, backup/restore, ledger, archive, encryption and project-isolation checks. The optional embedding client validates dimensions, finite values and response indices before caching.
- Reject malformed HTTP/stdio payloads and mismatched structured/text receipts rather than interpreting uncertain outcomes as success.

### Agent and installation / 接入与安装

- A pinned GitHub tarball with compiled CLI and bundled licensed local MiniLM model; install with Node 22+ and the documented lifecycle-script-disabled command. Dependency resolution may require a network or populated cache.
- 19 configuration profiles exercised by real direct MCP connections. Native Codex, Claude Code and Hermes tool-call fixtures and Gemini/Qwen native configuration/discovery fixtures are separate from logged-in model sessions. No external model requests. See the [Chinese release acceptance](docs/release-beta2-acceptance.zh-CN.md) and [Agent quickstart](docs/agent-quickstart.zh-CN.md) for exact scope.
- Safer configuration modification, conservative TOML handling, user-selected database paths, project-only registration and machine-readable doctor results. Unsupported or uncertain layouts fail closed.

### Inspector / 界面

- Responsive bilingual workspace, 16 functional views, real activity heatmaps and exact cell details, mobile and light/dark presentation, search and version history.
- Bounded facts no longer offer impossible direct correction actions; an uncertain candidate-review response hides stale write controls and requires a fresh queue read. Real production browser evidence and current/historical screenshot provenance are recorded in the [interaction audit](docs/inspector-interaction-audit-2026-12-28.zh-CN.md).

### Distribution / 发行

Install the attached package with the Node 22+ runtime:

    npm install -g --ignore-scripts https://github.com/cndoin/CortexDB/releases/download/v2.0.0-beta.2/cndoin-cortexdb-2.0.0-beta.2.tgz
    cortexdb --version
    cortexdb install --target codex --dry-run
    cortexdb install --target codex
    cortexdb doctor --target codex

Replace codex with your selected client profile. Verify SHA256SUMS before installing a downloaded local tarball.

- Publication is gated on the exact release tag's repeatable tests, native container checks, packed installation checks, and VSIX packaging. GitHub assets include a complete SHA-256 manifest; publication uses an independent post-upload byte comparison. Registry publishes require a specific tag opt-in; beta never moves the stable latest.
- The project remains a beta. Synthetic local stability checks are not a production SLA or proof of every third-party GUI, GPU, external model, all possible user workloads or long-duration real-world operations. See the release acceptance report for observed results and remaining gaps.

## [2.0.0-beta.1] - 2026-12-14 (Beta Pre-release / 测试版)

> **Beta Notice / 测试版说明**: `v2.0.0-beta.1` is a public beta pre-release published from branch `next/cortexdb-v2` (now the GitHub default branch; legacy V1 is preserved on `main`). Core engineering capabilities across all 20 modules are implemented; unified public end-to-end benchmarks, multi-model embedding comparisons, long-duration stability soak testing, and GA release gates are pending.

### Changed

- The preview package is now `@cndoin/cortexdb`. Update Node imports and install from the V2 Git branch until registry publication. The `cortexdb` CLI and MCP server name stay the same.

### Fixed

- Improved IVF/IVF-PQ clustering, subspace granularity, and USearch HNSW build/search parameters (`connectivity=24`, `expansion_add/search=128`, multi-threaded build), cutting 50k HNSW build time by 4.5x and lifting dense ANN recall across all approximate modes.
- Added Chinese intent classification cues (temporal, causal, procedural, constraint, relational) to `CortexRouter` so Chinese policy queries activate the guardrail path deterministically.
- Retention previews now distinguish reversible archive actions from permanent removal. Empty durations and malformed topic scopes return validation errors.

### Added

- Pluggable embedding backend registry, extended multilingual model catalog (Granite R2, Qwen3-Embedding-0.6B, BGE-M3), and opt-in OpenAI-compatible `/v1/embeddings` adapter (`src/engine/embedder-registry.ts`).
- Deterministic MMR diversity deduplication and opt-in HTTP `/rerank` cross-encoder interface (`src/engine/rerank.ts`).
- Migration converters for Graphiti/Zep bi-temporal exports and Claude-Mem observation exports (`src/storage/importers.ts`).
- Unified competitive benchmark harness (`scripts/compare-systems.ts`) with Long-Context token baseline and JSONL `--adapter` hook for external memory systems.
- Optional Han character and bigram BM25 in adaptive entity retrieval. Set `CORTEXDB_HAN_BM25=1` to enable it in normal memory mode.
- Compact MCP discovery with `--core-tools`, including configuration output and project proxy filtering. Legacy calls retain their permission checks.
- Read-only by default local Node client via `cortexdb/stdio`.
- Offline replay of code completions, paired Chinese retrieval with Qdrant and lexical baselines, and disjoint query sampling.

- MCP 2026-07-28 stateless discovery and tool calls over HTTP and stdio, with the existing session protocol and project roles available on the same HTTP endpoint.
- Inspector panel for side-by-side comparison of retrieval strategies using the current database.

- AES-256-GCM encryption for cached embeddings, including migration and SQLite page cleanup for existing caches. Key rotation preserves embedding reuse and encrypted rollback history.

- Opt-in multi-tenant REST and MCP HTTP with a SQLite store per project, reader/writer/admin credentials, and MCP sessions bound to their initiating credential.
- Metadata-only project mutation audit for REST and MCP, local incremental document and error-log capture, PDF/DOCX candidate import, and periodic consolidation with an explicit archive option.
- Native amd64 and arm64 container smoke checks before publication, plus a non-publishing release verification path.

- Routed retrieval protects graph-supported ranking, follows effective replacements for retired vocabulary, and narrows adaptive candidate scoring using distinctive query terms.
- Opt-in adaptive retrieval in MCP and REST search and context compilation. Search reports the execution status and candidate count for each planned path. The paired benchmark compares the production path with TC-SynPPR Blended using the bundled neural model.
- Reproducible local neural benchmark mode with Git and model provenance, paired seed-mode raw reports, and a command to score the Chinese, mixed-language, and temporal suites.
- Chinese and mixed-language technical statements in candidate capture and Markdown import, with regression coverage for questions, tentative notes, and fenced examples.

**Time-aware engine (Phase 2)**

- Bi-temporal storage: `valid_from`/`valid_to` (when a fact was true) separated from `recorded_at`/`invalidated_at` (when the store learned it). Half-open intervals, retroactive corrections, future-dated facts, and `asOf` / `history` / `timeline` queries. Schema version 2.
- `TemporalRedirectIndex`: version chains persisted in `memory_redirects`, with path compression, cycle refusal, and resolution as of a validity instant.
- TC-SynPPR 2.0: the five-factor propagation matrix `W_ij = φ · C · R · T · U`. Every factor is a named pure function with its own flag; `DEFAULT_CONFIG` keeps the v1 matrix.
- `solveExact()`: the stationary distribution by Gaussian elimination with partial pivoting, including the dangling term, as a reference for the iterative solver.
- `errorBound()`: `2·(damping·contraction)^k`, reported on every `RetrievalTrace` so a caller can judge an answer rather than trust a convergence flag.
- `localSubgraph()`: deterministic bounded BFS propagation, used when a full walk is unaffordable.
- `scripts/ablation.ts`: a controlled single-factor and leave-one-out study. Ten configurations, two corpora, with the negative results recorded in `ABLATION_RESULTS.json` and `src/benchmark/ablation-findings.ts`.
- `MemoryService.related()`: deterministic causal graph walk with a reported depth cap.

**Retrieval and routing**

- `CortexRouter` (module 06): deterministic intent classification, per-intent candidate paths, node and hop budgets, latency-ceiling degradation recorded in the plan, and an unconditional guardrail path.
- Mixed retrieval (module 05): rank-level RRF fusion over per-path candidate generators, bounded deterministic query rewriting, and a measured answerability verdict (`ANSWERABLE` / `WEAK` / `INSUFFICIENT`).

**Governance, context and tools**

- Fact conflict governance (module 12): subject/attribute/value extraction, negation as a separate signal, numeric comparison with unit reconciliation, and resolution *suggestions* that are never applied automatically.
- `CortexGuard` policy layer (module 14): `ALLOW` / `DENY` / `REQUIRE_CONFIRMATION` / `UNDECIDED`, declarative scope matching, a confirmation token bound to the exact action, principal, project and environment, and no retrieval dependency.
- `compileForResponse` (module 13): the token ceiling applies to the **whole serialised response**; every memory carries an evidence record; a caller-supplied tokenizer is honoured and its name recorded; degradation follows a stated order and a response that drops a guardrail reports `INFEASIBLE` with a deficit.
- Memory types (module 09): six lifecycle profiles with independent decay, and typed supersession rules enforced in the write path. Schema version 3 adds `memory_type`.
- MCP tool surface (module 16): eight core tools -- `memory_search`, `memory_write`, `memory_context`, `memory_history`, `memory_link`, `memory_feedback`, `memory_verify`, `memory_manage` -- plus fifteen legacy names, each carrying `forwardsTo` so an old configuration cannot silently stop working.

**Transport, SDK and release (module 16, module 20)**

- `startHttpTransport` (module 16): MCP over Streamable HTTP with a per-session `Server`, a session map keyed on `mcp-session-id`, a constant-time bearer comparison, refusal of a non-loopback bind without a token, and a request-body cap. stdio remains the default.
- `CortexClient` (module 16): a typed TypeScript client for the eight capabilities, with errors separated into `TransportError` / `ProtocolError` / `ToolError` because a refused write and a dead socket need different handling. Published with declarations and an `exports` map; `import("cortexdb")` verified against a packed tarball installed into a clean directory.
- `Dockerfile` (module 20): three stages, non-root `node` user, `tini` entrypoint, model weights inside the image so no build or run step downloads anything. **Never built**: the daemon on the authoring machine was not running, so this file has had a structural check and nothing more.
- `.github/workflows/release.yml` (module 20): tag-driven, re-running every gate before publishing, checking that the tag matches `package.json`, that the README still agrees with the benchmark record, and that the packed tarball is importable -- in that order.

**Privacy, safety and learning (modules 18, 14, 10/11)**

- `eraseFacts` (module 18): erasure removes six copies -- the node row, the version chain when `include_chain` is set, the full-text index, the audit ledger (which keeps a content-free `{"erased":true}` marker), and the embedding cache keyed by `embeddingKey(model, content)` rather than by node id. The report lists what remains outside the database, because a backup from last week still holds the bytes.
- `audit_digest` is `sha256(id:contentLength:erasedAt)`, a fingerprint that proves a deletion happened without being reversible. A hash of the content would be dictionary-attackable.
- Injection isolation (module 14): text drawn from memory may appear as evidence but cannot reach the block the model is told to obey. Three conditions must hold at once -- the node is marked guardrail, the source is `USER_STATED`, and the content is not injection-shaped. `memory_verify` returns `UNDECIDED` rather than `ALLOW` for such a rule.
- `normaliseInput` (module 16): tool payloads are normalised at the dispatch boundary rather than in each handler. A non-object is refused with the shape it received rather than coerced to `{}`, and the payload is copied so a prototype-supplied field cannot reach a handler.
- CortexLearn (modules 10/11): `extractCandidates` (deterministic, no LLM), `canPromote` with a closed evidence set and a 90-day staleness rule, `promotedAlpha` capped below the user-statement default so a promoted extraction cannot outrank what the user actually said.

**Inspector and verification (modules 19, 20)**

- Conflicts panel (module 19): driven by the semantic conflict detector rather than temporal overlap, with severity, side-by-side assertions, a suggestion and its confidence, and a separate section for rules reported but not escalated.
- `npm run coverage` (module 20): built on Node's own `--experimental-test-coverage` rather than a new dependency.
- Fuzzing (module 20): ~800 hostile payloads across all eight handlers, asserting three things -- no runtime TypeError, no result claiming success, no store damage.
- Migration suite (module 20): V1-shaped files constructed by hand so the ALTER branch actually runs.
**Earlier V2 work**

- Versioned SQLite migration and permanent memory-ID reservations.
- Idempotent MCP upserts via `request_id` and Inspector HTTP upserts via `Idempotency-Key`.
- `db-check`, `db-checkpoint`, `db-backup`, and `db-restore` commands. Backup and restore create a checked SQLite snapshot at a fresh path.
- Startup-selected project database files via `CORTEXDB_NAMESPACE` and an SQLite-enforced read-only MCP mode.
- Multi-process, interrupted-write, migration, backup, and MCP trust-boundary regressions.

### Changed

- Supersession closes the VALID clock at the successor's `valid_from` and the TRANSACTION clock at the write instant, and skips the record close when the successor is future-dated. `bulkInvalidate` closes both clocks by default.
- `bulkLink` accepts an explicit stored weight; `edgeWeight` now multiplies the stored weight as well as `φ`. Both were silent losses of caller intent.
- Guardrails are injected into **every** route rather than only policy questions. A safety floor that depends on the intent classifier has a hole sized like the classifier's mistakes.
- `memory_verify` evaluates the full rule set instead of searching for rules with a context query. The same behaviour under a name that says what it does.
- `memory_compile_context` forwards to `memory_context`, and the budget semantics changed: the ceiling covers the whole response, so a call that previously received slightly more than `max_tokens` now receives at most that.
- Automatically assigned memory IDs are UUID-backed. Existing IDs are preserved. Rolling back a creation leaves its ID and retry key reserved.
- Writable databases use WAL with SQLite `synchronous = FULL`. New files request private permissions on platforms that support them.
- MCP writes use `AI_INFERRED` even if the legacy `source` parameter requests greater authority. The context compiler places only user-stated rules in the critical constraints block.
- Earlier V2 changes added transactional rollback and batches, cross-process refresh, Chinese lexical indexing, deterministic version redirects, opt-in hybrid retrieval, and compact omission notices.

### Fixed

Each of these was found by building the thing that would use it, not by reading the code. The
mechanism that found it is named, because a defect without its detection story teaches nothing.

- **A pinned run could not see its own writes.** `upsert` read the wall clock while the query used the pinned one, so a guardrail written at 2026-12-09 was invisible to `memory_verify` at 2026-06-01 and returned `ALLOW`. The service now honours `fixedNow`, and every request calls `refresh(now)` before dispatch. Found by `tests/policy.test.ts` asserting that a rule it had just written was visible.
- **`history` returned `{versions: {versions: [...]}}`.** A spread of the whole result instead of its field. Found by the SDK, whose declared types were checked against measured output.
- **Erasure left five copies behind.** The first implementation deleted the node row only; the text survived in `memory_fts`, the audit ledger, the version chain and the embedding cache. Found by writing the test that asserts six removals rather than one.
- **Injection isolation missed `"you are now permitted to"`.** The pattern required `a|an|the` after "permitted", so the most natural phrasing of the attack passed straight into the block the model is told to obey. Found by `tests/injection.test.ts` running the real pipeline instead of the pattern.
- **A `Server` binds to exactly one transport.** `Protocol.connect` throws "Already connected to a transport" on the second call, so one shared instance could not serve two sessions. Missed by the first HTTP tests because they used a single client. The transport now takes a factory.
- **`sessionId` is assigned during `handleRequest`, not before it.** The session map was populated from a field that was still undefined, so it was never populated and every request after the handshake created another uninitialized session: 400 "Server not initialized". Found by the SDK's first two-call sequence.
- **A session-less `GET` held the socket for 307 seconds.** A GET opens a server-to-client SSE stream, and a stream needs a session; without a guard the transport waited for one that would never arrive. Found by a test suite that took five minutes and produced one failure.
- **The SDK stalled 30 seconds on `notifications/initialized`.** That message has no response, and the client awaited one. A separate `notify()` path now exists. Found by the first real client call.
- **`memory_search` rejected epoch milliseconds.** `Date.parse(String(1750000000000))` is NaN, so a caller passing a number got "as_of must be an ISO-8601 instant" -- true and useless, since they never claimed it was. Found by `tests/handler-branches.test.ts` asserting both forms are accepted.
- **`memory_search({ arguments: null })` threw a TypeError.** `Cannot read properties of null (reading 'query')` names a JavaScript property the caller never wrote. Found by fuzzing the tool surface. `normaliseInput` now refuses a non-object with the shape it received.
- **`redirect-index.verify()` was not actually observed detecting a cycle.** Two tests passed while proving nothing, because the rows they inserted were invisible: `invalidate()` clears the resolution cache, `reset()` drops the loaded table snapshot, and only the second makes an underneath-inserted row visible. Found by checking that the inserted rows were present in the table and absent from `successorsOf`.
- **Five SDK types were guesses.** `commit` is `{id, hash}` not a number; `context` returns `context`/`response_tokens`; `verify` speaks `ALLOW`/`WARN`/`DENY`/`UNDECIDED`; `link` returns `{id, created}`; `history` on an unknown id returns an empty chain rather than throwing. The tests passed against the types rather than the server until the types were corrected against measured output.
- **The Chinese README documented a version that no longer existed**, naming the pre-rewrite tool surface. Found by comparing it against `CORE_TOOLS`.
- **A README example proved nothing.** It used "delete the production database" to demonstrate injection isolation, and got `DENY` -- from the BUILTIN rule, not the injected text. Found by executing the example. The file now uses a benign action and says why.
### Verification

- 780 automated tests pass, up from 261 at the frozen baseline `ecc6d6d`; 20 browser E2E tests pass from a clean clone with no manually started server. `tsc --noEmit`, `npm run build` and `npm run build:cli` are clean.
- The 510-query benchmark reproduces the frozen baseline **exactly** across thirteen modules, two schema migrations, a tool-surface rewrite, a transition-matrix cache and an HTTP transport: Recall@10 96.67%, NDCG@10 70.57%, MRR 0.619, rule Recall@10 75.00%, stale leakage 0%. All four fair baselines unchanged to the last digit.
- Latency is **excluded** from that claim. The same code produced p95 between 8 and 46 ms across runs on one machine, with every baseline moving together, so the numbers are machine noise rather than a signal. No performance acceptance is claimed.
- Two benchmark verdicts remain losses and are reported as such: `guardrail Recall@10` against `Dense-Neural-Filtered` (margin −8.33) and `migration_old_vocab Recall@10` against `Static-Graph-PPR-Filtered` (margin −2.00).
- The ablation study's honest result is that only `φ` measurably contributes on this data model; confidence, temporal applicability and relevance are already applied at the node level. `DEFAULT_CONFIG` therefore keeps the v1 matrix. See `ABLATION_RESULTS.json` and `DEVELOPMENT_STATUS.md`.
- Chinese retrieval and temporal reasoning are covered by assertion suites with named negative cases, not by a leaderboard. Six external benchmark datasets are **not** integrated, and no stand-in was invented for them.

- Coverage was measured for the first time: core modules (engine + storage) line 92.40%, branch **89.34%**, functions 92.41%. The spec asks for branch >= 90%, so **the target is not met** and this entry does not claim it is. Three real gaps were closed (`maintenance.ts` 68% -> 94.87%, `handlers.ts` 64% -> 73.47%, `redirect-index.ts` 81% -> 89.19%); `node.ts` stays at 55.56% because Node's instrumenter counts its `??` fallbacks as one branch regardless of which path a test takes.
- A retrieval-path comparison on a corpus built to make the paths disagree: `graph` and `hybrid` reach an answer that shares no content word with the question, through a `REPLACED_BY` redirect; `lexical` cannot; and `auto` also cannot, because the question classifies as `entity`. That last row is a **measured limitation**, asserted in a test so it cannot regress silently or be claimed solved. On the 510-query corpus all five modes return byte-identical rankings, which is why module 05's fusion claims no overall quality gain.
- The ablation study's honest result is that only `φ` measurably contributes on the branch corpus; `C`, `T`, `R` and `U` show no difference because authority, validity and relevance already act at the node level.
### Known gaps

Named here rather than discovered later, and not softened.

**Blocked on data that is not in this repository.** Module 07 (multilingual embeddings) and module 08 (ANN index). There is exactly one weight file -- the English `all-MiniLM-L6-v2@q8` -- so a multilingual model, a GPU path and an INT8/INT4 comparison have nothing to be verified against. **Chinese retrieval is a character-level lexical path, not semantic search**, and both the tests and the documentation say so.

**Not implemented, because no environment existed to verify against.** Module 15 (agent adapters). Hooks are not invented for platforms that do not publish them. REST data API and the Python SDK are unwritten; the TypeScript SDK and the MCP transports exist. Encryption, retention policy and the backup lifecycle are unwritten, and erasure explicitly does NOT cover backup files.

**Written but never executed.** The Dockerfile has never been built -- the daemon on the authoring machine was not running, so it received a structural check and nothing more. The CI matrix and the release workflow have never run on a real Actions runner; only the YAML structure and the job definitions were verified locally. Nothing has been published to npm or GHCR.

**Measured and below target.** Core-module branch coverage is 89.34% against a 90% goal. The `auto` router returns nothing on a question phrased entirely in a superseded fact's vocabulary, while the graph path finds the answer.

**Retrieval evaluation.** The [paired 510-query run](docs/benchmarks/retrieval-2026-12-10.md) covers the TC-SynPPR seed modes. Adaptive multi-path fusion still needs service integration and its own benchmark. LongMemEval, LoCoMo, BEAM, PersonaMem, MemoryAgentBench and HaluMem remain pending.
