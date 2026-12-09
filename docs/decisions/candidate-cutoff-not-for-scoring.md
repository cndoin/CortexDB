# ADR: the candidate-selection cutoff must not be applied to scoring

## Status

Accepted. Recorded after measuring a proposed optimisation and rejecting it.

## The measurement that made this a question

At 1,000,000 facts, `buildSeedVector` is **96 ms of a 133 ms query** (72%). Inside it, `cosine` is **44.67 ms** across 32,667
candidates, while the two operations I had twice suspected — `corpus.nodes.get` and `corpus.vectors.get` — are **3.93 ms and
4.08 ms**. Each cosine iterates the query's 43 terms and does a `Map.get` in the node's 100-term map: 1.4 million string
hash lookups for a query that keeps one seed.

37 of those 43 query terms are excluded from **candidate selection** for being too common to discriminate (`w:billing`,
`w:timeout`, `w:service` each have df = 300,000 of 300,000). Those 37 terms contribute **1.2% of the dot product**. So 86% of
the lookups appear to produce almost none of the signal, and making scoring consistent with selection looked like a 7×
reduction in the inner loop.

## What the experiment found

Scoring a candidate with only the kept terms is **2.27× faster** (8.01 → 3.53 ms on 5,376 candidates) and produces a
**different answer in 5 of 5 queries**. Not one top-24 seed set survived.

The differences are not near-ties. For `billing timeout service 28571 milliseconds`, dropping the three common words leaves
`28571` and its character trigrams, and the seeds become `fact_198571`, `fact_98571`, `fact_38571` — nodes that share the
**digit string** and nothing else. The query stops being about billing timeouts and becomes a search for a number.

## Decision

The document-frequency cutoff governs **which nodes are candidates**. Scoring uses **every query term**. The two are not
symmetric and must not be made symmetric.

## Why, in terms of what the cutoff is for

The cutoff answers "would this term move a node into the candidate set?" A term in most of the corpus cannot: every node has it,
so including its posting adds the whole corpus and the set stops being a neighbourhood. That is a statement about
**selectivity of membership**.

Scoring answers a different question: "given that this node is a candidate, how well does it match?" There, a ubiquitous term
still carries weight, because the weight comes from tf-idf at query time and from the node's own term frequency, and because a
candidate matching `billing` is more plausibly the billing fact than one that matches only `28571`. The 1.2% of dot product
those terms contribute is 1.2% of a *magnitude*; what matters is 1.2% of a *ranking*, and at the top of a ranking small
magnitudes decide.

The rejected change assumed the two questions were the same question. The measurement says they are not: removing 1.2% of the
dot changed 100% of the answers.

## Consequence for performance work at 1M

The 96 ms in `buildSeedVector` cannot be recovered by pruning terms. It has to come from doing the same arithmetic on better
data structures — narrowing the candidate set without changing which nodes can win — or from not scoring candidates whose
score cannot reach the floor. Both change the answer unless proven otherwise, so both need the same seed-set comparison this
ADR used, not a benchmark delta.

The corollary: **the current 205 ms at 1M is not an artefact of waste.** The work being done is the work the algorithm
requires. Reaching ≤100 ms needs an algorithmic change (an approximate candidate prefilter with a proven recall bound, or a
different seed construction), not a tighter loop.

## How to re-run this

```
npx tsx scripts/dot-from-postings.ts 1000000      # shows 37/43 terms pruned; posting accumulation covers 6
npx tsx scripts/prune-scoring.ts 200000           # shows 0/5 identical seed sets, 2.27x speedup
npx tsx scripts/phase-1m.ts 1000000               # shows the 96 ms / 54 ms split
npx tsx scripts/inside-seed.ts 1000000            # shows cosine 44.67 ms vs lookups 8.01 ms
```

Each of those is reproducible against the committed tree; the numbers above were produced by them, not estimated.
