# Shared-store redirect and lifecycle adversarial verification

This evidence is separated by exact source commit and uses only newly created
synthetic databases. It does not validate signed-in native AI clients or use
model inference. All stdio tests launch three genuine CortexDB services using
config exports for Codex, Claude Code, and Gemini CLI.

## Negative controls and corrections

The unmodified baseline `c8d0a53aa752cb5dc3aff81a512ebe21e4215b0c`
exhibited these three defects on real separate stdio processes:

| Scenario | Baseline observed | After `cede08ea018ed92514a86bfe0c99da8f70724dd4` |
|---|---|---|
| Opposing direct replacement links after independently warming redirect caches | Both success, graph AND redirect table contained two-node cycle | Exactly one success, one explicit cycle refusal, graph/index contain identical single edge |
| Roll back a commit containing only a replacement link | Edge gone, persistent redirect ghost remained | Both graph edge and derived redirect gone |
| Write with nested links containing REPLACED_BY | Successful write, edge persisted, redirect missing | Matching edge and redirect persisted |

The corresponding `run-*-summary.json` files and `run-*-events.jsonl.gz` streams
are the original baseline observations; `fixed-*` files are the actual
compiled cede08e re-runs. The `repro-stdio.mjs` script is unchanged from those
runs. A nonzero exit for these three negative controls is expected on the
baseline, and is not reported as a passed test.

A further negative control on cede08e exposed two historical-branch problems:
erasing the newest successor left a surviving graph edge without a redirect;
and after editing a target's valid time in-place, rolling back the newest
branch rebuilt the older branch from the target's new time instead of its
original edge-event coordinate. These were reproduced via independent SQLite
connections and the redirect index on source checkouts. The [negative result](cede08e.json)
and [corrected f9b21b result](f9b21b.json) show the original 2026-01-02 coordinate
is recovered in both scenarios, rather than the incorrect 2026-02-01 or a
missing redirect. The reproducer is [coordinate-repro.mjs](coordinate-repro.mjs).

The corrected version `f9b21bfee4bbd53fc6f853da9ea87ee67c8c9f67` also passed
eight new source-level lifecycle/independent-connection regressions and CLI
and full TypeScript checks. In particular, three connections with warmed
retrieval and graph views must observe newly imported data, including current,
historical-as-of, related-edge and redirect results.

## Separate real stdio lifecycle matrix after the fixes

Exact compiled version: `f9b21bfee4bbd53fc6f853da9ea87ee67c8c9f67` (not a later
merged candidate). Duration 53.031 seconds, 429 MCP calls, 42 completed
competing lifecycle groups, zero unexpected assertion/transport errors.

| Scenario | Groups | Actual outcomes |
|---|---:|---|
| Erasure vs keyed exact replay vs direct link | 12 | 5 successful replays before erase / 7 after-erase refusals; 9 links before erase / 3 after-erase refusals |
| Erasure of entire chain vs strict correction | 12 | 6 corrections accepted before erasure / 6 explicit missing-predecessor refusals |
| Rollback vs exact replay vs current retrieval | 12 | 5 exact replays before rollback / 7 rolled-back-key refusals |
| CLI import of old export vs erasure | 6 | No erased memory reappeared, including a second import after erasure |

Exported snapshots were kept local only; imported contents were entirely
synthetic. In addition, a separately produced portability snapshot was imported
into the running database and all three warmed stdio processes observed its
correct latest and historical values and replacement graph. Holding a genuine
SQLite write lock for 6.5 seconds caused the expected busy/locked failure.
The failed request key was not reserved; after lock release another process
successfully committed that key once and the third produced its exact replay.
All three services were restarted (six child processes in total, all closed).

The independent verifier read the original 441-event stream and completed
database using a read-only connection. It found exactly 79 successful unique
keys and persisted receipts, of which 36 were privacy-erased tombstones and
12 referred to reverted commits. Six failed strict keys had no durable receipt.
There were 33 final memory-node rows and 94 ledger commits; graph and redirect
pairs were consistent; full SQLite integrity and foreign-key checks passed.
No erased or rolled-back node, FTS row, adjacent edge or redirect remained.
The original matrix log SHA-256:
`5cbc1fe39bcac5c311a42cce4925d1c90caa7dbbe38bbd0ff9a69e909474e57b`.
See [matrix summary](matrix-summary.json), [independent verifier result](matrix-independent-verification.json)
and [raw synthetic events](matrix-events.jsonl.gz).

## Reproducers

Use an exact checkout with its existing dependency lock, build the CLI, then
run from a different directory with a fresh synthetic output path.

```sh
node docs/experiments/redirect-lifecycle-c8d0a53-f9b21b/repro-stdio.mjs /path/to/built-checkout /path/to/fresh-output cycle
# Separate fresh output directories for rollback-edge and nested-link.
node docs/experiments/redirect-lifecycle-c8d0a53-f9b21b/matrix.mjs /path/to/built-checkout /path/to/fresh-matrix-output 12
python3 docs/experiments/redirect-lifecycle-c8d0a53-f9b21b/verify-matrix.py /path/to/fresh-matrix-output
# Run the source-level coordinate reproduction with tsx installed in the checkout:
node --import tsx docs/experiments/redirect-lifecycle-c8d0a53-f9b21b/coordinate-repro.mjs /path/to/source-checkout /path/to/fresh-coordinate-output
```

The compressed synthetic events are exact unmodified event bytes. No actual
database, profile settings, credentials, temporary environment, or package
binary is included. The independent database audit can be repeated by running
the scripts with new synthetic output directories.

**Boundary:** original replacement event coordinates are recoverable from
complete modern edge/target ledger records. A legacy or imported edge without
the relevant target history falls back to the existing graph-rebuild convention
of current target coordinates; a missing historical row cannot always be
distinguished from old imported history. The tested correction therefore does
not establish that all forms of legacy ledger damage can be detected or that
every historical time for an untracked import can be reconstructed. This is
not evidence of physical power loss, production throughput, native Windows
client behavior, or cross-project authorization. The database tests are
sequential/contending SQLite lifecycle operations within one synthetic store,
not actual signed-in AI agent sessions.
