# Independent synthetic retrieval and policy probe (December 27, 2026)

This complements, but does not replace or change, the paired fixed-seed sparse regression report. It exercises a separate, explicitly authored 13-node mixed Chinese/English dataset and a separate one-node negative control. Data are synthetic engineering examples, not production observations, real customer memories, or a measured neural-model evaluation. The probe is a small correctness/boundary check; **45/46 checks passing is not a general retrieval accuracy statistic**.

## Reproduce

Runtime: Node 24.24.0 / Linux x64, repository's locked dependencies. The probe uses the final core `0af4039b72d39449955a33d67bcb1f684316b461` plus the two narrow corrections `a884725efdbb2b23da454aa67962f03759a22732` (HNSW dimension cache) and `e51872ac477dfbc80bcd120ff4930c18c23f21f1` (answerability explanation only). It creates a temporary SQLite database, pins the validity clock to March 2025, explicitly fixes node IDs, closes/reopens the database, and removes it upon completion. No model download, network API or user database is used.

```sh
node --import tsx scripts/evaluate-retrieval-sprint-independent.ts > /tmp/cortex-independent.json
```

The archived [raw result](results/2026-12-27/sprint-independent/raw.json) has SHA-256 `59644421c07fdac38e0774cfc78ab7a21a0ab532d36b0e1a3c9e0dbea63352cf`. Two independent fresh-DB runs on this machine gave byte-identical output. No threshold or ranking was tuned to this fixture. Two observational cases are reported separately from pass/fail checks.

## Observed results

| Independent check | Observed | Qualification |
| --- | ---: | --- |
| Three half-open validity boundaries × six retrieval modes | 18/18 | Expected historical version returned, both other versions excluded |
| Chinese historical query × six retrieval modes | 6/6 | Old Chinese fact present, replacement absent |
| Historical context × six modes | 6/6 | Historical fact and all 3 current trusted rules retained; no retired rule, AI-inferred rule, or adjacent historical version treated as current policy/fact |
| Retired vocabulary **with live distractor** | 5/6 | Blended/routed/lexical/graph/hybrid returned live terminal; default auto missed it (see below) |
| Full-response policy budget, 75–6000 estimated tokens | 7/7 | Each incomplete policy result says INFEASIBLE; both sufficiently funded results FITS with all 3 rules |
| Cross-language path/scope with hand-authored 5D test vectors | 3/3 | Semantic/hybrid/routed return only the expected live terminal under `topic=ops`; all explicitly report HNSW small-corpus exact fallback. This is path correctness, not a language-model quality result |

The two threshold-distinct rules (two vs three independent reviewers) are intentionally conflicting/overlapping policy clauses. The compiler preserves both rather than deduplicating them; this does **not** prove automated conflict resolution. The separate policy/conflict subsystem remains responsible for determining applicability and enforcement.

### Budget evidence (estimated response tokens)

| Requested | Returned | Rules retained | Omitted items | Verdict | Reported deficit |
| ---: | ---: | ---: | ---: | --- | ---: |
| 75 | 85 | 0 | 5 | INFEASIBLE | 10 |
| 150 | 123 | 0 | 5 | INFEASIBLE | 1 |
| 250 | 222 | 1 | 4 | INFEASIBLE | unknown |
| 500 | 341 | 2 | 3 | INFEASIBLE | unknown |
| 1000 | 582 | 2 | 1 | INFEASIBLE | unknown |
| 3000 | 1551 | 3 | 0 | FITS | n/a |
| 6000 | 1551 | 3 | 0 | FITS | n/a |

The smallest budget is below even the diagnostic envelope; it returns a clear infeasibility report whose estimate exceeds that request, not a claim of a successful capped context. The 150-token row cannot fit the required policy even though its diagnostic response is less than 150. `null` deficit in the archived output is an unmeasured exact required budget, not zero missing policy. The estimator is not a model-specific tokenizer in this run. No actual LLM completion was evaluated.

### Actual retrieval boundary: distractor blocks default-auto redirect

