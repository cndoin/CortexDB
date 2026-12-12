# Routed retrieval versus TC-SynPPR Blended

CortexRouter RRF is available through MCP and REST with `mode: "routed"`. On the 510-query regression corpus, Routed now passes the overall and rule Recall@10 gates. Blended remains the default while Routed is slower on that corpus and trails BM25 on an independent public corpus.

## Current paired run

| 510-query regression after lexical fallback | Recall@10 | Rule Recall@10 | P95 |
|---|---:|---:|---:|
| TC-SynPPR Blended | 96.67% | 75.00% | 4.42 ms |
| CortexRouter RRF | 99.22% | 96.67% | 8.51 ms |

Both modes had zero measured stale-result leaks or first-rank rule hijacks. Development used this corpus to diagnose ranking failures, so use the public-corpus results when evaluating generalization.

The 500-query LongMemEval_S cleaned run used offline English MiniLM q8 on DirectML and measured session evidence. Recall@10 covers the 470 answerable queries. The last column counts explicit `INSUFFICIENT` verdicts among the 30 cases designated for abstention. BM25 alone emits no such verdict.

| Mode | Recall@10 | Query P95 | Empty on answerable queries | Abstentions |
|---|---:|---:|---:|---:|
| BM25 | 89.92% | 3.39 ms | 1 | — |
| Blended | 77.76% | 100.10 ms | 13 | 3 |
| Routed | 86.88% | 82.46 ms | 1 | 1 |
| Semantic | 61.73% | 74.94 ms | 39 | 6 |

