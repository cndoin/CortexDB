# ADR: the commit ledger can drop the after-image text, and must keep the before-image text

## Status

Accepted. Third and last of the plaintext copies from `encryption-not-wired.md` to be addressed, and the one where the two
image types turned out not to be interchangeable.

## What the ledger held

`commit_ops.after_json` and `before_json` each stored a full node row. Measured: the image's key set is **identical, key for key**,
to a `memory_nodes` row — `alpha, content, created_commit, id, invalidated_at, is_guardrail, last_activated_at, memory_type,
recorded_at, session_id, source_authority, topic, valid_from, valid_to, validation_count`.

Two consumers were checked rather than assumed:

| reader | what it needs |
|---|---|
| `rollback` (`store.ts`) | `before_json` → `upsertNode` to restore the row |
| idempotent replay (`service.ts`) | `after_json` → the `MemoryNode` to return |

## The asymmetry

**`after_json` describes a state the live row still holds.** Its `content` is therefore duplicated, not stored: the same text is
one lookup away in `memory_nodes`. Dropping it loses nothing, provided the replay path knows to look.

**`before_json` describes a state that stops existing when the write lands.** Its `content` is the *only* record of what was there
before. Dropping it does not remove a copy — it makes undo restore the wrong value.

So `redactLedgerContent` removes `after_json.content` and leaves `before_json` alone. One copy removed, one kept, and the kept one
is load-bearing.

## Two failures, both from treating the images as interchangeable

**First: `Missing named parameter "content"`.** `upsertNode` needs all fifteen fields. A redacted image has fourteen. Rollback
threw from inside a transaction.

**Second, after "fixing" it by filling `content` from the live row: `undone: 1`, and the row still held the NEW text.** The fix
looked reasonable and was silently wrong — the live row *is* the state being rolled back, so reading it back restores the
current value and reports success. An undo that reports success while changing nothing is worse than one that refuses.

Both were found by **running a rollback against a redacted ledger**, not by reading the code. The option and rollback looked
independent.

## The replay path, and why it reconstructs instead of trusting

A redacted `after_json` has no `content` key. The replay path detects that (`image.content === undefined`), rebuilds the node from
`memory_nodes` via `nodeFromRow`, and returns it. Two guards keep this honest:

- If the live row no longer exists, replay raises: the text is genuinely gone.
- If the live row's `created_commit` is not the commit being replayed, replay raises: the row has since been rewritten, and
  returning its current text would be a quiet lie about what the retried request did.

An earlier version of the plan was to return the image as-is. That would have handed a caller a node whose `content` is
`undefined`, which goes straight into a prompt.

## What this does not cover

`before_json` still carries the pre-write text. That is not an oversight; it is the price of undo. A caller who wants that gone
too needs retention or a privacy erase — `lib/erase` already replaces ledger images with `{"erased": true}` on exactly that path.

With this and the optional FTS index in place, a redacted, FTS-free database holds **one** copy of a fact's text:
`memory_nodes.content`. That is the single copy an encryption layer would have to cover, which is what
`encryption-not-wired.md` was blocked on.

**Encryption is still not wired.** This removes the last obstacle; it does not remove the need.

## Verification

`tests/ledger-redaction.test.ts`, 6 tests. Confirmed failable: disabling the redaction makes two of them fail independently
(the one-copy scan and the rollback-field check).

The asymmetry test asserts three things at once — the new text is **absent** from the ledger, the pre-write text is **present**,
and rollback afterwards **restores the pre-write value**. Asserting only the first two would have passed the second failed fix.
