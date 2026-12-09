---
name: Algorithm or measurement proposal
about: A new ranking, propagation or evaluation idea
title: ""
labels: algorithm
---

## The claim

<!--
One sentence stating what should be true. "Adding factor X improves multi-hop recall" is a claim. "Factor X
would be interesting" is not, because nothing can be checked.
-->

## Why the current behaviour is wrong or insufficient

<!-- Concrete, with an example that fails today. -->

## How it would be measured

- **Corpus:** which data, and why it can discriminate. Note that the 510-query regression corpus is a
  functional graph (out-degree ≤ 1), so every transition row normalises to 1.0 and a weight matrix cancels
  exactly. Ten configurations produced identical numbers to two decimal places on it.
- **Baseline:** what it is compared against, with the same budget and the same filtering.
- **What would falsify it:** the result that would make you abandon the idea.

## Reference implementation

<!--
An exact or brute-force version the fast path can be checked against. If the idea cannot be stated exactly,
that is worth saying here too.
-->

## Ablation

<!-- What gets turned off to isolate the contribution. -->

## Honest expectations

<!--
If you expect this to show no measurable contribution, say so now. `ABLATION_RESULTS.json` records exactly
that for four of the five transition factors, and a recorded negative is worth more than an unrecorded guess.
-->
