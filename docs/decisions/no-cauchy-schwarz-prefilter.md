# ADR: no Cauchy-Schwarz prefilter is available for the seed search

## Status

Accepted, and it is a negative result. Recorded because two correct bounds were built and both saved nothing, and without this
record the next attempt would rebuild them.

Supersedes nothing; extends `candidate-cutoff-not-for-scoring.md`, which established that the cheap partial score cannot be
*used* as the score. This ADR establishes that it cannot be used as a *bound* either.

## Why a bound was the obvious next move

The previous ADR left the 1M target with one legitimate direction: narrow the candidate set **without changing which nodes can
win**. At 1,000,000 facts `buildSeedVector` is 96 ms of a 133 ms query and `cosine` is 44.67 ms of that, across 32,667
candidates. If a provable upper bound on a candidate's similarity could be computed from the 5–7 terms that survive the
document-frequency cutoff, most of those 32,667 cosines could be skipped with the top-24 seed set guaranteed unchanged.

That is exactly the shape of algorithm the target needs, so it was worth building properly.

## Bound 1

Splitting the dot product at the cutoff, `dot = dot_K + dot_P`, and applying Cauchy-Schwarz to the pruned part:

```
dot_P <= |q_P| * |v_P| <= |q_P| * |v|
sim   <= dot_K / (|q||v|) + |q_P| / |q|
```

Correct, and the second term is a constant for the query. Measured on 42,590 candidates across 6 queries: **0 skipped**, top-24
identical 6/6.

## Bound 2

Bound 1 wastes the fact that a candidate's norm is known. Since `|v_P|² = |v|² − |v_K|²`:

```
sim <= (dot_K + |q_P| * sqrt(|v|² − |v_K|²)) / (|q| * |v|)
```

This one discriminates, because a candidate whose kept-term mass accounts for most of its norm gets a tight bound. Measured on
39,079 candidates across 5 queries: **0 skipped**, top-24 identical 5/5.

## Why both fail, measured rather than argued

The feasibility script reports, per query, the bound floor and the score it must undercut:

| query | \|q_P\| / \|q\| | best | 24th | bound can prune? |
|---|---|---|---|---|
| the billing timeout for service … | 0.1174 | 0.8286 | 0.0306 | no |
| retry policy exponential cluster … | 0.5426 | 0.6204 | 0.0298 | no |
| billing timeout service … milliseconds | 0.4807 | 0.7457 | 0.0222 | no |
| which service has timeout … | 0.8461 | 0.4025 | 0.0114 | no |
| cluster … retry | 0.6441 | 0.5488 | 0.0155 | no |
| the billing timeout for service … | 0.1164 | 0.8159 | 0.0327 | no |

The bound floor `|q_P|/|q|` ranges 0.12–0.85. The 24th-best score, which a bound must fall below to prune, is 0.011–0.033.
**The floor is one to two orders of magnitude above the threshold in every query.** No tightening of the `dot_K` term can
close that gap, because the gap is the constant term.

The second measurement explains why the residual form could not help either: the mean `|v_P|/|v|` over candidates is **0.998**.
A candidate's norm lives almost entirely in terms the cutoff discarded, so `sqrt(|v|² − |v_K|²)` is essentially `|v|` and
bound 2 collapses back into bound 1.

## The structural reason

The cutoff prunes terms with document frequency above 5% of the corpus. On this corpus the query's common words
(`billing`, `timeout`, `service`, their bigrams) appear in **every** node, so they are pruned — and being universal, they carry
most of the query's tf-idf mass after normalisation. The pruned set is therefore a large fraction of the query norm, while the
retained set is a small, highly specific fraction (`w:28571`, `b:service_28571`) whose postings are tiny.

So the query is, numerically, mostly made of terms that cannot discriminate. Any bound that must assume arbitrary values for
those terms is forced to wait for them. That is a property of the corpus and the query shape, not of the algebra.

## Decision

Do not implement a Cauchy-Schwarz prefilter for the seed search. The family is unavailable here, and shipping one would add a
branch that never fires while creating the impression that the cost had been addressed.

The 1M target stays unmet at 205.1 ms mean / 229.5 ms p95 against ≤100 ms. Reaching it needs a change that does not depend on
bounding the pruned terms — for instance a different seed construction, or accepting an approximate seed with a measured recall
loss reported as a LOSS, in the same way the benchmark already reports two LOSS verdicts rather than hiding them.

## Consequences

- The candidate loop's cost is irreducible *by bounding*. It remains reducible by making `cosine` cheaper per candidate, which
  does not change the answer — a different avenue, not attempted here.
- A future attempt at an approximate prefilter must report recall against the exact top-24, not a latency delta. The scripts
  below exist so that comparison is a command rather than a claim.

## How to re-run this

```
npx tsx scripts/bound-prefilter.ts 200000      # bound 1: 0/42,590 skipped, 6/6 identical
npx tsx scripts/tighter-bound.ts 200000        # bound 2: 0/39,079 skipped, 5/5 identical
npx tsx scripts/bound-feasibility.ts 200000    # the table above: 0/6 queries are viable
```
