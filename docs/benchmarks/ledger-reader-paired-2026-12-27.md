# Paired ledger-reader SQL experiment (December 27, 2026)

**Recommendation:** adopt only the narrow hourly single-scan change after normal integrated CI. Retain the current distribution query. The two candidates were tested independently by metric, with exact result equality; one shows repeatable cost reduction, the other does not show sufficiently stable benefit. This is the continuation of [the large-ledger baseline](ledger-reader-scale-2026-12-27.md), not a new production performance guarantee.

## Changes tested, separately selectable

- Baseline real readers: `f923e3a45ea47f8b24b7299463583ad155fcfd15`.
- Hourly candidate: `17c4e0e7dcee135bffe28ffbac281659f84199c8`. Keep the exact validated UTC classifier and in-window/future rules. Put malformed rows in a distinct group within the same aggregation (their ops contribute zero), eliminating the separate timestamp-validation scan. Same result schema/interface, zero/future-cell behavior, no schema migration. The dedicated regression includes malformed-only ledger with operation records plus a future-by-1ms offset timestamp, to ensure neither incorrectly contributes to a real hour.
- Distribution experiment **not selected for default runtime**: `4c0fba3ee836920529c956daf5688ae9443b6b69`. Make the `placed` intermediate CTE `NOT MATERIALIZED`, keeping classified and measured materialized and all exact predicates, operations counts, group boundaries, and result validation unchanged. The [experimental-only patch](results/2026-12-27/ledger-reader/distribution-experiment.patch) is retained for reproducibility (SHA-256 `4f86528f1eff58620df19d94893ce5a43c695308ff1a473e622ce0177c3f71a4`). Do not apply it to the production branch based on these data.

## Reproduce

