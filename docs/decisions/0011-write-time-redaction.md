# ADR-0011: Redaction at write time, not read time

**Status:** accepted

## Context

Module 10 asks for "敏感信息过滤" (sensitive-information filtering) and module 14 for "敏感数据自动识别" (automatic sensitive-data
detection). The obvious place to do it is on the way out: scan the content as it is compiled into a context, and mask
anything that looks like a credential. One implementation, one place to fix, and nothing is lost from the store.

That reasoning is wrong for this system, and the reason is the store's own design. A memory engine keeps history
(ADR-0001), keeps a full-text index, keeps an embedding cache and keeps backups. A credential that is *scanned on read* has
therefore already been written to four durable places: the row, the FTS index, the vector cache, and any snapshot. The
read-time filter protects the response and none of the copies.

Measured on the current implementation: **10 of 10 credential shapes found, 0 of 10 prose false positives** — and one known
miss, `the password is hunter2`, because a bare word after "is" is indistinguishable from prose without more context.

## Decision

Redaction runs **at write time**, in its own module, deliberately separate from injection defence. The two are different
questions about the same text:

- **Injection** is about *who wrote it* — is this text trying to give instructions?
- **Redaction** is about *what is in it* — does this text contain a credential?

Conflating them would either miss pasted secrets (a trustworthy author can paste an API key) or treat a leaked key as an
attack (an attacker writing injection text may leak nothing). Hence two filters, two reasons, two sets of tests.

The write-time filter is **advisory about its own limits**: the `hunter2` case is documented as a known miss rather than
papered over with a wider pattern that would have started matching prose.

## Consequences

**Makes easy:** the stored content is the content that was checked, so every downstream copy — FTS, vector cache, backup —
inherits the same decision instead of needing its own scan.

**Makes hard:** a filtering decision is irreversible at write time. If the detector improves, existing rows do not benefit
without a re-scan pass, which does not exist. And a false positive destroys content the user wanted, so the detector must be
conservative in a way a read-time filter would not have to be — the asymmetry of the two errors is what sets the tone.

**Checked by:** `tests/write-screening.test.ts` and `tests/redact.test.ts` — the 10 found shapes, the 10 prose
non-matches, and the documented `hunter2` miss as an explicit assertion rather than an unmentioned gap.

## Rejected alternatives

**Read-time redaction only.** Protects the response and leaves the credential in the row, the index, the cache and the
backup. Rejected on the reason above.

**Both, with different patterns.** Two detectors that disagree produce a store whose rows were filtered by one rule and whose
responses by another, and no way to reason about either.

**A very broad pattern that catches `hunter2`.** Measured to work on this corpus and would match ordinary prose
("the password is stored in the vault"), destroying memories the user wanted. The known miss is the cheaper error, and it is
documented.
