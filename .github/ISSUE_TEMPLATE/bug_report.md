---
name: Bug report
about: Something behaves wrongly, or a number in the docs does not match reality
title: ""
labels: bug
---

## What happened

<!-- The behaviour you got. -->

## What you expected

<!-- The behaviour you expected, and why you expected it. -->

## Reproducing it

The smallest input that shows the problem. For a retrieval bug the query and the ids you expected are worth
more than a description — a ranking disagreement is usually a data-shape question.

```
query:
expected ids:
actual ids:
```

## Environment

- CortexDB commit:
- Node version:
- Platform (OS and architecture):
- Install method (`npm ci`, `npx`, Docker, from source):

## Is a documented claim wrong?

If a number in the README or `BENCHMARK_RESULTS.md` does not match what you measured, say so and include your
measurement. Those files are checked against `BENCHMARK_RESULTS.json` by `scripts/verify-readme.ts`, so a
mismatch means either the file drifted or the check is too narrow — and both are worth knowing about.

## Anything else

<!-- Logs, a stack trace, the database file if it is safe to share. Redact secrets. -->
