# ADR: buildSeedVector's cost is the walk itself, and ordering it by locality does not pay

## Status

Accepted. One change was implemented, measured, found to give no reproducible benefit, and reverted. This records the
measurements so the next attempt starts from them instead of repeating them.

## The measurement that displaces the previous hypothesis

The query-scoped profile (`scripts/profile-queries.ts`) puts `buildSeedVector` at 66.8% of a steady-state query at 1M facts. This
round priced that 66.8% on the REAL corpus with medians:

| cost | median |
|---|---|
| `buildSeedVector` (the whole function) | **56.66 ms** |
| the 42-term cosine walk only | **31.29 ms** |
| `score + push` into an array (allocation) | 29.92 ms |
| `seedWeight` per candidate (32,667 calls) | 6.37 ms |
| `corpus.nodes.get` per candidate | 4.27 ms |
| `corpus.vectors.get` per candidate | 4.13 ms |
| sort + slice(24) | 0.75 ms |

The walk is the largest single item, at **22.8 ns per probe**. Two things were checked about that figure and both came back
negative:

**A cheaper lookup layout is worse.** A synthetic replica of the inner loop — same counts, same shapes — measured 11.4 ns per
probe with `Map<string, number>`. Precomputed integer keys with a linear scan measured **0.37x**, i.e. 2.7x slower. There is no
layout win available here.

**`Date.parse` is not the cost.** `decayWeight` calls it per candidate, 32,667 times per query, which looked like an obvious
target. Measured in isolation: **1.87 ms** of the 6.37 ms that `seedWeight` costs, and `seedWeight` is 11% of the function.

## The locality experiment

The real walk costs 1.9x the synthetic replica for identical arithmetic. The synthetic Maps are allocated back to back; the real
ones are scattered through ~13 GB of heap, interleaved with a million nodes, a million vectors and a three-million-entry inverted
index. If locality is the cause, traversal ORDER must matter. Measured, same walk, same candidates:

| order | median |
|---|---|
| the candidate set's own order | 36.85 ms |
| sorted by id (allocation-adjacent) | **31.55 ms** |
| randomly shuffled | 47.80 ms |

**51.5% spread.** Locality is real, and visiting in id order is measurably the cheapest of the three.

## The change, and why it was reverted

Sorting `candidateIds` before the loop, for candidate sets over 2,048. It cannot change a score — the loop accumulates into
`scored`, which is then sorted by (score desc, id asc), so traversal order is not part of the result. Verified bit-identical
rather than argued: 80 queries over two corpora, scores to 17 significant digits, iteration counts, residuals, identical
SHA-256.

Measured at 1M, three runs:

| | median | p95 |
|---|---|---|
| before | 95.40 ms | 112.15 ms |
| with the sort | 97.56 / 96.27 / 94.30 / 93.74 ms | 117.27 / 115.92 / 116.68 / 118.57 ms |

The median moved by less than the run-to-run spread and **the p95 moved the wrong way**. Reverted.

## Why the experiment's 51.5% did not transfer

The experiment shuffled the candidate set to create the worst case. A real query's candidate set is *already* close to
allocation order, because it is produced by walking posting lists that were themselves built in insertion order. So the real
input sits near the good end of that 51.5% already, and sorting an almost-sorted array recovers almost nothing — while paying
0.75 ms to do it.

That is the transferable lesson: **a spread measured between best and worst case says nothing about the gain available from the
case you actually start in.** The experiment was not wrong, it answered a different question than the one that mattered.

## What is established

- `buildSeedVector`'s floor is the 42-term walk over 32,667 candidates: 31.29 ms of 56.66 ms, at 22.8 ns per probe.
- That per-probe cost is not layout (int keys: 2.7x worse) and not `Date.parse` (1.87 ms).
- Traversal order does matter in principle (51.5% between extremes) but the real order is already near-optimal, so it is not a
  lever.
- Reducing this cost requires walking FEWER candidates, which is the algorithmic problem closed off by
  `no-cauchy-schwarz-prefilter.md`: the pruned query terms carry 0.12-0.85 of the query norm while the 24th-best score is
  0.011-0.033, so no bound can exclude anything.

## How to re-run this

```
npx tsx scripts/seed-cost-real.ts 1000000    # the per-cost table above
npx tsx scripts/probe-cost.ts                # 11.4 ns/probe synthetic; int keys 0.37x
npx tsx scripts/cache-locality.ts 1000000    # the 51.5% order spread
npx tsx scripts/steady-state-1m.ts 1000000 60
```
