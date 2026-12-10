# Routed retrieval versus TC-SynPPR Blended

CortexRouter RRF is available through MCP and REST with `mode: "routed"`. Keep the current default while the routed mode misses the planned 98% overall and 95% rule Recall@10 gates and has higher P95 than Blended.

## Current paired run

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