The fact named `kestrel violet archive nomenclature` was replaced twice (`meridian silver ledger` then `sapphire quartz repository`). A separate live hobby fact, `violet archive photography club`, shares two old terms. In the current-time query for old terminology, default `auto` returned the hobby distractor, did not retrieve the true terminal, and reported `WEAK` (plan `lexical`, `entity`, `guardrail`). Its conservative terminal rescue condition activates only when no non-rule fact hits. The other five evaluated modes returned the terminal. Thus this release does not guarantee perfect vocabulary migration recovery amid live distractors; automatic promotion was not expanded on the basis of this one case. Explicit historical reconstruction and current replacement lookup remain separate tasks.

### Actual confidence boundary: partial term coverage is not entailment

In the independent one-rule store, query `credentials price` retrieves a rule about not sharing credentials. The existing calibrated heuristic still labels it `ANSWERABLE` because term coverage is 0.5 (above its 0.34 floor) and no measured signal fires. It nevertheless lacks `price`; only one candidate exists, so no ranking margin can be measured. The corrected explanation explicitly reports that missing term and unmeasured margin and says it does not establish every requested fact. The verdict threshold, score and ranking have not been changed. Do not treat this heuristic as proof that a requested price exists. A separate broader query `nonexistentzz credentials price` reports `WEAK` and names two missing terms.

## Native index boundary

The separate automated regression `tests/hnsw-dimension-cache.test.ts` discovered a concrete correctness failure on 0af4039: with the same 800-entry test map containing both 3D and 6D normalized vectors, a 6D query after a 3D query yielded wrong-dimensional native IDs. The fix keys native snapshots by query dimension as well as map identity. The regression also verifies intentional exact fallback at 511 and 512 rows, and sparse-eligibility fallback at 513. These tests do not imply native approximate search is always exact or faster; above this cutoff native recall is workload-dependent. No benchmark data or thresholds were changed.

### Independent native-neighbour probe across the 512-row boundary

A separate optional script compares HNSW candidate-pool exact reranking against an exhaustive top 10 on deterministic, unclustered 48-dimensional normalized vectors. Query vectors are independently generated and not copies of stored vectors. Five corpus sizes × three independently built graphs × four queries × three eligibility predicates gives 180 cases. No wall-clock timing or end-to-end retrieval/semantic quality is measured. The reference-computed exact fallback rows confirm the `undefined` fallback signal; routed exact execution is independently covered by the automated index tests.

```sh
node --import tsx scripts/evaluate-hnsw-boundary-independent.ts > /tmp/cortex-native-boundary.json
```

On this native-installed run, the [raw diagnostic](results/2026-12-27/sprint-independent/native-boundary.json), SHA-256 `1f8d296d27f7f16a667ddf0188d9c821da7c68fc8cb24be1b2ab2fbb2d7b13b6`, records every exact/returned top list, missing nearest-neighbour ID, and scope/score validation outcome. Native graph construction can vary across runs; repeat results need not be byte-identical.

| Corpus rows | Native cases | Explicit fallback signals | Native recall@10 mean (minimum) | Missing exact top-10 IDs |
| ---: | ---: | ---: | --- | ---: |
| 511 | 0 | 36 | n/a | n/a |
| 512 | 0 | 36 | n/a | n/a |
| 513 | 24 | 12 | 97.50% (80%) | 6 |
| 768 | 24 | 12 | 100% (100%) | 0 |
| 1024 | 24 | 12 | 98.33% (90%) | 4 |

All 72 native cases had valid top-10 eligibility and exact cosine rescores; 9 native cases missed one or more exhaustive neighbours (10 misses across 720 reference positions, observed mean 98.61%). The 108 fallback signals are **not counted as native recall**. Above 512 rows, the sparse-scope probe (only every 127th ID eligible) fell back rather than claiming a sufficient native pool. This sample demonstrates the residual approximate-search tradeoff and why an exact fallback must be identified as exact. It does not guarantee 98.61% recall on other distributions, dimensions, query counts, versions or hardware, nor establish the cutoff's speed advantage. No implementation threshold, ranking or comparison score was changed from this measurement.
