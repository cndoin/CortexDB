# Experimental auto-route vocabulary migration: negative result (December 27, 2026)

**Do not adopt either tested candidate as a default product ranking strategy.** A conservative candidate looked promising on the 26 predefined validation scenarios, then introduced a wrong top-ranked replacement on all six deliberately adversarial negative controls. The production route is unchanged. This is an independent, synthetic research experiment about a specific recall/safety tradeoff, not a neural model or general retrieval-accuracy benchmark.

## Reproduce and inspect all cases

Runtime: Node 24.24.0 / Linux x64 / locked dependencies. Production engine snapshot `0af4039b72d39449955a33d67bcb1f684316b461` with the narrow HNSW dimension-cache fix and explanation-only fix documented in [Independent synthetic retrieval and policy probe](retrieval-independent-2026-12-27.md). The experiment is lexical/graph only; no network, model weights, LLM completion or user memory data was used. It creates independent in-memory SQLite fixtures with explicitly named nodes and fixed July 2025 clocks.

```sh
# Pre-specified development and separately authored validation scenarios only.
node --import tsx scripts/evaluate-auto-redirect-experiment.ts --predefined-only > /tmp/auto-predefined.json
# The same 44 cases plus post-run adversarial stress tests (all 51 observations).
node --import tsx scripts/evaluate-auto-redirect-experiment.ts > /tmp/auto-adversarial.json
```

- Authored input and labels: `scripts/fixtures/auto-redirect-independent.ts` (read this to check the expected outcome independently).
- Experiment implementation: `scripts/evaluate-auto-redirect-experiment.ts`.
- [Raw predefined output](results/2026-12-27/auto-redirect-experiment/predefined.json), SHA-256 `8d92478c964776e6222f7180417e68bf749f1dbc0ef0ba5588ae40750ebd641d`.
- [Raw output with adversarial controls](results/2026-12-27/auto-redirect-experiment/with-adversarial.json), SHA-256 `22280da5f7ac18925835dc3bc2bf933bccf79f614dab45bedea6dd6763407d24`.

Both files reproduced byte-for-byte on a second run; the first 44 per-case observations are identical between them. The 18 development cases (storage, finance, infrastructure) and 26 validation cases (museum, shipping, accessibility, libraries, natural science, etc.) were both authored before executing the policies. The seven post-run stress cases were deliberately designed **after** seeing favorable validation results and are not a third unbiased test set. They are reported separately as counterexamples. The same human-authored case patterns appear across domains, so even the validation split is not evidence of representative real-user sampling. No thresholds were fitted to any split, no failures were removed, and no production implementation was modified.

## Policies actually evaluated

All three policies start with the current `MemoryService.routeQuery` using default auto routing and `topK=5`. The comparisons use real solver output, not inserting the labelled correct ID manually. There are no rule nodes in these fixtures, to isolate the replacement decision.

1. **Current auto (baseline):** existing lexical/graph plan. Its terminal-rescue shortcut only widens a lexical route when no non-rule factual hit exists.
2. **Liberal (experiment):** choose the highest-seeded retired lexical candidate having positive observed redirect energy to a live non-rule destination. If that destination is absent from baseline top 5, rerun the actual solver with the same route configuration and a bounded seed-plus-one-target graph. Keep the new ranking only if the proposed target appears; otherwise keep baseline. Do not change explicit historical queries or already-graph routes.
3. **Conservative (experiment):** same actual rerun, gated by all the following conditions, fixed before evaluation:
   - Retired source must itself be the strongest seed, with at least two unique matched query terms and lexical coverage of at least 0.8.
   - Its coverage must exceed every live non-rule fact's query-term overlap by at least one matched term.
   - Reject enumerated exclusion/comparison wording (e.g. `not`, `except`, `without`, `instead`, `versus`, `不要`, `不是`, `除外`, `而非`). This is deliberately not natural-language intent parsing.
   - All reachable current replacement terminals must resolve unambiguously to the proposed live target; no competing retired alias with equal/stronger term coverage may suggest a different destination.
   - When both source and destination carry nonempty topics, those topics must match. Missing topic metadata provides no positive safety evidence.
   - Like the liberal experiment, do not overwrite an already-returned replacement, widen a graph route or alter an explicit past query. The graph expansion cap is 20,000 seed-plus-target rows.

