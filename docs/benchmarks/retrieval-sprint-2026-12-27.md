# Paired sparse regression check (December 27, 2026)

Same fixed corpus (seed `0x5eed1234`, 1,820 facts, 1,300 persisted edges, 510 queries, zero added distractors, SHA-256 of serialized corpus `dac8edd28453f86a41f65326823c3611285fec6374296f78314d1386a57f19fe`). Baseline `1250df770f059e0919ce8dd11560aa308ac8fea3`; integrated core snapshot `c87df700f316f233a2307b102d1654dfdbb2f81a`. Both clean checkouts used Node 24.24.0 on Linux x64, locked dependencies and sparse TF-IDF (`--no-neural`). This is not the larger historical benchmark with noise and local neural vectors.

Run independently at the two commits:

```sh
node --import tsx src/benchmark/cli.ts --noise 0 --no-neural --output-dir ./out/paired
```

All six systems returned the same ordered hits for all 510 queries (3,060 paired result lists), and their measured quality metrics were equal. TC-SynPPR recall@10 was 97.06%, recall@5 96.67%, NDCG@10 72.64%, MRR 0.645; stale leakage, returned stale share, any invalidated result and guardrail hijack rate were all 0 on this specific corpus. No retrieval regression was found within this test; it does not establish general improvement or ranking, production scale behavior, or model quality. Timing is intentionally not compared on shared compute.

- [Baseline raw JSON (gzip)](results/2026-12-27/sprint-paired/baseline.json.gz) — decompressed SHA-256 `007154120f3ead4a5039aa0251263d0f6a68a9ecb74913a08a34ed146353594c`
- [Integrated raw JSON (gzip)](results/2026-12-27/sprint-paired/integrated.json.gz) — decompressed SHA-256 `aaff423f40e401b74cbccb42f0a6717fda75257c36ea136708a3ae66101f8e51`
- [Per-system paired summary](results/2026-12-27/sprint-paired/paired-summary.json)

The baseline and integrated run logs are saved beside these files. Synthetic materials only; no user database or model API call was used. Existing published benchmark numbers are not replaced.
