# Inspector ledger-reader scaling diagnostic (December 27, 2026)

## Baseline: correctness under large synthetic ledger, CPU-bound read cost

Measured actual `readActivityHeatmap` and `readActivityDistribution` from exact runtime commit `f923e3a45ea47f8b24b7299463583ad155fcfd15` in separate clean checkout. The corresponding verified remote Inspector snapshot is [0a9766a7](https://github.com/cndoin/CortexDB/commit/0a9766a7aaca422739d9976348ba58161e4def7a), with the same two reader source blobs; checkout that snapshot to reproduce the original baseline before the hourly optimization. This is **ledger-only synthetic SQL** (two actual schema-shaped tables and the covering commit-ops index), not full CortexDB write throughput, graph/index refresh, browser rendering latency, user data, or production performance. No user DB was accessed.

Fixture: deterministic weighted UTC timestamps and explicit numeric timezone offsets, seven operation-count bands, older rows, malformed/ambiguous timestamps, future-dated rows, exact millisecond boundaries (including `asOf+1ms`), retained rollback-marked rows. Independent JavaScript reference is built from the generated numeric instants and operation counts, not the SQL date parser or reader output. Both real readers were checked against it for every hourly cell/daily band cell, totals, exact exclusion states (where returned), and strict response parser. The hourly reader has future **cells** only (null), not a separate future-dated row count; its included count and malformed count were checked explicitly. The distribution separately reconciles all ledger commits.

### Reproduce

Node 24.24.0, Linux x64, SQLite 3.54.1 through the locked `better-sqlite3` package. Shared host advertises 9 available parallelism; no exclusive-machine guarantee. The script builds disposable ledger files inside checkout, closes the writer, opens new read-only connections and cleans up. No OS page cache eviction or reboot, so a first query after a connection reopen is **connection-first**, not a cold disk benchmark. Each metric/window records that first query separately and 5 same-connection repeats. Timings are synchronous call only; unrelated validation and DB creation/opening are outside timing. The second complete trial also records process user+system CPU time around the measured call. CPU time includes JS/native processing, possible GC, and any process threads, not a hardware counter; its proximity to wall time at large sizes suggests actual processing cost, not merely sleeping/descheduling. Changing host contention, CPU frequency and GC can still alter both wall and CPU samples. Record raw replicates; do not select favorable readings.

```sh
node --import tsx scripts/evaluate-ledger-heatmaps-independent.ts > /tmp/ledger-diagnostic.json
# Smaller preflight only:
node --import tsx scripts/evaluate-ledger-heatmaps-independent.ts --small > /tmp/ledger-small.json
```

Archived raw trials (all timing samples and actual captured SQL `EXPLAIN QUERY PLAN`, fixture counts, validation counts):

- [First small preflight (48 validated reads)](results/2026-12-27/ledger-reader/preflight-small.json), SHA-256 `f1b49fee9b7cf4622dcf55510a189390212e450c58df760b7f61cf586d262b8e`.
- [First complete wall-clock trial (96 validated reads)](results/2026-12-27/ledger-reader/baseline-wall.json), SHA-256 `6761987348dec0d4b1df1a6fbf48eddb521eca4931c24057ca596148bb606869`.
- [Second complete wall+CPU trial (96 validated reads)](results/2026-12-27/ledger-reader/baseline-cpu-wall.json), SHA-256 `d5d73c42a3a1885c7c08e70e83710a50f9c9bfee6b721a66b41104a122f3fb10`.

All complete trials passed every reference comparison; all four databases returned SQLite `quick_check=ok` in both. Temporary on-disk ledger files were removed. Data distributions matched exactly across repeats; timings are naturally variable and not expected to be byte-identical.

| Total commits | Recorded ops (all rows) | Database bytes | Included commits 7d / 30d | Included ops 7d / 30d | Future-dated / malformed commits |
| ---: | ---: | ---: | --- | --- | --- |
| 1,000 | 4,030 | 352,256 | 210 / 512 | 1,204 / 1,648 | 20 / 17 |
| 10,000 | 40,300 | 3,313,664 | 2,190 / 5,192 | 11,644 / 15,778 | 200 / 107 |
| 100,000 | 403,000 | 34,426,880 | 21,990 / 51,992 | 116,044 / 157,078 | 2,000 / 1,007 |
| 250,000 | 1,007,500 | 86,986,752 | 54,990 / 129,992 | 290,044 / 392,578 | 5,000 / 2,507 |

The remaining commit counts reconcile as older-than-window (e.g. 187,503 for 7d and 112,501 for 30d at 250k).

### Actual elapsed and CPU cost (median of five same-connection repeats; ms)

| Ledger commits | Metric / window | First complete, wall | Second complete, wall | Second complete, process CPU |
| ---: | --- | ---: | ---: | ---: |
| 1k | hourly 7d | 5.93 | 6.72 | 8.25 |
| 1k | hourly 30d | 9.66 | 6.00 | 6.12 |
| 1k | distribution 7d | 6.69 | 5.21 | 5.24 |
| 1k | distribution 30d | 5.39 | 5.59 | 5.61 |
| 10k | hourly 7d | 112.83 | 83.16 | 83.03 |
| 10k | hourly 30d | 64.95 | 77.65 | 78.65 |
| 10k | distribution 7d | 80.51 | 79.28 | 79.30 |
| 10k | distribution 30d | 45.58 | 45.04 | 44.25 |
| 100k | hourly 7d | 612.99 | 656.34 | 648.02 |
| 100k | hourly 30d | 677.55 | 850.96 | 863.24 |
| 100k | distribution 7d | 969.82 | 352.47 | 351.85 |
| 100k | distribution 30d | 1016.61 | 393.76 | 390.83 |
| 250k | hourly 7d | 1836.67 | 1442.63 | 1443.13 |
| 250k | hourly 30d | 2085.80 | 1754.04 | 1781.50 |
| 250k | distribution 7d | 1337.70 | 1256.73 | 1264.78 |
| 250k | distribution 30d | 1740.37 | 1771.27 | 1766.56 |

This is a genuine scaling constraint despite considerable measurement noise. For example, second-trial 100k distribution medians were lower than first-trial medians, while 10k second-trial distribution had a 480ms single wall outlier. Do not treat one operation's elapsed ranking as stable across the host. At 250k both runs confirm roughly second-scale synchronous parsing/aggregation, CPU and wall broadly similar, with the observed slowest individual second-trial wall sample 2,498.9ms for hourly 30d. No web endpoint/browser concurrency or UI render measurements were made; independently requested synchronous endpoints can consume event-loop time and may compound latency, but this is not a measured combined response. This run establishes a large-history performance limitation, not a production service-level guarantee.

### Actual query-plan evidence

The script wraps each actual `db.prepare` call only during non-timed plan capture, retains bindings and SQL SHA-256, and calls `EXPLAIN QUERY PLAN` on the real SQL. Both window queries are sargable on **operations** (`SEARCH o USING COVERING INDEX idx_ops_commit (commit_id=?)`), not on the timestamp classifier. Hourly uses a materialized classified CTE, `SCAN memory_commits`, grouped in-window rows, and a second full ledger scan for malformed timestamps. Distribution materializes classified, placed, and measured CTEs, scans those stages, and uses a temporary group-by B-tree. The strict timezone-aware date normalization and invalid rejection operate across the entire stored ledger, thus 7d/30d need not be cheap just because their output matrix is bounded. The output does not return content, IDs, messages or row images.

These observations motivate a separate tightly controlled no-schema experiment: combine the hourly malformed count with its grouped classification pass and reduce unnecessary materialization for distribution, verifying exact semantics and paired timings. Future larger-scale work might need a canonical validated UTC timestamp/index or a transactionally maintained aggregate with import/rollback/future/invalid handling, and snapshot-aware cache/lazy loading. Do not discard validation, approximate counts, change the time-window definition or claim an unmeasured speedup.
