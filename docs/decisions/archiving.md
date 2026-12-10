# ADR: archiving is a mechanism, and the first version of it did nothing

## Status

Accepted. Adds `archived_at`, `MemoryService.archive()` and `memory_manage op=archive`. Module 18's "memory archive" item.

## The gap

`retention.ts` could decide `action: "archive"`, documented as "keeps it but hides it from search". Nothing happened:

- no `archived_at` column
- no method
- `readCorpusRows` read **every** row into the index, so even a hypothetical marker would not have affected ranking

The action was a recommendation with nothing behind it. Measured before the work: `PRAGMA table_info(memory_nodes)` had
fifteen columns and no archive marker, `service.archive` was `undefined`, and a retention policy with an `archive` rule
returned `decisions: []`.

## The design mistake, which is the substance of this ADR

The first implementation refused to archive a fact whose validity was still open, copying that rule from `retention.ts`:

> It does not archive a guardrail, and it does not archive a fact whose validity is still open.

That rule is **correct for a policy** and **wrong for the method**, and the difference is worth stating precisely:

`evaluateRetention` calls `isProtected` on every node before matching rules, so a policy can never propose archiving a live fact
in the first place. The refusal was therefore already enforced upstream. Duplicating it at the method made the feature inert:

| fact state | in the ranking before archiving? | so archiving it… |
|---|---|---|
| validity closed | **no** — the temporal filter already removed it | changes nothing observable |
| validity open | yes | **refused** by the duplicated rule |

Measured: `archive(["live"])` returned `archived: 0, skipped: ["validity is still open, so the fact is currently true"]` and the
ranking did not change. **A feature that can only act where nothing changes is not a feature.**

The open-validity refusal was removed. The guardrail refusal stayed.

## Why the guardrail refusal stays, and the asymmetry is deliberate

Hiding a safety rule from retrieval **disables** it, and this engine's stated rule is that a guardrail is injected by the compiler
rather than found by ranking. A caller reaching for `archive()` directly must not be able to do what the policy layer is
forbidden from proposing.

So the asymmetry is: **the engine may let a human make a judgement call about their own facts, and may never let anyone quietly
disable a rule.**

## Where archiving takes effect

`readCorpusRows` filters archived rows out of the corpus:

```ts
nodes: (this.store.allNodes() as unknown as NodeRow[]).filter(
  (row) => row.archived_at === null || row.archived_at === undefined,
),
```

Filtering at corpus construction rather than at scoring time also means an archived fact **costs nothing per query** — it is not
in the inverted index at all.

`allNodes` still returns archived rows, so `getNode`, `history`, `planRetention` and export keep working on them. **Archiving
hides a fact from search; it does not make it disappear.**

## `archived_at` is not `invalidated_at`

| clock | means | who reads it |
|---|---|---|
| `invalidated_at` | the fact **stopped being true** | history, the temporal filter |
| `archived_at` | the fact **is still true**, we just no longer want it in every answer | the corpus filter only |

Collapsing them would leave `history` unable to say which of the two happened, and would make "restore this fact to the search
surface" impossible without also asserting it is true again.

## Measured

```
before: [live]
archive: archived=1 skipped=[{"id":"rule","reason":"a guardrail is never archived; hiding it from retrieval would disable it"}]
after:  []
still readable: the billing timeout is 28571 milliseconds
guardrail still injected: true
restore: restored=1
after restore: [live]
```

## A regression this work caused, and what it revealed

Adding a column moved the schema layout, and `tests/chaos.test.ts` flipped a byte at a **fixed offset** (`length / 2`) and
expected `integrity_check` to report damage. With the new layout that byte landed in a region SQLite rejects at **open** time, so
`new MemoryService(...)` threw — outside the test's `try` block, and the test failed.

Verified against the pre-change tree with `git stash`: 9/9 passed before, 1 failed after. **The engine was behaving correctly**;
the test had encoded one of three equally valid ways for damage to surface.

The assertion is now a disjunction over all three — open throws, `integrity_check` reports damage, or a read throws — and states
what must *not* happen: the file opening cleanly, checking clean, reading clean and returning correct-looking rows. That is the
silent-corruption case the test exists to prevent, and it is now expressed directly instead of via one mechanism.

## Verification

- `tests/archive.test.ts`, 6 tests. Confirmed failable: removing the corpus filter makes the "removes it from the ranking" and
  "restores to the ranking" tests fail independently.
- `tests/handler-branches.test.ts`, +2 tests reaching `op=archive` through the MCP handler rather than the service, because this
  project has twice shipped a feature that worked at the service layer and was unreachable from every entry point.

## Not done

`memory_nodes` is the only table with the marker. Archived facts still occupy disk and are still exported — archiving is a
retrieval decision, not a storage one. A separate archive table or a cold-storage tier remains open, as does wiring `archive`
into `planRetention`'s application path, which is still plan-only for the reasons `retention.ts` gives.