Reproduce with `npm run benchmark -- --longmemeval <longmemeval_s_cleaned.json> --local-neural --dtype q8 --device dml --model-dir <models> --output-dir <results>`. The report records the corpus and model hashes. These measurements cover evidence retrieval. Answer generation, task success and Token savings need separate experiments. [LongMemEval](https://github.com/xiaowu0162/LongMemEval)

## Dense index comparison

The LoCoMo dense-index run encoded 5,882 turns in 272 sessions with multilingual MiniLM q8 on DirectML. It used 60 evenly sampled questions, 384-dimensional embeddings and native USearch 2.26.5. The corpus SHA-256 is `79fa87e90f04081343b8c8debecb80a9a6842b76a7aa537dc9fdf651ea698ff4`.

| Index | Unfiltered exact-neighbor overlap at 10 | Unfiltered warm P95 | First unfiltered query with index build | Session-filtered exact fallbacks |
|---|---:|---:|---:|---:|
| IVF | 93.56% | 1.97 ms | 130.26 ms | 0/60 |
| IVF-PQ | 89.66% | 0.52 ms | 187.88 ms | 0/60 |
| HNSW | 99.49% | 0.26 ms | 762.28 ms | 60/60 |

The warm unfiltered rows exclude the first query. IVF and IVF-PQ returned all exact top neighbors under the session filter, and every approximate hit stayed within its requested scope. The HNSW primitive widened its candidate window and fell back to an exact scan for every single-session query. Its filtered P95, including fallback, was 3.85 ms versus 0.21 ms for the direct exact scan. The routed service already uses exact search for small scoped corpora. These figures measure index lookup after encoding on one corpus. [Benchmark command](../local-operations.md)

## Earlier paired run

| `43a9d72` | Recall@5 | Recall@10 | NDCG@10 | P50 | P95 | Stale leak |
|---|---:|---:|---:|---:|---:|---:|
| TC-SynPPR Blended | 95.10% | 95.69% | 70.09% | 3.48 ms | 4.56 ms | 0.00% |
| CortexRouter RRF | 96.47% | 97.65% | 74.88% | 2.92 ms | 7.96 ms | 0.00% |

Routed Recall@10 recovered to **99.50%** for multi-hop, **98.00%** for old-vocabulary migration, and **100.00%** for deep migration. Rule Recall@10 reached **83.33%**. Every Blended ranking matched its original archived result.

- **`734fb0b`** keeps structural graph candidates through the cutoff and resolves an expired lexical match using its live replacement. Routed Recall@10 reached 96.86%, with P95 of 27.62 ms against Blended's 4.53 ms.
- **`725cdef`** uses distinctive word postings to narrow adaptive lexical scoring and selects a dense shortlist when it contains enough live candidates. Routed Recall@10 reached 97.65%, with P95 of 7.27 ms against Blended's 4.49 ms. Recall@5 was 69.61% because rank fusion could still move graph-supported results down within the protected first ten.
- **`43a9d72`** preserves the graph rank for the protected prefix and selects the effective successor before or after a scheduled replacement. The current table reports its paired results.

The same 510 queries were reused across iterations. These results measure regression recovery and still need validation on an independent task set.

## Historical integration comparison

| `56150ce` | Recall@10 | NDCG@10 | MRR | P50 | P95 | Stale leak |
|---|---:|---:|---:|---:|---:|---:|
| TC-SynPPR Blended | 95.69% | 70.09% | 0.6160 | 10.83 ms | 22.63 ms | 0.00% |
| CortexRouter RRF | 45.49% | 40.28% | 0.3863 | 58.26 ms | 83.68 ms | 0.00% |

| Query group | Queries | Blended Recall@10 | Routed Recall@10 | Graph path executed |
|---|---:|---:|---:|---:|
| Update | 100 | 100.00% | 100.00% | 0/100 |
| Multi-hop | 200 | 99.50% | 0.00% | 200/200 |
| Migration, old vocabulary | 50 | 98.00% | 0.00% | 0/50 |
| Migration, new vocabulary | 50 | 100.00% | 100.00% | 0/50 |
| Deep migration | 50 | 100.00% | 72.00% | 0/50 |
| Rule retrieval | 60 | 66.67% | 76.67% | 8/60 |

Lexical and vector paths executed on all 510 queries. The graph path executed on 208 queries and produced candidates for all 200 multi-hop queries, yet the fused top ten missed the expected facts for that entire group. The classifier omitted graph traversal on every migration query, including queries using only superseded vocabulary. These are distinct failure cases. The rule subgroup improved, but the overall quality and latency gates justify opt-in status.

## Measurement

Both variants ran against the same 6,820-memory corpus (seed `0x5eed1234`), 510 ordered queries, grader, and local `Xenova/all-MiniLM-L6-v2@q8` model. Both used the production service on the same warm database snapshot. Their order alternated per query. The wall-clock samples include online query encoding, candidate generation and fusion, and exclude transport and response serialization. The Windows x64 host used Node 26.13.1 and an Intel Core i7-14700KF. The raw reports contain the exact commit, solver configuration, model hashes, baseline results and per-query path diagnostics.

The first run at `6e5a7a6` measured Routed Recall@10 of 45.49% and P95 of 99.18 ms, with Blended P95 at 19.19 ms. The second run at `56150ce` narrowed the exact entity lookup to indexed topics and phrase candidates and reused the query embedding for graph seeding. Across the two runs the entity path median fell from 20.35 ms to 0.03 ms and Routed P95 fell to 83.68 ms. Recall@10 stayed at 45.49%. Sparse TF-IDF scoring and exact dense scoring account for the largest path times in the final run.

The real MCP stdio server and REST CLI were also checked with the bundled model. Both produced lexical, vector and graph candidates and the same ordered results on an independent causal smoke query.

## Reproduce

```sh
npm run benchmark -- --local-neural --compare-routed --output-dir data/benchmarks --suffix .routed-comparison
```

The preview branch replaced a synthetic credential fixture during push-protection cleanup. The raw reports keep the SHA actually measured. For a checkout from GitHub, use the corresponding revision below. The retrieval and benchmark source is identical for each pair.

| Recorded SHA | Preview SHA |
|---|---|
| `643192c` | `a57afb6` |
| `6e5a7a6` | `3245fb5` |
| `56150ce` | `94ac36a` |
| `734fb0b` | `1fa05a4` |
| `725cdef` | `4362d63` |
| `43a9d72` | `87b565b` |

- [Initial raw results (gzip JSON)](results/2026-12-10/routed-initial.json.gz)
- [Initial integration's second run (gzip JSON)](results/2026-12-10/routed-final.json.gz)
- [Structural and replacement recovery (gzip JSON)](results/2026-12-10/routed-structural.json.gz)
- [Vocabulary shortlist run (gzip JSON)](results/2026-12-10/routed-shortlist.json.gz)
- [Current order and effective-version run (gzip JSON)](results/2026-12-10/routed-ordered.json.gz)