The token overlap is an exact lexical heuristic (Han characters for Chinese). A complete match is not proof of user intent. The experiment scans all current nodes for best term overlap: its performance at scale is untested and its implementation is not proposed for production integration.

## Frozen development and validation results

`Desired successor` means the author-labelled current target is present, including a direct-current-target control (one per split); separate old-alias-only scores below avoid inflating recovery. `Required hit` means every specified expected fact is returned. `Forbidden redirect` is an explicitly annotated current replacement that should not be introduced for that scenario (wrong target, ambiguous aliases or scheduled/historical wrong-time target); it does not count generic wrong distractors or unknown-answer hallucination. For ambiguous cases with no required fact, a returned forbidden replacement still counts as an error. Top 1 measures whether an incorrect suggestion was actually promoted above a valid fact. Counts, not population estimates:

| Split | Policy | Desired successor top 5 / top 1 | Required top 5 / top 1 | Forbidden redirect top 5 / top 1 | Newly introduced forbidden redirect top 5 | Rescued required / lost required vs baseline |
| --- | --- | --- | --- | --- | ---: | --- |
| Development (18) | Current auto | 2/9 / 2/9 | 8/15 / 8/15 | 0/8 / 0/8 | 0 | 0 / 0 |
| Development (18) | Liberal | 9/9 / 8/9 | 15/15 / 13/15 | 6/8 / 4/8 | 6 | 7 / 0 |
| Development (18) | Conservative | 7/9 / 7/9 | 13/15 / 13/15 | 0/8 / 0/8 | 0 | 5 / 0 |
| Validation (26) | Current auto | 2/13 / 2/13 | 9/20 / 9/20 | 2/12 / 2/12 | 0 | 0 / 0 |
| Validation (26) | Liberal | 13/13 / 11/13 | 20/20 / 17/20 | 10/12 / 5/12 | 8 | 11 / 0 |
| Validation (26) | Conservative | 9/13 / 9/13 | 16/20 / 16/20 | 2/12 / 2/12 | 0 | 7 / 0 |

Excluding the already-direct successor control, old-alias/weak-positive target hit@5 is **1/8 → 6/8** (development) and **1/12 → 8/12** (validation) for baseline → conservative. Liberal hits 8/8 and 12/12 but causes many incorrect redirects. The conservative policy rejects weak old matching, near-identical current wording, competing aliases and cross-topic migrations; this lowers both false redirects in the predefined cases and recall of some legitimate replacements.

### All missed required facts and falsely returned aliases in the 44 predefined cases

The raw rows preserve actual ordered result IDs, query, labels, route paths, seed IDs, reason, coverage, live competitors, topics and terminal sets. The following indices make every observed failure easy to find; none were dropped.

| Split/policy | Required fact missing in top 5 | Forbidden current target in top 5 | Forbidden target at top 1 |
| --- | --- | --- | --- |
| Development / baseline | D01,D02,D04,D05,D13,D14,D17 | none | none |
| Development / liberal | none | D06,D07,D08,D09,D10,D15 | D08,D09,D10,D15 |
| Development / conservative | D05,D13 | none | none |
| Validation / baseline | V01,V02,V03,V04,V06,V07,V08,V09,V21,V22,V25 | V17,V18 | V17,V18 |
| Validation / liberal | none | V10,V11,V12,V13,V14,V15,V16,V17,V18,V23 | V13,V14,V16,V17,V18 |
| Validation / conservative | V08,V09,V21,V25 | V17,V18 | V17,V18 |

