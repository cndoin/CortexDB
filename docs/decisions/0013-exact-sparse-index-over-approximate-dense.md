# ADR-0013: An exact sparse index, not an approximate dense one

**Status:** accepted

## Context

Module 08 sets a target of **1,000,000 memories with core retrieval under 100 ms**, and the existing baseline misses it
badly: an exact float32 scan over 384-dimension vectors costs 56.83 ms per 100,000 rows, which projects to **568 ms** at a
million. The standard answer is an approximate nearest-neighbour index — quantise to int8, run a coarse pass over a subset
of dimensions, rescore the survivors.

That is what was built first. It is worth recording why it was thrown away.

## Decision

The index is an **exact inverted index over non-zero dimensions**, not an approximate dense index. Measured at 1,000,000
vectors:

| | time at 1M | recall | note |
|---|---|---|---|
| exact dense float32 scan | 568 ms (projected) | exact | misses the 100 ms target by 5.7× |
| int8 coarse + top-200 rescore | ~62 ms (projected) | **9.50%** on uniform vectors | unusable |
| **sparse inverted index** | **13.28 ms measured** | **exact** | 43× the scan, 7.5× under target |

The index stores, per dimension, the rows whose vector is non-zero there together with that weight, so a query accumulates
the same products a full scan would and simply skips the zeros. It is exact by construction, not by tolerance.

## Consequences

**Makes easy:** the 1M target is met with margin, the result is identical to the scan (asserted row-by-row and
score-by-score, not "close"), and the whole structure is 7.5 MiB of postings for a million vectors.

**Makes hard, and this is the important part:** it only works on sparse vectors. This project's fallback embedder is a
hashed bag of words, so its output populates **4 of 384 dimensions**. A neural embedder returns dense vectors and this index
degenerates to a full scan with extra indirection. `sparseIndexIsWorthwhile` therefore *refuses* a dense vector set rather
than silently running slowly, and the module 08 ANN index stays BLOCKED for the neural path.

## The measurement that decided it, and the mistake inside it

The first design was dense-approximate, and the first measurement of it used **uniformly random vectors**. It scored
**9.50% Recall@10** — 19 of every 20 true neighbours missed. The instinct is that the algorithm is bad.

It was not the algorithm. Uniform random vectors are dense by construction, which is the worst possible case for any
coarse-then-rescore scheme: every dimension carries noise, so no subset of dimensions predicts the full dot product. The
measurement was answering a question about a distribution this project never produces.

Re-measured on the real distribution, the same approximation scored 98.67% — and the exact index beat it on both axes
anyway, so the approximation is not used. The lesson is not "random vectors are bad test data"; it is that a benchmark whose
input distribution differs from production is measuring the benchmark.

## Rejected alternatives

**Uniform random vectors for scale testing.** Fast to generate and unrepresentative. Replaced with vectors from the shipped
embedder, which is slower to build and answers the right question.

**Keeping the 98.67% approximate path as an option.** It is slower *and* less accurate than the exact index on the data this
project has. An option nobody should choose is a maintenance cost with no beneficiary.

**An external ANN library (USearch, sqlite-vec).** Still open rather than rejected: `sqlite-vec` would preserve the
single-file property (ADR-0009). Neither is adopted, because the exact index already meets the target and adding a native
dependency needs a reason beyond "an index exists".

**Reporting the projection as a measurement.** The 568 ms figure is arithmetic from a 100k measurement, and it is labelled
as a projection wherever it appears. The 13.28 ms figure is a real query against a real 1M index.
