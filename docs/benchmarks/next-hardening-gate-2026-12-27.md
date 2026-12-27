# Core hardening candidate acceptance gate · 2026-12-27

Baseline: local `c8d0a53aa752cb5dc3aff81a512ebe21e4215b0c` (corresponding checked remote baseline `6cac2394`). Independent checkout, no product/default configuration edits. The earlier reported gate is Node 1769, Python 52 and browser E2E 100. These counts are pre-existing acceptance thresholds, not new tests claimed by this document.

## Non-regression gate

- Build exactly the source revision under test; record source SHA, CLI and browser build provenance. Run full Node tests, Python SDK tests, and browser E2E, retaining each run's count, failures and skips. Do not reduce the baseline 1769/52/100 coverage, silently omit failed or newly skipped tests, or treat a later rerun as erasure of a first failure. Added coverage and platform-specific skips must be separately documented. Typecheck, packaging and documentation checks remain separate gates.
- Run actual two-process CLI + Python REST correction, cross-process request replay, current/historical exact-ID, credential isolation, concurrent strict and review conflicts, process termination/recovery, backup/restore and malformed-response tests. Assertions over commit counts/IDs are stronger than just HTTP success. Benchmark speed or model quality is not inferred from operational probes.
- Any new feature must preserve the old safe default and explicit failure semantics. Unconfirmed/unknown outcomes, insufficient evidence, authorization refusals, and failed restoration must never be presented as success. No production data or external service is used by the synthetic harness.
- Evaluate new candidate changes at their own immutable SHA; results from earlier tested snapshots are useful historical evidence but cannot be relabeled as final candidate evidence.

## New mixed lifecycle gate

```sh
npm run build:cli
python examples/mixed-lifecycle-probe.py --rounds 6 --markers 8
```

The new compound probe uses two concurrent actual CLI REST processes and three separate project-scoped SQLite stores. Two projects allow direct writes; a third requires review. Each direct project reuses the same eight marker/request-key namespaces while storing distinct authorized content. Every correction changes topic, retains history, explicitly replaces one live predecessor and returns a strict receipt. Reads verify the current ID in the new topic, the old topic is currently empty, an earlier effective-time lookup returns the old ID, and another scope never sees private content. The second service is normally reopened while the first remains active, one writer credential is atomically rotated, and role/scope/candidate restrictions are explicitly checked.

Three deliberately abnormal responses exercise actual already-committed writes: a local synthetic proxy forwards the real authorized request to the actual loopback service, receives its successful receipt, then returns truncated JSON, a missing commit field, or a wrong replacement outcome. The SDK must classify each as an unknown outcome (status 0). A direct same-key retry must return the exact upstream receipt without an extra commit. The proxy never accesses any external host or emits tokens.

At three points an active project is backed up during the correction stream. Actual before/after commit brackets are checked, the snapshots are restored to separate SQLite files, repeated overwrite attempts are refused, only authorized source-project content exists, and exact snapshot current/historical ID/receipt queries do not alter the restored commit counts. The probe verifies the source and restored SQLite checks and audits contain no test token or fact text.

### Measured baseline, c8d0a53

First run, actual compiled CLI and Python SDK, 15.848s synthetic local Linux workload. No failure/rerun.

- 96 strict corrections (six rounds × eight markers × two direct projects), 102 current reads (including review), 96 exact historical reads, 96 old-topic empty checks, 96 cross-scope reads, 131 exact replays.
- Six stale-predecessor HTTP 409, six mismatched keyed input HTTP 400, 15 additional permission/opposite-review refusals, three actual ambiguous acknowledgements correctly classified as status 0 and recovered.
- Direct scopes each 56 final commits (eight seeds +48 corrections); review scope four approved commits and two rejected candidates. One worker process reopened normally, one live credential rotation tested on both services. 576 audit events, no tokens/fact text, quick_check ok and foreign_key_check empty.
- Online snapshot commit brackets 9→10 / 33→34 / 49→51, snapshots at 10 / 34 / 50 commits, respectively. Restores checked 42 current/historical IDs and 24 exact replays. No overwrite of restored destination allowed.

This is bounded local application correctness, not production throughput, external identity-provider security certification, generalized memory accuracy or physical power-loss proof. Future candidate results should be appended with the exact revision and actual measured counts, not overwritten into the baseline section.

