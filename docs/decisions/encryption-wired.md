# ADR: encryption is wired — one write point, two read points, and a report that refuses to flatter

## Status

Accepted. This closes the gap `encryption-not-wired.md` recorded: the module is no longer unused.

## What made it small

The previous two rounds were not groundwork in the abstract; they reduced the problem until it fit in three functions.

| option | removes | measured |
|---|---|---|
| `fullTextIndex: false` | the FTS table and its FTS5 shadow table | 33.5% of the file; ranking unchanged, identical ids |
| `redactLedgerContent: true` | `content` in the ledger's after-images | one copy removed, before-images kept for undo |

With both set, an exhaustive scan of every table and column finds the text in **exactly one place**:
`memory_nodes.content`. That was verified before a line of this round was written, not after.

So one column to encrypt, and in this code base that means one write and two reads:

```
write   upsertNode            the only statement that puts node text in the database
read    getNode               single-row reads
read    allNodes              the corpus read; MemoryService.indexed builds from it
```

Encryption is applied in `upsertNode` and `decryptRow` in the other two. The engine is not told: `indexCorpus`, `retrieve` and
`TC-SynPPR` receive plaintext and have no idea the file was sealed.

## The failure this design is built to prevent

An engine that reads ciphertext as text **does not crash**. It ranks rubbish and returns it as memory. Nothing in the ranking
signals that the input was gibberish. So:

- `decryptRow` raises on a value that fails authentication, rather than returning the ciphertext.
- Opening a file that contains encrypted rows **without** a key raises at open time, not per query — the corpus is built once, and
  a per-query failure would be discovered later, somewhere unrelated.
- A plaintext row in an encrypted database passes through unchanged, because a partly migrated file is the normal state during a
  migration and refusing it would make migrating impossible.

The tests assert the ranking is **identical** with and without encryption on the same rows. That is the only check that catches a
decryption which is wrong but not crashing.

## `encryptionCoverage()`: the anti-flattery report

A caller who sets only `encryptionKey` gets an encrypted primary column and **two readable copies beside it**. Believing otherwise
is the false assurance the earlier ADR was written to prevent, so the answer is computed from the file:

```
{ complete, encrypted, copies: [{where, encrypted, rows}], uncovered }
```

- `memory_nodes.content` — encrypted iff every row carries the ciphertext prefix
- `memory_fts.content` — reported when the table exists, always unencrypted
- `commit_ops.after_json` — counted by looking for `"content":` in the image JSON

`complete: true` means every copy that has rows was encrypted. It does **not** mean the encryption is adequate for a threat model:
ids, timestamps, topics, guard flags, edges and embeddings stay readable, exactly as `encryption-not-wired.md` says. The two are
different claims and the report only makes the first one.

## What is still not covered

- `before_json` keeps pre-write text, by design (undo needs it). Not encrypted.
- Embeddings are not encrypted. A vector leaks semantics even without the text.
- Ids, timestamps, `memory_type`, `source`, `topic`, guard flags and edges are not encrypted. Ranking inputs.
- **The file is not encrypted as a file.** An attacker still learns the shape and timing of the corpus.

Encrypting the file itself remains the design that would cover all of the above at once, and remains a packaging decision rather
than a feature. This round makes the application-level option real instead of theoretical, which is a smaller claim.

## Verification

`tests/encryption-wired.test.ts`, 8 tests. Confirmed failable: skipping the encryption on write fails three of them independently
— the raw-SQL scan, the missing-key refusal, and the coverage report.

The raw-SQL scan is the load-bearing one: it queries every column of every table directly, bypassing the service and the store,
so it cannot be satisfied by a code path that merely returns plaintext to the caller.

## Default

`encryptionKey` is `undefined` by default. Nothing about an existing database changes, and the 1380-test suite passes without a
key being involved anywhere.
