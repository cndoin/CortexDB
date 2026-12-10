# ADR: key rotation verifies every row before it writes any

## Status

Accepted. Closes the last item the encryption work left open — `DEVELOPMENT_STATUS.md` recorded "key rotation not done".

## Why it is not a one-liner

Rotation rewrites every row, so all three of its failure modes end with a file the user cannot open:

| failure | what makes it dangerous |
|---|---|
| the old key is wrong | re-encrypting nothing is harmless; **reporting success** is not — the user then believes the data is under the new key and may destroy the old one |
| the file holds two keys | a partial rewrite leaves half the facts under one key and half under another, and **neither key alone opens it** |
| the process dies mid-way | without a transaction this produces the second case |

So the order is: verify that **every** encrypted row decrypts under the old key, then rewrite inside one `.immediate()`
transaction. Verification happens before a single write. That is the only order in which a crash cannot produce an unreadable
file, and `.immediate()` takes the write lock up front so a second process cannot interleave a write between the read and the
updates.

## The distinction that matters when verification fails

Two different problems, and the message says which:

- **every** encrypted row failed → `wrong-old-key`
- **some** rows failed → `mixed-keys`, and the failing ids are named

Conflating them would leave a user re-typing a correct key against a file that genuinely holds two. `"authentication failed"`
alone is not actionable; naming the row is.

## Same key twice

Refused. A rotation onto the same key rewrites the whole file, invalidates any backup the user just took, and changes no security
property. Accepting it would be a no-op that looks like work.

## Plaintext rows are sealed, not skipped

A half-encrypted file is exactly the state rotation exists to end. When the old key is supplied and a row is plaintext, the row
is sealed under the new key and counted in `sealed`. Reporting it as "unchanged" would have made the report lie about the file's
final state.

An earlier draft of `RotationReport` had an `unchanged` field that was declared, never incremented, and always zero. It was
removed rather than wired up, because rotation touches every row by contract and a field that cannot be non-zero is a false
statement in a report.

## Where the keys come from

- **Old key**: the same policy every other command uses (`CORTEXDB_ENCRYPTION_KEY`, `CORTEXDB_KEY_FILE`, or the generated file
  beside the database). A user should not have to remember a separate rule for one command.
- **New key**: explicit. `--new-key-file <path>` uses that file; otherwise a fresh 32 bytes are generated and written to
  `<database>.rotated.key` **beside the database**, not into the default key directory. A key somewhere else is a key the user
  will not find when they need it.
- The new key is **generated**, never derived from the old one: a new key computed from the old inherits its weaknesses, and
  rotation exists to stop depending on it.

## What this does not do

- It cannot recover a database whose key is lost. Nothing can.
- It does not rotate the key **file** — it writes new ciphertext and reports where the new key went; moving or deleting the old
  file is the user's decision, and deleting it before verifying the new one is the mistake this ADR's ordering is designed to
  survive.
- It does not re-encrypt `commit_ops.before_json`, embeddings, ids or timestamps, for the same reasons those are not encrypted at
  all: the first is needed for undo, and the rest are ranking inputs.

## Verification

`tests/key-rotation.test.ts`, 8 tests. Confirmed failable: skipping the verification pass makes the wrong-key and mixed-key tests
fail independently — the two refusals that exist to prevent data loss.

End-to-end through the CLI as well, because that is where the previous round's defect lived: `db-rotate-key --dry-run` reports
the counts and writes nothing, the real run reports `reencrypted: 1`, and afterwards the **old key is refused** while the new key
reads the fact. A rotation where both keys still work would not have finished.