## Independent cross-topic and vocabulary-shift retrieval diagnostic

```sh
python examples/cross-topic-vocabulary-probe.py
```

Twelve source phrases were each strictly replaced four times with fully disjoint vocabulary and new topics. Three live distractors per chain each shared one source word. Actual two CLI processes wrote the chains, then one reopened service tested the results. Explicit scope and temporal constraints are hard assertions (48 exact historical IDs, 48 empty retired topics, 12 exact scoped terminals, 12 restart receipts, 60 no-retired-current mode checks). Unscoped old-vocabulary terminal rank is recorded, not presumed; lexical distractors really share a query term. This is one carefully defined synthetic adversarial fixture, not generic retrieval accuracy or authority for changing default ranking.

Baseline `c8d0a53`, first run 3.527s, 96 commits, 48 live (12 terminal facts +36 distractors), 48 invalidated/48 replacement edges, final SQLite checks clean. All hard temporal/scope assertions passed. However, unscoped old-phrase retrieval with top_k=5 showed a diagnostic difference:

| Mode | Terminal in top five (out of 12) | Terminal top one | Same-chain distractor returns |
|---|---:|---:|---:|
| auto (default) | 0 | 0 | 36 |
| lexical | 0 | 0 | 36 |
| graph | 12 | 12 | 36 |
| routed | 12 | 12 | 36 |
| blended | 12 | 12 | 36 |

The default auto route misses the terminal in this designed competing-vocabulary case; explicit graph/routed/blended routes recover every terminal without returning retired versions. This is evidence of a route-selection limitation in this fixture, not lost data. Candidate changes should preserve the comprehensive baseline evaluation; a correction for this one fixture is not by itself sufficient to ship a new default. Results from candidate reruns should be separately recorded.

The mixed probe can also exercise configured compiled search workers:

```sh
python examples/mixed-lifecycle-probe.py --rounds 6 --markers 8 --search-workers 2
```

Baseline `c8d0a53` first configured-worker run 18.617s: both actual CLI services set `CORTEXDB_SEARCH_WORKERS=2`, neural disabled, file-backed scoped projects (worker-eligible search path). The same 96 corrections, 102 current/96 historical/96 old-topic-empty/96 scope checks, 131 exact replays, all refusal counts, three fault shapes, review outcomes and final commits passed. The snapshot counts were 9, 33 and 50; the first two calls observed no concurrent commit advance, while the third bracket was 49→51, providing observed overlap. Restored 41 current/historical checks and 24 exact receipts. All SQLite checks passed. This is not a performance comparison against the unconfigured run, and no external or neural-worker claim is made.

## Bounded client-disconnect recovery

```sh
python examples/disconnect-recovery-probe.py
```

Independent loopback CLI, one configured search worker, two active REST requests and eight queued requests maximum. Six waves each attempted 32 complete search requests whose sockets closed immediately and 16 incomplete write bodies whose sockets also closed. A caller can know it sent bytes and closed, not that every request reached active work; the probe records these attempts rather than claiming 288 confirmed running cancellations. It then issues a real exact current read, allows only explicit bounded 503 queue-full responses for up to five seconds (counts them rather than hiding a retry), checks no partial write committed, performs one strict correction and exact replay, and finally verifies all six corrected historical IDs and receipts after a normal restart.

Baseline c8d0a53 first run elapsed 6.090s. All 288 sends completed and closed locally; 96 incomplete-body attempts and 192 complete-query disconnect attempts, zero observed queue-full responses during recovery. The next successful exact read in each wave took 188.014–1263.085ms in this shared cloud run (includes actual request, not an isolated cancellation timing). 19 exact current/historical reads and six restart replay receipts, final 71 commits /65 current /6 invalidated /6 edges, SQLite checks clean. No extra partial-body commits. These are local bounded recovery checks, not a proof that every attempted socket reached a running worker or a network/production latency guarantee.

## First integrated candidate gate: unsuccessful, retained

