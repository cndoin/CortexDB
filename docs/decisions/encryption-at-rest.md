# ADR: encryption at rest, and what it does not cover

## Status

Cached vector values now use authenticated encryption when a storage key is configured. [Current setup and migration](../local-operations.md#protect-an-existing-vector-cache)

Accepted. Module 18's missing piece. The scope is deliberately narrower than "the database is encrypted", and this record exists
mainly to state the gap in a way a reader can check.

## The constraint that shapes the design

Encrypting a SQLite **file** needs either a cipher-enabled SQLite build (SQLCipher) or filesystem-level encryption. This project
ships `better-sqlite3`, whose bundled SQLite has no cipher. There is no configuration flag that turns one on.

Two honest options follow. Encrypt the whole file by shipping a different SQLite build — a large dependency and a build-matrix
problem for every platform this project targets. Or encrypt at the application layer the values that matter, and say exactly
which those are. This takes the second.

## What is encrypted

`content`, and `content` in the version history. That is the user's own words — the thing a breach actually exposes.

## What is not, and why that is a real gap

| field | encrypted | reason |
|---|---|---|
| `content`, version `content` | **yes** | the user's words |
| `id`, timestamps | no | the two clocks are what the engine queries; encrypting them means decrypting per candidate |
| `memory_type`, `source`, `topic`, guard flags | no | they are ranking inputs |
| edges, embeddings | no | the graph walk and the seed search read them directly |

The consequence, stated plainly: an attacker with the database file learns the **shape** and **timing** of the corpus — how many
facts, when they were written, what kinds, how they connect — but not what any of them say. A design that claimed more would have
to encrypt the index, which is a different engine.

This matters for the honesty commitment in the project brief: "不允许未经验证的 AI 推断升级为高可信度事实" has a sibling here —
do not claim a security property you have not implemented.

## The key lifecycle

- **32 random bytes** per database, generated on first use.
- **Stored outside the database directory** by default, so copying the database alone does not copy the key.
- **`CORTEXDB_ENCRYPTION_KEY`** accepts 32 hex bytes for deployments that manage secrets themselves. It **refuses a passphrase**
  rather than hashing one into a key: a passphrase-derived key with no KDF parameters and no salt is weaker than it looks, and
  accepting one would teach users that a memorable string is a key.
- **A truncated key file raises** instead of being padded.
- **Every ciphertext carries a version byte**, so a future algorithm or rotation is a version bump rather than a migration that
  keeps the old key alive indefinitely.
- **A fingerprint** (truncated SHA-256) lets a user tell two keys apart without seeing either.

## AES-256-GCM, and why not CBC

CBC would let an attacker who can write to the file flip ciphertext bytes and get a predictable change in the plaintext. For a
memory engine that means rewriting a fact. GCM authenticates, so a modified value **fails to decrypt** instead of decrypting to
garbage — and garbage is worse than a failure here, because garbage gets ranked and served as memory.

A **random 12-byte IV per value** is what stops two identical facts from producing identical ciphertext, which would otherwise let
anyone with the file see that two rows hold the same secret. That is often enough to identify it.

## Failure behaviour

Nothing falls back to plaintext silently.

- A missing key with encrypted rows present raises.
- A value that fails to authenticate raises.
- A ciphertext from a newer version raises rather than being reinterpreted.
- A value with **no** prefix is returned unchanged, because a partly migrated database is the normal state during a migration and
  refusing plaintext would make migrating impossible.

## Verification

`tests/encryption.test.ts`, 11 tests. The ones that matter are each confirmed to fail when the property is broken:

| breaking change | which test catches it |
|---|---|
| remove `setAuthTag` (CBC-style, unauthenticated) | the tamper test, plus two others |
| fixed IV instead of random | the "same plaintext, different ciphertext" test |
| accept a 16-byte key | the truncated-key test |

The first version of this module had a real defect the tests caught immediately: `defaultKeyPath` read `process.env` directly and
ignored its own `env` parameter, so the key path came from the real environment while tests thought they were injecting one. The
`env` parameter looked injectable and was not.

## What a future version would need

1. A cipher-enabled SQLite build, or a page-level encryption layer, to remove the "shape is visible" gap.
2. Key rotation with online re-encryption, now that the version byte exists to stage it.
3. A KDF with explicit, stored parameters if passphrase keys are ever wanted — not before.
4. Encrypted embeddings, which leak semantics even without the text.
