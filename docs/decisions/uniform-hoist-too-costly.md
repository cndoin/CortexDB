# ADR: hoisting uniform query terms is correct, bit-identical, and 52× too slow to ship

## Status

Rejected. Reverted. Recorded because the mathematics is sound, the identity holds exactly, and the reason it fails is not in
the algebra at all — which is precisely the kind of result that gets rebuilt if it is not written down.

## The observation

A query-only CPU profile at 1,000,000 facts (400 queries, profiler started after ingest and warm-up) attributes the query as:

| self time | share |
|---|---|
| `buildSeedVector` | **66.8%** (31,161 ms of 46,617 sampled) |
| `query @ service.ts` | 10.3% |
| `solve` | 7.6% |
| GC | 6.9% |
| `decayWeight` | 5.6% |

`buildSeedVector` walks 43 query terms against 32,667 candidates. Most of those terms never match, because they are the terms
the document-frequency cutoff excluded from candidate selection.

Some of those pruned terms appear in **every** node with the **same** weighted value. For such a term `q_i · v_i` is one number
for the entire query, so the dot product could be computed without ever looking that term up per candidate:

```
dot(node) = Σ over all query terms of q_i · v_i(node)
          = Σ over uniform terms (a per-query constant) + Σ over the rest
```

## The measurements that made it look real

At 200,000 facts, 97 of the 150 pruned terms are uniform-universal. Across four queries the hoistable share of the dot product
was **57.0% / 68.4% / 80.8% / 81.3%**, and the "constant" took **exactly one distinct value across all candidates** in every
query — so it really is constant.

The premise was then checked directly rather than inferred: for `billing timeout service 28571 milliseconds`, **12,150 of
12,150 candidates contained all 38 uniform terms**, none missing any. If even one candidate had been missing one, the constant
would have been wrong for that candidate.

## The implementation, and the two failures it went through

**First attempt: wrong.** Folding the uniform terms into a single `uniformContribution` added before the loop changed the
summation order, and floating-point addition is not associative. 158 of 80 query lines differed in their last digits. Rankings
and iteration counts were identical, which is exactly why this needed a hash comparison rather than a ranking comparison.

**Second attempt: right.** Keep the per-term loop and its order completely unchanged; only replace the *lookup* with a known
value for uniform terms:

```
other = entry[2] !== null ? entry[2] : vector.terms.get(entry[0]);
```

Verified bit-identical: 80 queries over two corpora, scores to 17 significant digits, iteration counts and residuals, identical
SHA-256 to the baseline.

## Why it was rejected anyway

Measured on the committed tree at 1,000,000 facts, 60 steady-state queries:

| | median | p95 |
|---|---|---|
| before | 98.46 ms | 124.66 ms |
| with the hoist | **5,128.54 ms** | 5,224.49 ms |

**52× slower.** A clean run by the harness's own contamination check, so this is the query path, not GC.

The cost is in *establishing* uniformity: deciding that a term is uniform requires reading its **entire posting list** — at 1M
that is a million vector lookups **per candidate term, per query**. The per-candidate saving is one hash probe. The check is
five orders of magnitude more expensive than the thing it removes.

The saving would only exist if uniformity were computed **once** and cached, which means it has to be invalidated on every
write. That is a real design, but it is a different project from "one more line in the hot loop", and without an invalidation
story it is simply a wrong cache. Not attempted here.

## What this establishes

- The query-only profile is the one to trust: `buildSeedVector` is 66.8% of a steady-state query, `solve` is 7.6%. Two rounds
  spent looking inside `solve` were spent in the wrong place, and this is now measured rather than suspected.
- "Mathematically equivalent and bit-identical" is **not sufficient** to ship. The check has to be cheaper than what it saves.
- The hoistable share being 57–81% is a real property of this corpus and is worth knowing, but on its own it prices the
  *opportunity*, not the *achievable* saving.

## How to re-run this

```
npx tsx scripts/profile-queries.ts 1000000 400 q.cpuprofile   # profiler starts after ingest
node scripts/read-cpuprofile.mjs q.cpuprofile                 # 66.8% buildSeedVector
npx tsx scripts/uniform-term-hoist.ts 200000                  # 97 of 150 uniform; 57-81% share; CONSTANT
npx tsx scripts/steady-state-1m.ts 1000000 60                 # the latency this would have to beat
```