Exact source `22e77b5aea9a6c4a2153fb5e6339b20e72678828`, tree `a9dc1da7a9fc376795ecc317a5f79bf435838681`. Independent actual build/typecheck passed. Full unfiltered `node --import tsx --test tests/*.test.ts` produced 1816/1820 passing, four failed, zero skipped (136.179s). Two failures in `tests/encryption-policy.test.ts` reported default HOME key-directory ENOENT in the execution environment; the same unchanged test file rerun with an empty, isolated writable HOME returned 6/6, zero skipped. The other two were actual description/OpenAPI contract failures in `tests/mcp-tools.test.ts` and `tests/openapi-completeness.test.ts`, not silently relabeled. All three Python files passed 23+6+28 =57 tests. Production web build was stopped on instruction after the first Node failure report, and E2E and compound long run were not started on this snapshot. Raw log digests and structured result are retained in evidence; the original failure remains even if a later candidate passes.

## Final frozen candidate acceptance: passed

Source `3e271a2cbb49167916c18bdbe7518b8ea118c093`, tree `6bbfed1719648c4841bdb2677c6fd226a6d33afc`; separate immutable checkout and completely empty writable HOME, no real keys or database. All tests below were actually executed on this candidate, not attributed from earlier snapshots. The original unsuccessful 22e77b5 run remains recorded separately.

| Gate | Actual result |
|---|---|
| Strict TypeScript typecheck and compiled CLI | passed; CLI verified nine build artifacts |
| Unfiltered Node `node --import tsx --test tests/*.test.ts` | **1835/1835**, 373 suites, zero failures/skips, 106.475s |
| All three Python SDK test files | **57/57**, 23+6+28; zero failures |
| Production Next.js webpack build | passed |
| Production headless Chromium, full E2E | **100/100**, no retries, 3.6m |
| Local strict MkDocs | not executed: module/CLI unavailable; no installation attempted |

Node loader entry avoids a local tsx IPC-socket limitation without excluding any test or spawned process. The system Chromium wrapper lacked its binary in an initial environment smoke; the previously available actual local Chromium binary was used for the full production browser run, which passed on the first candidate invocation. No system/real user configuration changed. Browser config differed only in local executable/port/timeout, not test selection.

Short independent candidate reruns, both passed hard assertions before the long compound run: disconnect 288 attempts, 19 reads, six exact post-restart receipts, 71 final commits, no unexpected partial-body write and SQLite checks clean. Vocabulary diagnostic reproduced the same baseline limitation (default auto and lexical terminal recall 0/12, graph/routed/blended 12/12, all latter top1; no retired-current leaks). All explicit historical/current scoped checks passed. The opt-in evidence diagnostic is not a claim that default auto ranking was improved.

### Ten-minute worker-enabled compound mix

```sh
python examples/mixed-lifecycle-probe.py --rounds 60 --markers 8 --pace 10 --search-workers 2
```

Started at 2026-12-27 22:48:32 +0800, completed first run in **608.799 seconds**. Real two CLI processes, each configured with two search workers, two direct memory scopes and one review-only scope, synthetic fact moves across topics, actual malformed received acknowledgements, live credential rotation, normal service restart and online SQLite snapshots/restores.

| Measure | Observed |
|---|---:|
| Strict cross-topic corrections | 960 |
| Current / historical exact ID reads | 1,020 / 960 |
| Old-topic empty / cross-scope checks | 960 / 960 |
| Exact replay receipts | 995 |
| Stale HTTP 409 / different keyed input HTTP 400 | 60 / 60 |
| Other permission/decision refusals | 69 |
| Actual committed-write malformed acknowledgement outcomes (status 0, exact recovered receipt) | 3 |
| Direct scope final commits (each) | 488 |
| Review approved commits / rejected candidates | 40 / 20 |
| Worker CLI normal restart / writer credential rotation | 1 / 1 |
| Audit events | 4,788 |
| SQLite quick_check / FK check | ok / empty |

The three snapshots contained 9, 249 and 482 source-project commits. Before/after brackets 9→9 and 249→249 did not observe write advancement during those two particular calls; the third 481→483 confirms actual concurrent write progress. Independent restore checks: 41 current/historical exact ID queries and 24 exact replay receipts, no change in restored commit counts, refused overwriting, only expected source scope content. All checks passed, no retry hiding an observed failure. Full raw structured results and digests of the original independent stage logs are archived alongside this report. No raw logs containing local absolute paths or test credentials are uploaded.

This result is a bounded synthetic application-level acceptance, not proof of physical power-loss durability, production SLA, memory-leak absence, general model accuracy, or external live-agent installation. New commit evidence/README/navigation may be layered onto the verified runtime tree only if runtime and test files remain unchanged.
