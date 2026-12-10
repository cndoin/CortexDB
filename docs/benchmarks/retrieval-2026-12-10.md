# 510-query retrieval comparison

Both runs used clean commit `643192c780d68a2e67af79e487c69b7db74ce3b6`, generated corpus seed `0x5eed1234`, 6,820 memories including 5,000 distractors, and the bundled `Xenova/all-MiniLM-L6-v2@q8`. The run used Windows x64, Node 26.13.1 and an Intel Core i7-14700KF. Each mode used its own process and freshly computed embeddings. Query order, grading labels, and every baseline ranking matched across both runs. The only differing solver configuration field was `seedMode`.

| Retrieval | Recall@10 | NDCG@10 | MRR | Rule Recall@10 | Stale leak |
|---|---:|---:|---:|---:|---:|
| BM25, filtered | 46.08% | 40.96% | 0.3937 | 75.00% | 0.00% |
| Dense MiniLM, filtered | 42.75% | 36.96% | 0.3514 | 83.33% | 0.00% |
| Static Graph PPR, filtered | 86.27% | 65.17% | 0.5829 | 68.33% | 0.00% |
| TC-SynPPR Blended | 95.69% | 70.09% | 0.6160 | 66.67% | 0.00% |
| TC-SynPPR Hybrid | 93.14% | 63.98% | 0.5482 | 88.33% | 0.00% |

Hybrid improved rule retrieval on 60 queries. It lost 13 points on 200 multi-hop queries (99.50% to 86.50%). TC-SynPPR P95 was 4.48 ms for Blended and 9.71 ms for Hybrid in these two runs, including query encoding. Timing varies with machine load. Both modes fell short of the planned 98% overall and 95% rule retrieval targets. Blended remains the benchmark default.

This compares the two **TC-SynPPR seed selection modes** and single-system baselines. It does not evaluate adaptive multi-path fusion or policy enforcement. The independent `runPlan` helper in `retrieval-mixed.ts` is currently exercised by tests, while the service routes through `configForPlan` and a single retrieval call. It still needs a production integration and its own comparison.

## Chinese and temporal coverage

| Suite | Passed |
|---|---:|
| Chinese character-level retrieval, including an unanswerable query | 9/9 |
| Chinese/English mixed queries | 2/2 |
| Valid-time and transaction-time probes | 9/9 |

The document import regression extracted all seven expected sentences from one labeled Markdown fixture and emitted no candidates for its six excluded lines (heading, two questions, tentative example, illustrative example, and small talk) or its fenced example. The real Chinese README yielded eight Chinese or mixed-language candidates. That count is an import smoke test. Larger annotated text and semantic retrieval datasets remain to be evaluated.

## Reproducing and inspecting

```sh
npm run benchmark -- --local-neural --suffix .blended --output-dir data/benchmarks
npm run benchmark -- --local-neural --hybrid --suffix .hybrid --output-dir data/benchmarks
npm run benchmark -- --suites --output-dir data/benchmarks
```

The raw results preserve all cases, including the unfiltered baselines. Decompress the two retrieval reports to inspect each query's expected and returned IDs and its latency. The reports include the commit, solver configuration, lockfile hash and hashes of the four local model/tokenizer files. The suite report records every probe outcome.

- [Blended per-query JSON (gzip)](results/2026-12-10/blended.json.gz)
- [Hybrid per-query JSON (gzip)](results/2026-12-10/hybrid.json.gz)
- [Chinese, mixed-language, and temporal suite JSON](results/2026-12-10/suites.json)
