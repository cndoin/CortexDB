# Installed runtime stability and release acceptance

These checks run real REST and MCP processes on a synthetic SQLite database.
Their results apply to the stated workloads, machine and runtime versions.

## Evidence for 2.2.0

The release uses a [600-second mixed read/write run](experiments/runtime-2.2.0-600s.json) on Windows, a separate forced-contention test and the packaging checks in GitHub Actions. **The 24-hour run was interrupted.** The longest attempt reached 1,610 rounds and 6,444 writes before a failed read around host shutdown. Its recovered data matched the restored copy. No part of that attempt counts toward the completed 600-second run. See the [test history and recovery checks](experiments/release-2.2.0.zh-CN.md).

## Reproduce with a fresh package install

Use the exact release-candidate tarball, record its SHA-256, and install it into an
isolated npm prefix. Use Node.js 22+ and Python 3 with its standard SQLite module.
The probe uses the installed launcher and does not use the source checkout or
a user's configuration or database.

From the repository, run (replace paths and version with the actual candidate):

```sh
node scripts/verify-runtime-stability.mjs \
  /path/to/prefix/lib/node_modules/@cndoin/cortexdb \
  /path/to/new-synthetic-output-directory \
  2.2.0 600
```

The output path must not exist. The package manifest must match the explicitly
specified version. The timed probe records SHA-256 for the manifest and key
runtime files and compares the hashes again before accepting a result.
Record the tarball digest separately.
The workload operates on loopback, uses a synthetic bearer token, requests no
external model calls, and strips inherited configuration credentials from the
child process environment. No physical power loss, production user data,
paid model account, or native client GUI is exercised. On Windows the probe samples working set size using `tasklist.exe`. On Linux it reads `VmRSS` from `/proc`. Samples are optional and do not establish the absence of leaks.

Choose a duration between 25 and 259,200 seconds. For a one-day run set the last argument to `86400`. Runs longer than an hour space writes at least 30 seconds apart and reopen services every 30 minutes. Shorter runs target a one-second write interval and 15-second restarts. See `periodMs`, `restartPeriodMs`, the sampled WAL and database sizes, peak working sets, in-flight operations, timeouts, busy errors and per-operation p50, p95, p99 and maximum in the result. A partial `progress.json` is evidence of the sampled period only. Check `result.json` and its final integrity assertions before claiming a completed run.

For long runs, `activeMs` starts after setup and seeding. It must reach the requested duration. A one-day run also requires at least 2,736 completed rounds (95% of the nominal 2,880), at least 94 individual service restarts, no sampling delay of 60 seconds or more, and zero unexpected busy errors, connection resets or timeouts. Each round must account for exactly four successful corrections and four expected strict conflicts. The probe compares the original synthetic text to each returned write and checks the full conflict metadata. On completion it compares ordered row digests for nodes, commits, write receipts and edges in the source, backup and restored copies. Each chain's latest receipt is replayed after restart and restore. An interruption requires a new run. Avoid combining partial runs. RSS sampling on Windows is asynchronous, and skipped samples are counted separately.

### Match an installed release to a completed run

```sh
node scripts/verify-release-soak.mjs \
  /path/to/prefix/lib/node_modules/@cndoin/cortexdb \
  /path/to/one-day-run/result.json
```

The default verifier requires a complete one-day report. A 600-second report fails that check. To compare the CLI in a 2.2.0 installation to the published shorter test, use the same command as the release workflow.

```sh
node scripts/verify-release-soak.mjs \
  /path/to/prefix/lib/node_modules/@cndoin/cortexdb \
  docs/experiments/runtime-2.2.0-600s.json --2.2.0-600s
```

This option accepts version 2.2.0 only. It requires a full 600 seconds, a one-second cycle target, a 15-second restart schedule, at least 540 cycles and 78 individual service restarts. Both profiles check the probe hash, failures, recovery invariants and CLI JavaScript. The digest covers relative paths and contents in sorted order, with CRLF normalized to LF. It excludes installed dependencies and the compiled Next.js interface. Verify downloads against the checksums from the same release.

## Reproduce writer contention

Run the dedicated regression with a fresh output directory. It takes about 27 seconds on a local installation.

```sh
node scripts/verify-runtime-stability.mjs \
  /path/to/prefix/lib/node_modules/@cndoin/cortexdb \
  /path/to/new-writer-check \
  2.2.0 --contention
```

