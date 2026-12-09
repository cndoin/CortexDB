# Changelog

## Unreleased (next/cortexdb-v2)

### Added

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
- MCP tool surface (module 16): eight core tools (`memory_record`, `memory_recall`, `memory_related`, `memory_timeline`, `memory_conflicts`, `memory_check_action`, `memory_history`, `memory_stats`), three maintenance tools, and five legacy names that forward to a core tool rather than duplicating behaviour.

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
- `memory_check_action` evaluates the full rule set instead of searching for rules with a context query.
- `memory_compile_context` is now a deprecated alias of `memory_recall`, and the budget semantics changed: the ceiling covers the whole response, so a call that previously received slightly more than `max_tokens` now receives at most that.
- Automatically assigned memory IDs are UUID-backed. Existing IDs are preserved. Rolling back a creation leaves its ID and retry key reserved.
- Writable databases use WAL with SQLite `synchronous = FULL`. New files request private permissions on platforms that support them.
- MCP writes use `AI_INFERRED` even if the legacy `source` parameter requests greater authority. The context compiler places only user-stated rules in the critical constraints block.
- Earlier V2 changes added transactional rollback and batches, cross-process refresh, Chinese lexical indexing, deterministic version redirects, opt-in hybrid retrieval, and compact omission notices.

### Verification

- 674 automated tests pass, up from 261 at the frozen baseline `ecc6d6d`; 17 browser E2E tests pass from a clean clone with no manually started server.
- The 510-query benchmark reproduces the frozen baseline **exactly** across thirteen modules, two schema migrations and a tool-surface rewrite: Recall@10 96.67%, NDCG@10 70.57%, MRR 0.619, rule Recall@10 75.00%, stale leakage 0%. All four fair baselines unchanged to the last digit.
- Latency is **excluded** from that claim. The same code produced p95 between 12 and 46 ms across runs on one machine, with every baseline moving together, so the numbers are machine noise rather than a signal. No performance acceptance is claimed.
- Two benchmark verdicts remain losses and are reported as such: `guardrail Recall@10` against `Dense-Neural-Filtered` (margin −8.33) and `migration_old_vocab Recall@10` against `Static-Graph-PPR-Filtered` (margin −2.00).
- The ablation study's honest result is that only `φ` measurably contributes on this data model; confidence, temporal applicability and relevance are already applied at the node level. `DEFAULT_CONFIG` therefore keeps the v1 matrix. See `ABLATION_RESULTS.json` and `DEVELOPMENT_STATUS.md`.
- Chinese retrieval and temporal reasoning are covered by assertion suites with named negative cases, not by a leaderboard. Six external benchmark datasets are **not** integrated, and no stand-in was invented for them.

### Known gaps

Named here rather than discovered later. Modules 07 (multilingual embeddings) and 08 (ANN index) are blocked on data that is not in this repository. Module 15 (agent adapters) is not implemented because no target platform was available to verify against. REST/Streamable HTTP/SDK transports, encryption and retention policy, the Inspector timeline/conflict/policy panels, and the npm/Release/Docker artefacts are not done. The CI matrix is written but has never executed on a real Actions runner. Module 05's fusion is unit-tested but has no head-to-head comparison on the 510 queries, so no quality improvement is claimed for it.