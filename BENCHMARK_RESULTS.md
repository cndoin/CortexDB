# Benchmark results

**Rendered from `BENCHMARK_RESULTS.json`; this rendering does not rerun the benchmark.**

See the [paired retrieval runs](https://github.com/cndoin/CortexDB/blob/next/cortexdb-v2/docs/local-operations.md#complete-test-assertions-with-local-source-retrieval) and [Chinese holdout](https://github.com/cndoin/CortexDB/blob/next/cortexdb-v2/docs/local-operations.md#experimental-chinese-entity-retrieval) for separate experiments.

Run timestamp: 2026-12-09T22:05:13.869Z. Embedding mode: **Xenova/all-MiniLM-L6-v2@q8**.

## Corpus

| property | value |
|---|---|
| Seed | `0x5eed1234` (fixed; the corpus is byte-identical on every run) |
| Facts | 6820 |
| Overwrite chains | 300 total; mixed lengths (historical report did not record distribution) |
| Guardrail rules | 20 |
| Planned edge insert attempts (historical) | 1950 (stored count was not recorded) |
| Distractor records | 5000 |
| Queries | **510** (multihop: 200, update: 100, migration: 100, guardrail: 60, deep-migration: 50) |
| Cutoffs | Recall@5 and Recall@10, plus NDCG@10 and MRR@10 |

Query counts are fixed, not incidental. At 6 multi-hop queries a single unlucky case moves the mean by 17 percentage points, which is not a measurement.

Stale leak = mean per-query fraction of that query’s labelled stale facts returned (queries without stale labels contribute zero). Stale share = mean fraction of returned rows matching those labels. Any invalidated hit = percentage of queries returning at least one invalidated corpus row, whether labelled for that query or not; historical reports without that metric show N/A.

## Representation policies

A shared invalidation filter does not make this a single-variable ablation. Static-Graph-PPR uses sparse TF-IDF seeds; TC-SynPPR may combine lexical and neural evidence; the dense-only cosine baseline uses a different scoring policy. Archived reports without recorded per-system policies cannot establish representation equivalence.

| System | Representation |
|---|---|
| BM25-Filtered | Not recorded in archived run |
| Dense-Neural-Filtered | Not recorded in archived run |
| Static-Graph-PPR-Filtered | Not recorded in archived run |
| TC-SynPPR | Not recorded in archived run |
| BM25-Unfiltered | Not recorded in archived run |
| Standard-Dense-RAG-Unfiltered | Not recorded in archived run |

## Tier A — shared invalidation comparison

Every system in this tier knows about `invalidated_at` and refuses to return a superseded fact. The question is: *how do the complete systems differ under shared invalidation knowledge?* Denying the baselines the filter would manufacture a win; these results cannot isolate the redirect alone.

| System | Tier | Recall@5 | Recall@10 | NDCG@10 | MRR | Stale leak | Stale share | Any invalidated hit | Hijack | Mean ms | p50 ms | p95 ms | p99 ms |
|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| BM25-Filtered | A · fair | 43.53% | 46.08% | 40.96% | 0.394 | 0.00% | 0.00% | N/A | 0.00% | 11.09 | 10.78 | 13.15 | 13.81 |
| Dense-Neural-Filtered | A · fair | 39.41% | 42.75% | 36.96% | 0.351 | 0.00% | 0.00% | N/A | 0.00% | 6.55 | 6.21 | 8.21 | 8.72 |
| Static-Graph-PPR-Filtered | A · fair | 83.73% | 86.27% | 65.17% | 0.583 | 0.00% | 0.00% | N/A | 0.00% | 16.99 | 16.88 | 19.76 | 20.83 |
| **TC-SynPPR** | A · ours | 95.10% | 95.69% | 70.09% | 0.616 | 0.00% | 0.00% | N/A | 0.00% | 3.83 | 3.76 | 4.80 | 5.56 |

## Tier B — real-world default (not a fair fight)

These have **no** bi-temporal state: rows are appended and nothing knows the old version died. They exist to quantify what staleness actually costs. These are reported as a **measurement, not a competition** — beating a system that cannot see invalidation proves nothing about the algorithm.

| System | Tier | Recall@5 | Recall@10 | NDCG@10 | MRR | Stale leak | Stale share | Any invalidated hit | Hijack | Mean ms | p50 ms | p95 ms | p99 ms |
|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| BM25-Unfiltered | B · unfiltered | 40.39% | 43.73% | 28.74% | 0.240 | 32.40% | 8.06% | N/A | 0.00% | 3.35 | 3.29 | 4.03 | 4.42 |
| Standard-Dense-RAG-Unfiltered | B · unfiltered | 35.69% | 40.00% | 25.89% | 0.213 | 28.92% | 7.98% | N/A | 0.00% | 6.89 | 6.50 | 8.59 | 9.19 |

## By query kind

An average over all queries hides the thing that matters, so this is broken out. `migration` is split: `old-vocab` names only retired words (the live answer is lexically unreachable), `new-vocab` is the lexical control case.

### BM25-Filtered

| Kind | n | Recall@5 | Recall@10 | NDCG@10 | MRR | Stale leak |
|---|---:|---:|---:|---:|---:|---:|
| Update | 100 | 100.00% | 100.00% | 100.00% | 1.000 | 0.00% |
| Multi-hop | 200 | 0.00% | 0.00% | 0.00% | 0.000 | 0.00% |
| Migration (old vocab) | 50 | 0.00% | 0.00% | 0.00% | 0.000 | 0.00% |
| Migration (control) | 50 | 100.00% | 100.00% | 100.00% | 1.000 | 0.00% |
| Deep migration (5 stages) | 50 | 56.00% | 80.00% | 39.42% | 0.269 | 0.00% |
| Guardrail | 60 | 73.33% | 75.00% | 65.31% | 0.622 | 0.00% |

### Dense-Neural-Filtered

| Kind | n | Recall@5 | Recall@10 | NDCG@10 | MRR | Stale leak |
|---|---:|---:|---:|---:|---:|---:|
| Update | 100 | 100.00% | 100.00% | 99.06% | 0.988 | 0.00% |
| Multi-hop | 200 | 0.00% | 0.00% | 0.00% | 0.000 | 0.00% |
| Migration (old vocab) | 50 | 0.00% | 4.00% | 1.23% | 0.005 | 0.00% |
| Migration (control) | 50 | 78.00% | 98.00% | 64.12% | 0.535 | 0.00% |
| Deep migration (5 stages) | 50 | 28.00% | 34.00% | 22.65% | 0.192 | 0.00% |
| Guardrail | 60 | 80.00% | 83.33% | 75.68% | 0.732 | 0.00% |

### Static-Graph-PPR-Filtered

| Kind | n | Recall@5 | Recall@10 | NDCG@10 | MRR | Stale leak |
|---|---:|---:|---:|---:|---:|---:|
| Update | 100 | 100.00% | 100.00% | 100.00% | 1.000 | 0.00% |
| Multi-hop | 200 | 75.00% | 75.00% | 36.02% | 0.233 | 0.00% |
| Migration (old vocab) | 50 | 98.00% | 100.00% | 72.95% | 0.638 | 0.00% |
| Migration (control) | 50 | 100.00% | 100.00% | 94.65% | 0.928 | 0.00% |
| Deep migration (5 stages) | 50 | 90.00% | 98.00% | 86.57% | 0.832 | 0.00% |
| Guardrail | 60 | 55.00% | 68.33% | 55.43% | 0.515 | 0.00% |

### TC-SynPPR

| Kind | n | Recall@5 | Recall@10 | NDCG@10 | MRR | Stale leak |
|---|---:|---:|---:|---:|---:|---:|
| Update | 100 | 100.00% | 100.00% | 100.00% | 1.000 | 0.00% |
| Multi-hop | 200 | 98.00% | 99.50% | 48.36% | 0.315 | 0.00% |
| Migration (old vocab) | 50 | 98.00% | 98.00% | 61.71% | 0.495 | 0.00% |
| Migration (control) | 50 | 100.00% | 100.00% | 89.61% | 0.861 | 0.00% |
| Deep migration (5 stages) | 50 | 100.00% | 100.00% | 91.62% | 0.887 | 0.00% |
| Guardrail | 60 | 66.67% | 66.67% | 65.44% | 0.650 | 0.00% |

### BM25-Unfiltered

| Kind | n | Recall@5 | Recall@10 | NDCG@10 | MRR | Stale leak |
|---|---:|---:|---:|---:|---:|---:|
| Update | 100 | 100.00% | 100.00% | 46.57% | 0.293 | 100.00% |
| Multi-hop | 200 | 0.00% | 0.00% | 0.00% | 0.000 | 0.00% |
| Migration (old vocab) | 50 | 0.00% | 0.00% | 0.00% | 0.000 | 100.00% |
| Migration (control) | 50 | 100.00% | 100.00% | 100.00% | 1.000 | 0.00% |
| Deep migration (5 stages) | 50 | 30.00% | 58.00% | 22.72% | 0.122 | 30.50% |
| Guardrail | 60 | 68.33% | 73.33% | 64.42% | 0.616 | 0.00% |

### Standard-Dense-RAG-Unfiltered

| Kind | n | Recall@5 | Recall@10 | NDCG@10 | MRR | Stale leak |
|---|---:|---:|---:|---:|---:|---:|
| Update | 100 | 95.00% | 99.00% | 56.74% | 0.427 | 99.00% |
| Multi-hop | 200 | 0.00% | 0.00% | 0.00% | 0.000 | 0.00% |
| Migration (old vocab) | 50 | 0.00% | 0.00% | 0.00% | 0.000 | 52.00% |
| Migration (control) | 50 | 74.00% | 94.00% | 54.64% | 0.423 | 4.00% |
| Deep migration (5 stages) | 50 | 6.00% | 18.00% | 6.90% | 0.036 | 41.00% |
| Guardrail | 60 | 78.33% | 81.67% | 74.24% | 0.719 | 0.00% |

## Verdict

Computed from the tables above by the runner, not asserted by the author. Tier A verdicts compare complete systems; they are not causal estimates of a single mechanism.

| Tier | Metric | Outcome | Winner | Margin |
|---|---|---|---|---:|
| fair | Recall@5 (%) vs fair baselines | win | TC-SynPPR | 11.37 |
| fair | Recall@10 (%) vs fair baselines | win | TC-SynPPR | 9.42 |
| fair | NDCG@10 (%) vs fair baselines | win | TC-SynPPR | 4.92 |
| fair | MRR vs fair baselines | win | TC-SynPPR | 0.03 |
| fair | Mean latency (ms) vs fair baselines | win | TC-SynPPR | 2.72 |
| fair | multihop Recall@10 (%) vs fair baselines | win | TC-SynPPR | 24.50 |
| fair | guardrail Recall@10 (%) vs fair baselines | **loss** | Dense-Neural-Filtered | -16.66 |
| fair | migration_old_vocab Recall@10 (%) vs fair baselines | **loss** | Static-Graph-PPR-Filtered | -2.00 |
| unfiltered | Stale-fact leakage (%) of an unfiltered store (not a fair fight) | measurement | BM25-Unfiltered | 32.40 |

### Where TC-SynPPR loses the fair comparison

- **guardrail Recall@10 (%) vs fair baselines** goes to **Dense-Neural-Filtered** by 16.66. Reported as a loss rather than explained away.
- **migration_old_vocab Recall@10 (%) vs fair baselines** goes to **Static-Graph-PPR-Filtered** by 2.00. Reported as a loss rather than explained away.

## Reproducing

```bash
npm run benchmark -- --noise 5000 --output-dir data/benchmarks
npm run benchmark -- --noise 0       # no distractors, to see the effect of stress
npm run benchmark -- --noise 20000   # heavier
```

The corpus is generated from a fixed seed, so two runs produce identical facts and identical queries for the same corpus configuration. Retrieval results may change with algorithm, model, model weights and runtime; latency depends on the machine and load.