1. Warm four connections per transport and hold an independent SQLite write transaction for about 11.3 seconds. Queue a write on each server, then send six more on warm sockets. Verify that health responds within three seconds, all eight writes succeed and each receipt replays through the other transport.
2. Hold a second lock until the servers report a typed `database_busy` after about 15 seconds. Verify REST 503 and `Retry-After`, MCP error metadata and an unchanged count of nodes, commits and receipts after release. Retry each original request explicitly, then check cross-transport replay and database integrity.
3. Keep intentional busy responses in this separate test. The timed workload treats any such failure as a failed run.

A synchronous wait at [SQLite BEGIN IMMEDIATE](https://www.sqlite.org/lang_transaction.html) can stall HTTP reads long enough for idle deadlines on other connections to expire. Write, link, feedback and state-changing management handlers now yield between lock attempts and never repeat the mutation. Node versions with [keepAliveTimeoutBuffer](https://nodejs.org/api/http.html#serverkeepalivetimeoutbuffer) also allow extra internal time for pending socket reads. The buffer leaves the advertised idle lifetime unchanged. Other synchronous work, disk faults and client disconnects can still interrupt requests.

## After an interruption

Preserve the failing directory and the failure report. Check `failureDetails` for the operation and underlying network code, and `services` for the child exit status before cleanup. A generic `fetch failed` alone does not identify a connection reset. Compare the timestamps with the host event log and any independent disk latency samples. Stop writers and run `db-check` on the original store. Make a CLI backup, then restore to a new path and check the receipt history there. A lost response does not establish whether the operation committed. Concurrent chains can settle after another chain has failed, so the last progress counter may be lower than the number of durable writes.

For an exact retry of a keyed request, keep the same request ID, input, topic, predecessor IDs, screening policy and strict flag. A matching stored receipt is replayed. When a competing revision has already committed, inspect the conflict before proceeding. Avoid creating a new request key to work around a conflict. See [local operations](local-operations.md) for the write contract.

## Runtime assertions

- Four independent topic chains run in parallel through one REST process and one
  MCP HTTP process sharing a SQLite database. Each round races two strict
  replacements. Exactly one must commit, the other must return a typed
  `strict_replacement_conflict`. Replay the winner over the other transport and
  require its entire receipt to be identical. Current search must not show
  stale same-topic facts.
- Reopen both services periodically, then replay the current receipt again,
  verify current and past-time queries against the synthetic historical seed,
  and reject a reused key with different input as a typed
  `write_request_key_conflict`. An unauthenticated health check must not expose
  the route surface; wrong-token writes must return 401.
- Take a real CLI backup while services remain open but no mutation is in
  flight. Restore to a new file via the CLI, reopen both services on that
  restored database, and repeat current/history/replay/authorization assertions.
  Compare exact ledger and row counts among source, snapshot and restored
  copy, plus the CLI database check, SQLite quick check and foreign-key check.
- Any unexpected condition fails the probe, writes a failure record, and stops
  all owned child processes. On success it writes `result.json`. Retain the
  machine-readable result and separate fixture artifacts from user files.

The workload is intentionally small and synthetic. Timing is descriptive only.
A distinct acceptance run is required for each release candidate; prior-version
probe evidence is not evidence for the new version.

## Complementary suite coverage (not proof of complete feature coverage)

| Area | Focused regression examples |
| --- | --- |
| Temporal and current retrieval | historical-search, temporal, temporal-diff, scoped-clock, redirect-lifecycle-concurrency |
| Cross-transport correction/replay | rest-strict-conflict, strict-replacement-sdk, storage-receipt-sprint, structured-errors-sdk |
| Persistence/crash recovery | chaos, storage-integrity-sprint, storage-legacy-integrity-sprint, maintenance |
| Backup/restore and protected storage | storage-whole-file-backup-sprint, backup-retention, encryption-policy, key-rotation |
| Isolation and access control | tenancy, project-runtime, project-review, transport-origin, rate-limit-wire |
| Search and context quality | engine, determinism, service-api-surface, retrieval-mixed, compiler-v2, solver-cache, injection |
| Other API functions | mcp-handlers, mcp-stdio-contract, service-api-surface, mcp-tools, guardrails, feedback/learning and graph-related tests |
| Portability and imports | portability, import-reserved-id, document-import, markdown-roundtrip, test-report-capture |
| Browser interaction | inspector-inventory, workspace-visual-acceptance, strict-correction-receipt, candidate-review-receipt, graph-operator-safety, inspector-failure |

Run the full Node, Python, and Chromium suites and release workflow in addition
to this probe. Test genuine target-client discovery/installation separately.
