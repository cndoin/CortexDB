# ADR-0014: A published latency figure must be reproducible on the reader's machine

**Status:** accepted

## Context

The plan lists "公开可复现" (publicly reproducible) as one of six strategic pillars, and states the rule directly: 不伪造测试、
Benchmark、性能数据或代码覆盖率 (do not fabricate test, benchmark, performance or coverage data).

Performance numbers are the easiest kind to publish dishonestly **without lying**. A measurement taken on a fast machine, or on
an idle one, or with a warm page cache, or with the profiler's own overhead excluded, is a real measurement of something — just
not of what the reader will experience. The number is neither invented nor correct.

That happened here. `DEVELOPMENT_STATUS.md` recorded a scale table of 10k **1.77 ms**, 50k **9.73 ms**, 100k **21.10 ms**, and
concluded the 100k/20 ms target was "仅超 5%" (over by only 5%). The numbers came from a genuine optimisation commit
(`73d5026`) and were genuine measurements of that change.

Re-measured on this machine:

| N | published | measured now | ratio |
|---|---|---|---|
| 10,000 | 1.77 ms | **3.10 ms** | 1.75× |
| 50,000 | 9.73 ms | **18.30 ms** | 1.88× |
| 100,000 | 21.10 ms | **37.07 ms** (p95 42.68) | 1.76× |

The decisive check was not "is my code slower". It was: **check out the commit that recorded the figure and measure it.** In a
`git worktree` at `73d5026`, that commit's own code costs **45.81 ms** today, so the current tree is not a regression — the
published figures were simply taken somewhere else. Consistent 1.7–1.9× across all three sizes is the signature of a different
machine, not of a code change.

The honest conclusion is worse than "the target is 5% out of reach": it is **1.85× out of reach**, and the memory figure is
further off still — 1,939 MB resident at 100k facts against a stated idle budget of 100 MB.

## Decision

Three rules, applied from now on:

1. **A latency figure in a document is what the repository's own script prints, on an ordinary machine**, with the command
   that produced it named next to it. `scripts/profile-scale.ts` prints the scale curve; the document quotes it verbatim.
2. **A figure that cannot be reproduced is replaced, not annotated.** Keeping the old number with a caveat leaves a reader who
   skims believing it. The replacement records both what was published and what is measured, so the discrepancy is visible
   rather than erased.
3. **Targets are compared as ratios, not as "close".** "仅超 5%" reads as nearly there; "超 1.85×" reads as real work remaining.
   When a target is missed, the miss is stated as a multiple.

## Consequences

**Makes easy:** anyone can run one command and get the numbers the document claims. A regression is then a difference between
two runs of the same script, which is the only comparison that means anything.

**Makes hard:** the published numbers are now unflattering — 100k misses by 1.85×, and memory by an order of magnitude. That is
the point: a figure that cannot be checked is worse than an unflattering figure that can.

**Checked by:** `scripts/profile-scale.ts` for the curve, `npm run measure:index` for the index, `npm run measure:scan` for the
exact scan, and `verify-readme.ts`, which rejects a README that quotes a latency value near a percentile label that is not one
of the measured p50/p99/mean figures. That check fired during this round and forced two stale quotes to be corrected.

## Rejected alternatives

**Recording the machine alongside the number.** Better than nothing and has not been done: the documents now name the *command*
rather than the hardware, because the command is what a reader can reproduce and the hardware string is what a reader will
discount.

**Keeping both numbers, "historical" and "current".** A reader skimming a table takes the first figure they see. The table shows
measured values and the prose records what was previously published and why it changed.

**Normalising by a benchmark score to make the comparison machine-independent.** Introduces a calibration step that nobody
would verify. The plain instruction — run this command and compare — is checkable.