Use the same locked dependencies and exact f923e3a source (or the equivalent verified remote PR snapshot [0a9766a7](https://github.com/cndoin/CortexDB/commit/0a9766a7aaca422739d9976348ba58161e4def7a)) for the separate baseline checkout. Both reader Git blob IDs match exactly; the reproduction script validates the commit identity and these blob IDs. The original raw measurements retain f923e3a as the actually measured local commit. The paired script imports those actual read functions from that checkout, and the candidate's actual read functions from the current checkout. It verifies that the baseline SHA matches and neither baseline reader has local tracked changes. If the hourly-only recommendation has been adopted, apply the retained distribution experiment patch **only in a disposable candidate checkout** to reproduce both measured variants. Keep the normal production branch untouched.

```sh
# In a separate research checkout which contains this script and the hourly candidate:
git apply docs/benchmarks/results/2026-12-27/ledger-reader/distribution-experiment.patch
node --import tsx scripts/evaluate-ledger-heatmaps-paired.ts --baseline-dir /path/to/clean/baseline > /tmp/ledger-paired.json
# Optional small preflight:
node --import tsx scripts/evaluate-ledger-heatmaps-paired.ts --baseline-dir /path/to/clean/baseline --small > /tmp/ledger-paired-small.json
```

The two experiments used the same independent on-disk ledger fixture generation as the [baseline diagnostic](ledger-reader-scale-2026-12-27.md): 1k, 10k, 100k, and 250k commits with 4,030 to 1,007,500 recorded operations. Node 24.24.0 / Linux x64 / SQLite 3.54.1, shared host. SQL inserts construct a ledger-only fixture; no user data or full application write throughput is measured. For each metric/window, each version receives one first-read measurement after opening its own read-only connection, excluding connection time; OS cache is not evicted. Both readers warm up once in a shared read-only connection and then perform five timed **paired** reads, alternating old/new order each pair (starting order alternates by size). Actual function-call wall clock and process user+system CPU are recorded. Independent generated truth validation, strict parser, deep equality and `EXPLAIN QUERY PLAN` are outside timed intervals. Timing ratios are sample-specific; order alternation reduces but cannot eliminate shared-load, CPU-frequency and cache variation. There is no browser/UI response-time or production concurrency claim.

- [Small paired preflight raw](results/2026-12-27/ledger-reader/paired-preflight.json) SHA-256 `0f63ea5115b6a0b045f6b8c216c3cbb7a536ae6643f42bb88421d3bb1a93a166`: 112 reference-validated reader calls, 40 exact warm pair comparisons.
- [Complete paired raw](results/2026-12-27/ledger-reader/paired-full.json) SHA-256 `88da09b214e76e63f36551c18a42f0745ad1363bb5e22fe0700c999f826694ac`: 224 reference-validated reader calls, 80 exact warm pairs. Every hourly cell, daily/band cell, UTC offset and millisecond boundary, malformed/invalid classification, future/out-of-window exclusion and operation count matched; all four SQLite `quick_check` results were `ok`. The raw records contain all wall/CPU samples, both actual SQL hashes, bindings and actual query plans. All generated databases were temporary and removed.

## Complete paired measurements

A ratio is candidate divided by baseline, so lower is better. We report the **median of each pair's ratios** (not the ratio of independent medians), and min/max to expose variation. CPU win count measures how many of the five warm pairs are faster, not a statistical significance test.

| Commits | Metric/window | CPU paired min / median / max | Wall paired median | CPU wins /5 |
| ---: | --- | --- | ---: | ---: |
| 1k | hourly 7d | 0.532 / 0.851 / 1.061 | 0.735 | 4 |
| 1k | hourly 30d | 0.536 / 0.617 / 1.142 | 0.747 | 3 |
| 10k | hourly 7d | 0.444 / 0.533 / 1.451 | 0.533 | 4 |
| 10k | hourly 30d | 0.245 / 0.692 / 1.610 | 0.692 | 4 |
| 100k | hourly 7d | 0.314 / 0.530 / 0.604 | 0.529 | 5 |
| 100k | hourly 30d | 0.651 / 0.725 / 1.513 | 0.726 | 4 |
| 250k | hourly 7d | 0.467 / 0.787 / 1.069 | 0.792 | 4 |
| 250k | hourly 30d | 0.601 / 0.757 / 0.815 | 0.757 | 5 |
| 1k | distribution 7d | 0.753 / 0.898 / 1.248 | 0.897 | 3 |
| 1k | distribution 30d | 0.427 / 1.013 / 1.171 | 1.015 | 2 |
| 10k | distribution 7d | 0.748 / 1.080 / 2.207 | 1.087 | 2 |
| 10k | distribution 30d | 0.705 / 1.162 / 13.009 | 1.161 | 2 |
| 100k | distribution 7d | 0.658 / 0.865 / 3.546 | 0.847 | 3 |
| 100k | distribution 30d | 0.323 / 1.234 / 2.969 | 1.234 | 2 |
| 250k | distribution 7d | 0.682 / 0.921 / 1.425 | 0.912 | 4 |
| 250k | distribution 30d | 0.877 / 0.921 / 1.216 | 0.916 | 3 |

Hourly won 33/40 CPU and 36/40 wall pairs; all eight paired median CPU ratios below 1. Focusing on the larger 100k/250k fixtures, 18/20 hourly CPU pairs were faster. At 250k the paired median CPU cost dropped roughly 21% (7d) and 24% (30d) in this run. Separate actual warm CPU medians were 1546.4→961.7ms and 1791.7→1172.8ms respectively; these are independent medians and are not used for the paired speedup claim. The result still takes about a second at this size, not a guarantee of instant access. Individual pairs sometimes regress under shared load, so the performance result is a bounded observation not a universal constant.

Distribution won only 21/40 CPU and 21/40 wall pairs. Even though the 250k paired medians are modestly lower, several 1k/10k/100k results are worse including 100k/30d with median CPU ratio 1.234; one 10k/30d pair had a CPU ratio 13.009 (reported, not silently trimmed). The small preflight also had mixed results. No sufficiently stable gain supports making this experimental change default. Preserve old distribution SQL.

## Query-plan confirmation

Hourly baseline actual SQL plan: `MATERIALIZE classified`, `SCAN memory_commits`, `SCAN c`, temp B-tree grouping, correlated `SEARCH o USING COVERING INDEX idx_ops_commit (commit_id=?)`, **plus a second SQL statement `SCAN memory_commits`** solely counting malformed timestamps. Hourly candidate actual plan retains all strict validation, covering ops index and grouping, with only one statement and no second ledger scan. Malformed rows never invoke the operation subquery because of the `CASE` branch. Future and too-old rows remain excluded by exactly the same time bounds.

Distribution baseline: materialized `classified`, `placed`, and `measured`; candidate plan removes `MATERIALIZE placed` and `SCAN placed` while keeping the classifier and measured materialization, exact operation-index lookup and grouped aggregate. Plan simplification alone did not deliver reliable measured improvement, as the results show.

## Correctness and adoption boundary

Both candidates matched every old-result object and independent reference in this experiment. The hourly-only checkout (with original distribution restored by selecting the separate commit, not by altering the tested data) passed 7/7 focused heatmap/distribution tests, including malformed-only rows with operations, future-by-one-millisecond offsets, strict parser, UTC/time scale, and actual selected database API response. This does not replace broader integrated/shared-host CI. Select the hourly commit independently; do not apply the distribution experiment. No schema, data, API response, default routing, token/operations interpretation, classification or approximation changes are proposed for this bounded optimization. Larger-history performance may still need normalized indexed timestamps or transactionally maintained aggregates and separate performance/snapshot validation.

## Additional actual HTTP check on the same synthetic scale

Two production Next.js processes, running the pre-optimization and selected hourly-only build, opened separate copies of one synthetic SQLite ledger (250,000 commits, 1,007,500 operations, zero business memory nodes). Both actual loopback GET routes were checked with 7/30-day windows and three alternating warm pairs. The source fixture was unchanged (SHA-256 3dd28b6e7ace3c3b78f9bc269ec7fc3c5f9140a64ffcf38242571869631b3c66). This was not a browser-rendering benchmark or a full application write workload.

| Window | Baseline warm HTTP median | Selected hourly build warm HTTP median |
| --- | ---: | ---: |
| Hourly 7 days | 1446.260 ms | 1372.415 ms |
| Hourly 30 days | 1890.686 ms | 1757.391 ms |
| Distribution 7 days (unchanged SQL control) | 1151.759 ms | 927.561 ms |
| Distribution 30 days (unchanged SQL control) | 1669.525 ms | 1402.983 ms |

The unchanged distribution control also differed in this shared-host wall-time sample. Do not attribute the wall-time changes solely to the hourly optimization; the alternating direct CPU pairs above are stronger evidence for its reduced query cost. Real API response clocks moved across stored timestamps: only 7 of 12 pairs had equal complete normalized payloads ignoring asOf. At each HTTP response's exact asOf, the pinned baseline reader independently reconciled all 32 count summaries; all 12 actual pair-equality flags matched that moving-time reference. This identifies time-boundary changes without masking observed inequality. At a single fixed asOf, the primary paired reader tests had exact object equality. [Raw actual HTTP results](results/2026-12-27/ledger-reader/http-moving-clock.json) · [Moving-clock independent reconciliation](results/2026-12-27/ledger-reader/http-time-reconciliation.json).

To reproduce, start the two actual production services on loopback ports 3111 and 3112, each using a separate copy of a fully schema-initialized **synthetic ledger-only** database generated for this experiment. The independent benchmark fixture generator documents ledger construction; never use a real private database for the diagnostic. Then run the local HTTP probe and verify moving windows against the pinned baseline code:

```sh
python3 scripts/evaluate-ledger-http.py > /tmp/ledger-http.json
node --import tsx scripts/verify-ledger-http.ts /path/to/baseline /path/to/synthetic-ledger.db /tmp/ledger-http.json
```
