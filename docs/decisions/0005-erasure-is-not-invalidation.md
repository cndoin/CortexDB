# ADR-0005: Erasure is not invalidation

**Status:** accepted

## Context

The store keeps history. A fact that was superseded keeps its row, its commit, and its place in the timeline, because
"what did we believe last month" is a question the engine exists to answer. That is the whole point of the two clocks
(ADR-0001).

But a user can also say *delete this*. And the two requests look similar from the outside — both make the fact stop being
current — while demanding opposite things from the storage layer:

| Request | What the user means | What history may keep |
|---|---|---|
| Invalidate | "this stopped being true" | everything: the row, the commit, the interval |
| Erase | "do not keep this about me" | nothing, including the copies that make history work |

A system that implements erasure as invalidation — a `deleted_at` column, a flag, a filter — looks like it works, and
fails exactly the case that matters. The content is still in the database, still in the FTS index, still in the commit
ledger, still in the embedding cache.

## Decision

Erasure is a separate operation with its own module (`src/storage/erase.ts`), and it removes the content from **every
place it can be found**, not just from the row a query would read:

- `memory_nodes` — the row itself
- `memory_fts` — the full-text index, or a search still returns it
- `memory_redirects` — the redirect index has its own table and no cascade, so a replacement chain would still name it
- `memory_embeddings` — the vector cache, keyed on the content, so the vector *is* the content in another form
- the commit ledger — **scrubbed rather than deleted**, because the fact that a write happened is auditable history while
  the content is not
- the backup — reported as an outstanding copy, never claimed as erased

The last two are the interesting ones. The ledger is scrubbed because deleting the row would make the history lie about
its own completeness. The backup is *named* rather than erased because erasing a file the process does not own is not
something this module can verify, and "we erased the backup" would be a claim it cannot support.

## Consequences

**Makes easy:** a user's deletion request can be honoured in the sense they mean. The count of removed copies is returned,
so a caller can see what actually happened rather than trusting a boolean.

**Makes hard:** erasure is more expensive than a flag and touches five tables. It also means a fact cannot be erased and
then explained — after erasure there is no evidence the fact existed, which is the intended reading of "do not keep this".
And it puts the retention responsibilities that erasure *cannot* meet (backups, replicas) into the response instead of out
of sight.

**Checked by:** `tests/erase.test.ts` — the count of surfaces, that a search no longer finds the content, that the redirect
chain no longer names it, and that the outstanding copies are reported rather than claimed.

**Known limitation, stated rather than hidden:** a backup taken before the erasure still holds the content, and the module
says so. Erasing backups is a retention-policy question with a physical answer (delete the file), and reporting a success
that cannot be verified is worse than reporting the truth.

## Rejected alternatives

**Soft delete (`deleted_at`).** One column, instant, reversible. Rejected because it satisfies the *interface* of erasure
and none of its meaning: the content remains legible to anyone with the file, and a later bug that forgets to filter
resurrects it.

**Delete the row and rely on `ON DELETE CASCADE`.** Handles edges and nothing else — the FTS index, the embedding cache and
the redirect table are all separate and were all found by testing rather than by reading the schema. The cascade was the
first implementation and it left three copies behind.

**Delete the ledger rows too.** Makes the history claim completeness it no longer has: a commit log with holes is a log you
cannot audit, and auditability is why the ledger exists. Scrubbing keeps the shape and removes the content.
