# ADR: why encryption is not wired into the store yet, and what wiring it actually requires

## Status

Accepted. This supersedes the optimistic framing in `encryption-at-rest.md` that implied wiring was a small remaining step. It is
not small, and the reason is a specific table.

## The blocker, found by looking rather than by estimating

`src/storage/encryption.ts` is implemented and verified: AES-256-GCM, random IV per value, key outside the database directory,
version byte, refuses to fall back to plaintext. What it is not is **connected to anything**.

Connecting it means answering "which stored copies of the user's text exist", and the answer is not one:

| copy | where | encrypted by a naive wiring? |
|---|---|---|
| `memory_nodes.content` | main table | yes |
| `memory_fts.content` | **FTS5 virtual table** | **no — and it holds the same plaintext** |
| node versions | inside the commit ledger payloads | no |
| exports (`portability.ts`, `markdown.ts`) | derived files | no |
| the embedding of the text | `embeddings` | no |

Encrypting `memory_nodes.content` while leaving `memory_fts.content` in plaintext would produce a database whose owner believes it
is encrypted and whose every fact is still readable with `SELECT content FROM memory_fts`. That is worse than shipping no
encryption, because it is a false assurance.

**Corrected after measuring it.** The first version of this table listed two places. A test that scans every column of every table
for a known secret found **three**, and the third is not obvious: FTS5 keeps the indexed text in a shadow table
(`memory_fts_content`) as well as in the virtual table, at `c1` — `c0` holds the row id. So the copies are:

```
memory_nodes.content          the fact
memory_fts.content            the FTS5 virtual table
memory_fts_content.c1         the FTS5 SHADOW table, which mirrors the same text
```

My assumption about the shadow table's column layout was wrong on the first try, and the failing assertion is what corrected it.

## Why the FTS table cannot simply be encrypted

FTS5 is a searchable index. Its whole purpose is to be read by the tokenizer and the ranker, which run inside SQLite. A ciphertext
in that column is not searchable; nothing matches it. So there are only three coherent designs:

**A. Encrypt the file, not the values.** Needs a cipher-enabled SQLite build (SQLCipher) or filesystem encryption. Covers every
copy by construction, including the FTS index and the ledger. This is the design that actually delivers "the file is encrypted",
and it is a dependency and build-matrix decision, not a code change.

**B. Drop FTS, search in memory.** The engine already builds its own inverted index (`buildInvertedIndex`) over decrypted nodes.
FTS is a second, SQL-side index that the ranking does not need — it exists for a code path that queries SQL directly. Removing it
would let `content` be encrypted end to end. Cost: every query decrypts the whole corpus to build the index, which at 1M facts
already costs 58.6 s for the first build. That is a real regression, not a rounding error.

**C. Encrypt at rest, decrypt on open.** Load the entire corpus into an in-memory plaintext form at startup, and treat the file as
a sealed snapshot. At 1M facts the corpus is ~12.8 GB in memory, so this trades one problem for a larger one.

None of these is a one-line wiring change, and choosing between them is a product decision about what "encrypted at rest" is
promising. Making that choice silently inside a commit would be exactly the kind of implicit claim this project's brief forbids.

## What this round does instead

Nothing to the store. The value of finding this is that the module's status is now accurate and the next step is a decision
rather than a guess. `DEVELOPMENT_STATUS.md` and `ROADMAP.md` already say the module is not wired; this ADR says **why**, which is
the part that was missing.

## The check that should exist and now does

A test asserting that **every table which can hold user text is accounted for**. Not that each is encrypted — that would fail, and
rightly — but that the list is complete and reviewed. If a future change adds a table with a `content` column, this test fails and
forces the question again.

This is the same shape as `tests/decisions.test.ts` catching fabricated ADR citations: the guard is against a claim drifting away
from the code, not against the code being wrong today.

## Recommended decision, for the record

**A, with B as a follow-up.** Encrypting the file is the only option that makes the claim true for every copy, including the ledger
and the FTS index, and it is honest about being a packaging change rather than a feature. Removing FTS afterwards is worth doing on
its own merits — it is a second index the ranking does not read — but doing it to enable encryption would mean a 58-second
first-query cost imposed for a privacy argument rather than for performance.

Until A or B lands, the correct statement is: **CortexDB does not encrypt its database.** The module that can is present, tested,
and unused.
