# Architecture decision records

An ADR records a decision that was hard to make, the alternatives that were rejected, and what would have to change for
the decision to be revisited. For the complete design, see the [whitepaper](https://github.com/cndoin/CortexDB/blob/next/cortexdb-v2/WHITEPAPER.md). It is not a
changelog, which records what changed rather than why.

**Why these exist here.** This repository makes a large number of small, consequential choices, and the reasoning behind
them lives in code comments. A comment is only read by someone already inside the file it annotates, so a reviewer asking
"why is the verdict INFEASIBLE instead of a shorter answer?" had no single place to look. Several decisions below were
also *reversed* during development after measurement contradicted the first intuition, and the rejected version is
usually the more instructive half.

## Format

Each record has a number, a title, a status, and four sections: **Context** (the forces at play), **Decision** (what was
done), **Consequences** (what this makes easy and what it makes hard), and **Rejected alternatives** (what was tried or
considered, and why it lost). Numbers are permanent and never reused; a superseded record keeps its number and gains a
link to its replacement.

Statuses: `accepted`, `superseded by ADR-NNNN`, `deprecated`, `experimental`.

## Index

| # | Title | Status |
|---|---|---|
| [0001](0001-two-clocks-not-one.md) | Two clocks, not one | accepted |
| [0002](0002-half-open-intervals.md) | Half-open intervals | accepted |
| [0003](0003-infeasible-over-silent-guardrail-drop.md) | INFEASIBLE over a silently dropped guardrail | accepted |
| [0004](0004-guardrail-injected-into-every-route.md) | The guardrail is injected into every route | accepted |
| [0005](0005-erasure-is-not-invalidation.md) | Erasure is not invalidation | accepted |
| [0006](0006-capability-tokens-over-permission-modes.md) | Capability tokens over permission modes | accepted |
| [0007](0007-rate-limit-keyed-on-credential.md) | Rate limiting keyed on the credential, not the address | accepted |
| [0008](0008-measured-palette-over-taste.md) | The Inspector palette is measured, not chosen | accepted |
| [0009](0009-sqlite-only-no-external-database.md) | SQLite as the only database | accepted |
| [0010](0010-no-steering-api-in-mcp.md) | No `memory_steer` tool | accepted |
| [0011](0011-write-time-redaction.md) | Redaction at write time, not read time | accepted |
| [0012](0012-activation-count-not-access-log.md) | An activation count, not an access log | accepted |
| [0013](0013-exact-sparse-index-over-approximate-dense.md) | An exact sparse index, not an approximate dense one | accepted |
| [0014](0014-reproducible-latency-figures.md) | A published latency figure must be reproducible | accepted |

## Adding a record

Copy the nearest existing record rather than starting from a blank file: the sections matter more than the prose, and a
record that omits "what was rejected" is a changelog entry. If the decision can be checked by a test, say which test in
**Consequences** — a decision with an executable check is the only kind that stays true.
