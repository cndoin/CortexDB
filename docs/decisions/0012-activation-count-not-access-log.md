# ADR-0012: An activation count, not an access log

**Status:** accepted

## Context

TC-SynPPR's `U` term is "historical utility" — a memory that has proved useful should rank higher next time. There are two
ways to build it:

**An access log.** Append a row each time a memory is returned or used. Complete, auditable, and it grows without bound:
one row per memory per query, forever, in a system whose premise is a single file that installs with one command. It also
records *what the agent was doing* alongside what it read, which is closer to a behavioural trace than to a relevance
signal — a privacy liability nobody asked for.

**A counter.** `activation_count` on the node, incremented on use, plus `alpha` for the current weight. Bounded, O(1) to
update, and it makes "why did this rank" a single number rather than a log to replay.

## Decision

A counter. `activation_count` records how often a memory has been used; `alpha` is its current activity weight; both are
columns on the node. Two guards keep the counter from running away:

- A **floor** (`alphaFloor`): activity decays toward it and never below, so a memory that proved wrong becomes quiet rather
  than unreachable. Negative feedback lowers activity and **never invalidates** — "this was not helpful" and "this is false"
  are different statements, and only the second may retire a fact.
- A **cap on reinforcement** (`validationBoost` per validation, decaying): repeated confirmation of the same thing cannot
  drive a weight to infinity. Without it, a fact confirmed a thousand times would dominate irrespective of relevance.

The edge counter (`coactivation_count`) works the same way, so a repeatedly-co-traveled path strengthens and a stale one
fades.

## Consequences

**Makes easy:** the whole relevance state is O(nodes + edges) integers, so it fits in the same file, survives a restart
trivially, and can be inspected per node in the Inspector.

**Makes hard:** the log is *not* reconstructable, so "which queries used this memory" cannot be answered — by design.
Aggregate drift is possible: a bug that double-counts would inflate a memory invisibly, which is why the reinforcement is
tested for monotonic boundedness rather than only for increase.

**Checked by:** `tests/learning.test.ts` (bounded reinforcement, the floor, negative feedback lowering without
invalidating) and `tests/synppr2.test.ts` (the `U` term's effect on ranking). `tests/storage.test.ts` asserts the columns
that hold the state, so a migration that dropped one would fail rather than silently reset the utility.

## Rejected alternatives

**An append-only access log.** Complete and unbounded; rejected on cost and on the privacy reading of storing a behavioural
trace to compute a relevance number.

**Recomputing utility from the commit ledger at query time.** The ledger exists, so in principle every activation could be
derived. Rejected because it is O(history) per node per query, and because the ledger records *writes*, not *uses* — it does
not contain the signal at all.

**Storing utility in a separate table keyed by node id.** A join on every ranking pass, for a number that lives naturally
next to the node. Also a second place to keep consistent, which the single-file design exists to avoid (ADR-0009).