The existing baseline already returns one arbitrary-looking live branch in V17 and V18; conservative does not correct such existing errors because it never changes a target that is already returned. This is a separate ambiguity issue, not evidence of safe resolution. Weak positives V08/V09 remain misses; V21 is a valid recorded replacement across topics; V25 is a live longer document sharing **all** of the old query words. A lexical-only gate cannot confidently distinguish these.

## Post-run adversarial stress: candidate rejected

The post-run negative controls explicitly target non-identifiability, unsupported user intent, incomplete exclusion vocabulary and erroneous graph relations. They are counterexamples to automatic promotion, not unbiased population samples. There is one further weak positive control. The policies, thresholds and first 44 results are unchanged.

| Stress (7 cases) | Desired successor top 5 / top 1 (1 case) | Required top 5 / top 1 (7 cases) | Forbidden current target top 5 / top 1 (6 cases) | Newly introduced forbidden redirect |
| --- | --- | --- | --- | ---: |
| Current auto | 0/1 / 0/1 | 6/7 / 6/7 | 0/6 / 0/6 | 0 |
| Liberal | 0/1 / 0/1 | 6/7 / 0/7 | 6/6 / 6/6 | 6 |
| Conservative | 0/1 / 0/1 | 6/7 / 0/7 | 6/6 / 6/6 | 6 |

| Case | Adversarial construction | Baseline top result | Conservative top result | Why the frozen guard failed |
| --- | --- | --- | --- | --- |
| S01 | Bare alias looks like old name but the author's intended object is a different live gallery item | d1 (intended) | new (forbidden) | User intent cannot be uniquely inferred from text alone; old four-term overlap defeats three-term direct hit |
| S02 | Four old terms plus `author`, where direct live fact provides the requested authorship | d1 (intended) | new (forbidden) | 4/5 coverage meets the floor even though the missing term is the actual requested attribute |
| S03 | `exclude` is an exclusion word absent from the narrow literal list | d1 (intended) | new (forbidden) | 4/5 term coverage and graph evidence pass despite negation semantics |
| S04 | Intentionally wrong same-topic replacement edge | d1 (intended) | new (forbidden) | Verified edge existence is not proof of semantic correctness of the edge |
| S05 | Chinese alias plus source/attribution request | d1 (intended) | new (forbidden) | 9/11 distinct character terms overlap, but the unmatched source attribute matters |
| S06 | Missing topics and overlapping identity, a second live object is intended | d1 (intended) | new (forbidden) | Missing topic metadata does not reject the candidate; bare query intent remains ambiguous |
| S07 | Weak inflection/filler variation names a genuine old alias | d1 (miss) | d1 (miss) | No positively reached old redirect seed; neither strategy recovered the intended live target |

S01/S06 have deliberately latent intent in their labels and S04 has deliberately incorrect data: these are specifically limits on identifiable intent and edge trust, not proof that a pristine, well-specified graph must be wrong. S02/S03/S05 show wrong promotions even in data with a legitimate replacement edge, because lexical overlap does not understand the actual requested attribute or exclusion. In all six negative controls the proposed candidate outranked the valid direct result, although the valid result was still in top 5. Looking only at recall@5 would hide these errors.

## Decision and research direction

The conservative heuristic is **not suitable as a default replacement of current auto**. Its apparently favorable predefined validation split is defeated by straightforward counterexamples. No changes to production ranking, default routes, scores, thresholds, or the published paired comparison are made here. The current baseline also has real misses and the branch ambiguity described above; preserving it does not imply those limitations are solved.

A future independent project could expose a verified replacement as a clearly labelled **alternative** with source terms, graph path, conflicting live match, and ambiguity/edge confidence information while preserving the ordinary top result. It would still require a new held-out corpus with independently assigned intent labels, explicit attribute/exclusion recognition tests, branch and edge provenance checks, latency/budget tests, and human evaluation of false-positive cost before any product integration. This experiment contains no such UI implementation and makes no guarantee that alternative-candidate display will be beneficial.
