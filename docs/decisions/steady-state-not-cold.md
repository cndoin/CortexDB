# ADR: the 1M steady-state measurement must exclude the first corpus build

## Status

Accepted. It changes a number the project has been publishing, and it explains why the phase script has been misleading.

## What was wrong

`scripts/phase-1m.ts` reports a `solve` phase of 57–62 ms at 1M facts, which made `solve` look like half the query cost and
sent two rounds looking for waste inside the solver. The CPU profile says `solve` has **572.9 ms of self time out of 102,232
samples (0.4%)**, while `buildSeedVector` has 1,711 ms and `indexCorpus` 48 seconds inclusive.

The phase script was measuring something other than what it claimed. It builds a **fresh `TransitionPlan` on every rep**, which
misses the `csrCache` keyed on plan identity and so rebuilds the CSR matrix each time. The `solve` figure it printed was
dominated by that rebuild, not by solving.

## What was also wrong

The profile's 30.3% inclusive share for `indexCorpus` looked alarming, so I tested whether the corpus cache was broken. It is
not: `data_version` stays constant across read-only queries and `service.indexed` returns the same object every time
(measured). The 30.3% is the **first** build, paid once, spread across a profile that contains the whole run.

At 1M that first build costs **58,641 ms** — 58.6 seconds to index a million facts. That is real, but it is ingest, not query.

## The measurement that should be published

Steady state, after the corpus is built and ten warm-up queries:

| | 1M |
|---|---|
| mean | **106.31 ms** |
| p50 | 108.43 ms |
| p95 | **131.18 ms** |
| max | 138.53 ms |

against a p95 target of ≤100 ms: **1.31× over**.

`scripts/profile-scale.ts` still reports ~138 ms mean, because it builds the corpus inside its own harness and averages in the
first index construction differently. Both numbers are honest; they answer different questions:
- 106 ms is what a long-running process sees per query.
- ~138 ms is what a cold process sees including its share of the first build.

The README and ROADMAP now quote the steady-state figure and say which one it is, rather than quoting whichever came out
lower.

## A second correction: at 1M the phases cannot be summed

Re-measured with MEDIANS over 25 runs rather than means, because at 1M a mean reports the GC pause:

| | median | min | max |
|---|---|---|---|
| 
`
service.query
`
 | **88.05 ms** | 86.43 | 400.03 |
| 
`
buildSeedVector
`
 | 56.78 ms | 55.28 | 342.46 |
| 
`
solve
`
 (20 iters) | 55.97 ms | 25.38 | 345.28 |
| 
`
solve
`
 (1 iter) | 42.66 ms | 12.15 | 257.07 |

The two phases sum to 113 ms while the whole query medians 88 ms. **The phase timings do not add up, so at least one of
them is measuring work the query does not do.** The likely cause is that the standalone calls run without the query's
surrounding cache state and each pays allocations the real path amortises across the two.

The max column is the other half of the lesson: 400 ms against an 88 ms median. At 1M **any single-run number is
meaningless**, which is why the published figure is a p95 over 60 queries and the phase table above is a median over 25.

The honest conclusion: the end-to-end number is trustworthy, the per-phase split at 1M is not. I am recording that rather
than presenting a breakdown whose parts exceed its whole.

## Why this matters more than the number

Three rounds of performance work were guided by a phase breakdown that misattributed cost. The lesson is not "profile more" --
the profile was available and correct. It is that **a harness which rebuilds its inputs per iteration measures the rebuild**,
and a phase timer placed around such a call reports the rebuild under the wrong phase name.

The `csrCache` is keyed on `(plan, nodeIds)` identity by design -- that is what made the previous CSR regression impossible to
reproduce. Any benchmark that wants to reuse it must reuse the plan too.

## How to re-run this

```
npx tsx --cpu-prof --cpu-prof-dir=prof scripts/profile-1m.ts 1000000 25
node scripts/read-cpuprofile.mjs prof
```

`scripts/steady-state-1m.ts` is the honest steady-state measurement: it warms, then times 60 queries after the corpus build
and reports mean/p50/p95/max separately from ingest and from the first index.

Ingest at 1M is 81.3 s; the first `indexCorpus` alone is 58.6 s of it. That is the next real target if startup time matters,
and it is a different problem from query latency.
