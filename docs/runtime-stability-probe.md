# Installed runtime stability and release acceptance

This probe complements the unit suite and browser E2E suite; it is not a claim of
100% branch coverage, arbitrary workload throughput, or indefinite production uptime.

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
  2.0.0-beta.3 600
```

The output path must not exist. The package manifest must match the explicitly
specified version; the script also reports SHA-256 of package.json, CLI entry
and MCP server entry. Those three file hashes do not replace the tarball hash.
The workload operates on loopback, uses a synthetic bearer token, requests no
external model calls, and strips inherited configuration credentials from the
child process environment. No physical power loss, production user data,
paid model account, or native client GUI is exercised. RSS collection is
Linux-specific and does not establish the absence of leaks.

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
