# ADR-0001: Two clocks, not one

**Status:** accepted

## Context

A memory engine has to answer two different questions that a single timestamp cannot separate:

- "What was true on 3 March?" — a fact about the world.
- "What did the system believe on 3 March?" — a fact about the record.

The motivating case is in the module 02 brief: a user used PostgreSQL, then migrated to SQLite. The engine must answer
what the database is now, what it was before, when it changed, **and when the system learned about the change**. The last
of those is not derivable from the others: a fact can be recorded today about last year, and a correction can be recorded
today about a fact that was wrong for a month.

The tempting simplification is one timestamp — `updated_at`, or `valid_from` alone — because every single-timestamp
system does it and every one of them loses one of those answers.

## Decision

Every fact carries two independent intervals:

| Clock | Columns | Answers |
|---|---|---|
| Valid time | `valid_from`, `valid_to` | when the fact was true in the world |
| Transaction time | `recorded_at`, `invalidated_at` | when this store asserted and retracted it |

Both are stored, neither is derived from the other, and the query surfaces are separate: `asOf` filters on valid time,
`history` returns the recorded sequence. A write that supersedes a fact closes the **valid** interval of the old version
and opens a new one; it never erases the recorded row.

## Consequences

**Makes easy:** retroactive correction (write a fact with a `valid_from` in the past and the timeline reorders itself),
"what did we think then" audits (`history`), and explaining a stale answer to a user without guessing.

**Makes hard:** every query has to say which clock it means, and the default is a real decision rather than a
convenience. It also means a fact can be *simultaneously* valid-now and transaction-closed, which readers must handle.

**Checked by:** `tests/temporal.test.ts` (both clocks and the intersection semantics), `tests/temporal-diff.test.ts`
(what changed between two points), `tests/query-clock.test.ts` (which clock each surface uses).

## Rejected alternatives

**One `updated_at` column.** Cheap, and it cannot answer "when did the system learn this". Rejected because that question
is the entire justification for calling the store *temporal* rather than *versioned*.

**Deriving transaction time from the commit ledger.** The commit log does record every write, so in principle valid time
plus replay gives transaction time. Rejected on cost: replaying to answer an `asOf`-by-transaction query is O(history) per
read, and the columns are a few bytes per row.

**Storing only valid time and treating "now" as the transaction clock.** This is what most systems do and it collapses the
two questions into one. It fails exactly the case the brief names: a correction recorded today about a fact that was wrong
for a month would be reported as *always* wrong, which is false.
