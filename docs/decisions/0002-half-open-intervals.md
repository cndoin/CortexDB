# ADR-0002: Half-open intervals

**Status:** accepted

## Context

An interval can be written `[start, end]` (closed) or `[start, end)` (half-open). The choice looks like pedantry until
you have two adjacent facts, or two chained versions, at the same instant.

The case that forced it: PostgreSQL was in use until a deployment, and SQLite after. If the old fact ends at 12:00 and the
new one begins at 12:00, then at exactly 12:00 **both are true**. A query for "which database" at the change instant
returns two answers, and a query for "is this fact current" cannot be answered without knowing which row the caller meant.

## Decision

Every interval in the engine is half-open: `[start, end)`. `start` is included, `end` is excluded, and `end = null` means
"still open" rather than "ends at the epoch".

Concretely:

- A supersession at `t` sets the old row's `valid_to = t` and the new row's `valid_from = t`. The instant `t` belongs to
  **exactly one** row — the new one.
- A query at instant `t` matches when `start <= t < end`.
- Open intervals are compared against `Infinity`, which is why code that does temporal comparison converts a `null` end to
  `Infinity` rather than to `0` or to "now".

## Consequences

**Makes easy:** adjacent and chained facts partition the timeline with no overlap and no gap, so "which version" is a
function rather than a set. Point-in-time queries need one comparison per row, not a tie-break rule.

**Makes hard:** every place that builds or reads an interval must agree. A single closed-interval comparison (`t <= end`)
silently makes an instant belong to two versions. It also means a fact whose validity ends exactly at query time is *not*
present, which is correct but surprises people who think in "valid through".

**Checked by:** `tests/temporal.test.ts` asserts the boundary explicitly — a query at the change instant returns the new
fact and not the old one, and the chain has no gap.

## Rejected alternatives

**Closed `[start, end]`.** The intuitive reading, and it makes the change instant ambiguous. Resolving the ambiguity needs
a tie-break on `recorded_at`, which turns a lookup into a sort and makes the answer depend on write order.

**Instant-based validity with no end column.** A fact would simply stop being current when a replacement appears, so
`history` reconstructs intervals by sorting. Rejected because reconstructing an interval per query is what the interval
columns exist to avoid, and because a fact can be invalidated at a time *earlier* than its replacement was recorded —
which the sort cannot express.

**Closed intervals plus a "primary" flag on the winning row.** Adds a mutable flag that has to be maintained on every
write and can disagree with the data. The interval arithmetic is already exact.
