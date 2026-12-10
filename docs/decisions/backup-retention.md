# ADR: backup retention is bounded, and the first version silently kept everything

## Status

Accepted. Module 18's "backup retention and deletion policy" item. `db-backup` with no path now rotates.

## Why this is a privacy feature, not housekeeping

Module 18 requires that a user who erases a fact does not keep it alive in a backup. That requirement is only honest if the
backups are themselves bounded and visible.

`erase` already states the limitation in its own report — *"an existing backup file still contains the erased rows"* — and that
sentence is only defensible when the set of backups is finite and known. A directory of undated copies with no policy is a place
where erased text survives indefinitely.

## The bug, which is the substance of this ADR

The first version named snapshots with `toISOString().replace(/:/g, "-")`, producing:

```
memory.db.2026-12-10T00-32-01.064Z.bak
```

The millisecond separator is **still a dot**. The recogniser used a character class of `[0-9-]`, which cannot match a dot. So
`listSnapshots` returned an empty list on every call, `planPrune` planned nothing, and the command printed:

```json
{ "kept": 0, "removed": [], "dryRun": false }
```

while leaving every snapshot on disk. Measured: **ten snapshots taken with `--keep 3` left all ten present.**

This is the worst shape a retention bug can take. The command succeeds, the policy appears to be applied, and the only way to
notice is to count the files afterwards. It is the same class of failure as the earlier "feature implemented but unreachable" —
**a mechanism that reports work it did not do.**

The fix is the exact pattern rather than a looser one:

```
T[0-9]{2}-[0-9]{2}-[0-9]{2}\.[0-9]{3}Z
```

Confirmed load-bearing by restoring the old character class: **four tests fail independently**, including the round-trip test
that feeds `snapshotName`'s output back into the recogniser. A test that hand-wrote the names would have passed.

## Three rules that are easy to get wrong

| rule | what it prevents |
|---|---|
| **Write first, prune second** | Pruning before the copy means a failed copy leaves *nothing*. The moment a copy fails is the moment the old snapshots matter most. |
| **`keep: 0` is refused, not obeyed** | Obeying it deletes every snapshot on the next run — the one outcome a user can never recover from. Negative and fractional values are refused the same way. |
| **Only delete files this module created** | The pattern is anchored on both ends and requires the full timestamp, so `notes.txt`, `memory.db.bak` and `memory.db.…bak.tmp` are not candidates. |

## Naming

```
memory.db.2026-12-10T00-32-01.064Z.bak
```

ISO-8601 with colons replaced, so **lexical order is chronological order** and a directory listing is already sorted. A format
that sorts wrong would silently keep the wrong backups, which is why one test asserts the sort directly.

`snapshotName` is exported because the writer and the pruner must agree. A second copy of the format is how a pruner stops
recognising its own files — which fails safe (nothing is deleted) but silently stops enforcing the policy, exactly the bug above.

## Measured

Ten snapshots taken with `--keep 3`, plus decoys:

```
"kept": 3,
"removed": [...],
remaining: memory.db, three .bak files, memory.db.bak, notes.txt
```

`notes.txt` and the timestamp-less `memory.db.bak` were untouched.

## Failure reporting

A deletion that throws is reported as **kept**, not as removed. Claiming a file was removed when it was not would make the next
`listSnapshots` disagree with the report the user was given.

A refused policy still writes the snapshot; only the prune is skipped, and the reason goes to **stderr** so stdout stays
parseable.

## Not done

- **`db-backup <path>` does not prune.** A script that names its own snapshot must not have it renamed or deleted underneath, so
  the explicit-path form is unchanged.
- **No scheduling.** Rotation is enforced per invocation; running it is the operator's job.
- **`maxAgeMs` is implemented and unexposed** — the CLI passes only `--keep`. Age-based expiry is tested at the module level and
  has no flag yet.
- **Backups are not encrypted even when the database is.** `copyDatabase` copies bytes, so an encrypted database yields an
  encrypted backup, but a plaintext one yields a plaintext backup regardless of policy.
