# ADR: the ledger's pre-write text is sealed, not kept readable

## Status

Accepted. This corrects a claim made two rounds earlier, and the correction is the substance of the ADR.

## What was said before, and why it was wrong

`ledger-redaction-asymmetry.md` argued that `before_json.content` had to stay readable:

> `before_json` describes a state that no longer exists once the write lands. Its text is the only record of what was there
> before, so redacting it does not merely remove a copy — it makes rollback restore the wrong value.

The reasoning is sound and the conclusion was still wrong. **It described a world with no key.** Two ways out exist, and the ADR
only considered one:

| option | consequence |
|---|---|
| drop the field | rollback loses the previous value — the failure that was measured twice |
| keep it readable | the pre-write text of every fact sits in plaintext, forever |
| **seal it** | rollback decrypts on the way back in, and a reader of the file sees ciphertext |

The third option was available from the moment a key existed. The earlier document should have said "this copy is not covered by
`redactLedgerContent`" rather than "this copy cannot be removed".

## The change

`MemoryService.ledgerImageBefore` now writes `encryptText(content, key)` when a key is configured, under the same `content` key
name in the same JSON object — so every existing reader keeps working, and the only difference is that the value is a sealed
string rather than readable text.

`Store.rollback` decrypts it before restoring. That decryption is load-bearing and is not defensive: writing the sealed string
back verbatim would put ciphertext into `memory_nodes`, and the next read would decrypt it a second time.

## Measured before the test was written

An update from `"the region is Osaka"` to `"the region is Kyoto"`, with a key, `fullTextIndex:false`,
`redactLedgerContent:true`:

```
Osaka (pre-write) in raw file: false
Kyoto (current)   in raw file: false
before_json.content sealed: true
rollback undone=1, restored="the region is Osaka", correct=true
```

Both strings absent from the bytes, and undo still exact. That is the whole claim, and any pair of the three facts can be
satisfied by breaking the third — which is why the test asserts all three together.

## The coverage report had to change too

`encryptionCoverage()` only counted after-images. A sealed before-image is a covered copy, so leaving it out understated the
result; worse, an image carrying a readable `content` would not have been reported as uncovered at all. Before-images are now
reported separately, because the two images are covered by **different mechanisms**:

| image | mechanism | why |
|---|---|---|
| `after_json` | redacted — the `content` key is removed | the live row still holds the text |
| `before_json` | encrypted — `content` is a sealed string | the text exists nowhere else |

Lumping them into one row would hide a half-sealed ledger. The report now reads:

```
complete=true uncovered=[]
  memory_nodes.content:   rows=1 encrypted=true
  commit_ops.after_json:  rows=0 encrypted=false
  commit_ops.before_json: rows=1 encrypted=true
```

## What is still not covered

Unchanged from the encryption ADRs, and still worth restating because this round narrowed the gap without closing it:

- **embeddings** — a vector leaks semantics without the text
- **ids, timestamps, `memory_type`, `source`, `topic`, guard flags, edges** — ranking inputs
- **the file as a file** — an attacker still learns the shape and timing of the corpus

## Verification

`tests/ledger-history-sealed.test.ts`, 4 tests. Confirmed failable: skipping the decryption on the way back in makes the
rollback test fail — the one assertion that distinguishes "sealed" from "lost".

One fixture bug worth recording: the first test never closed the service, so Windows refused the directory delete with `EPERM`
and the *cleanup* failed, not the assertion. The other three tests already closed before cleanup; this one did not.
