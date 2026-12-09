# ADR: the full-text index is optional, because it is not on the read path

## Status

Accepted. This is the first concrete step that makes the encryption story tellable, and it removes two-thirds of the duplicated
plaintext rather than moving it.

## What was established before anything was changed

Two facts, both measured rather than argued.

**`memory_fts` is not on the production read path.** `MemoryService.query()` calls `retrieve(this.indexed, ...)`, and `indexed`
is built from `store.allNodes()` through `rowToNode` and `indexCorpus`. Deleting every FTS row and re-querying produced an
**identical ranking** — not merely a similar one, the same ordered ids. The only consumer of `ftsSearch` in this tree is
`BM25Retriever` in `src/benchmark/retrievers.ts`: the baseline that exists to be beaten.

**It costs 33.5% of the database file.** Measured at 20,000 facts: 11.6 MB with, 7.7 MB without.

Together: two thirds of the stored copies of the user's text exist to serve a baseline the product does not use.

## The change

`StorageOptions.fullTextIndex?: boolean`, default `true`, threaded through `ServiceOptions`.

When `false`, the table created by `SCHEMA` is dropped immediately after creation — while it is still empty, so this never
destroys indexed text. `SELECT COUNT(*) FROM memory_fts` guards the drop: a database that already holds rows keeps them and simply
stops maintaining them, which is the conservative choice. Every writer, `reindex()` and `ftsSearch()` consult the flag and become
no-ops or empty results.

Default stays `true` because the benchmark needs the baseline. Nothing that measures it changes.

## Four wrong positions for one boolean

The flag has to describe the FILE. Placing it correctly took four attempts, and each failure was a different mistake:

| position | how it failed |
|---|---|
| after `if (version === STORAGE_SCHEMA_VERSION) return;` | an up-to-date file never reached it; the flag kept `true` with no table, and writers prepared statements against nothing |
| at the top of the `try` block | unconditional, but BEFORE `db.exec(SCHEMA)` — a fresh database resolved `false`, so the DEFAULT configuration maintained no index at all |
| after the schema, before `reindex()` | right for the migrate path, wrong for read-only opens, which never enter that branch |
| probing `sqlite_master` inside the transaction | the connection's schema cache still reported the table present, so `reindex()` threw `no such table: memory_fts` **from the constructor** |

The resolution now lives at the end of the constructor, after every branch, after the transaction commits. And the probe asks
the table directly rather than the catalogue, because the only question callers have is whether a statement can be prepared
against it. **Both the position and the probe had to be right; fixing either alone still failed.**

`reindex()` additionally probes rather than reading the flag, because it is called *from* the constructor before the flag is
meaningful.

## A correction to the previous round's inventory

`commit_ops.after_json` holds the full node row as JSON, **including `content`**, on the `bulkLoad` path. The previous round
recorded this table as holding edge images only, and that verification used `upsertNode`, which does record an edge image.
`bulkLoad` records a node image instead.

So the copy count is **write-path dependent**, and two tests now each assert their own path:

| written via | copies of the plaintext |
|---|---|
| `upsertNode` | 3 — node row, FTS virtual table, FTS5 shadow table |
| `bulkLoad` | 4 — the same three plus `commit_ops.after_json` |

With `fullTextIndex: false`: 2 via `bulkLoad`, 1 via `upsertNode`. Anyone counting copies must say which path produced the rows.

## What this does and does not do

**Does:** removes two of three (or three of four) plaintext copies for a user who sets the option, with no ranking change,
verified by asserting identical ranked ids across three queries on two databases that differ only in the FTS table. It is the
prerequisite the encryption ADR was blocked on — an encrypted `memory_nodes.content` now leaves nothing else readable.

**Does not:** encrypt anything. `CortexDB` still stores its facts in plaintext; there is simply one copy instead of three. The
module in `src/storage/encryption.ts` remains unwired, and this ADR does not change that.

## The write-cost measurement is not reported, deliberately

Two versions of it claimed removing work made writes slower (0.74x, 0.76x). Both were wrong. The first issued raw SQL inside a
`try/catch` that swallowed failures. The second counted successes and still got the wrong direction. Running both orders settled
it: the **same** configuration varied 2.66x across call order (2.0843 then 5.5357 ms/fact), while the no-FTS configuration varied
1.02x. A within-configuration spread larger than the between-configuration difference means the difference is not attributable.

There may well be a real write cost. This harness did not isolate it, so it is not claimed. A per-fact wall-clock timer around
`upsertNode` is the wrong instrument: it measures a fifteen-argument insert path in which the FTS write is one statement among
several.

## How to re-run this

```
npx tsx scripts/fts-cost.ts 20000     # size 33.5%, write timing deliberately not reported
npx tsx --test tests/fts-optional.test.ts
```
