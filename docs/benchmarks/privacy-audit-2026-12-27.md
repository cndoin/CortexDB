# Independent privacy audit and exact rollback regression

The reviewed local core snapshot was `408ffc99ee78d3eecc55a264f98a04a2c3bee688`, based on `c8d0a53aa752cb5dc3aff81a512ebe21e4215b0c`. All evidence uses synthetic temporary databases. No existing user database, key or backup was changed.

## New bounded operator diagnostic

`db-privacy-check --db <existing-file>` reports aggregate erased-receipt verifier counts from a single read-only transaction. Independent tests cover legacy and current receipts, legitimate schema absence, malformed shape, future/damaged files, wrong whole-file encryption key, and immutable offline snapshots.

- Compiled CLI and TypeScript typecheck passed.
- The first diagnostic-focused suite passed 77/77 (no skips or failures), including the real native encryption driver. A separately compiled encrypted-snapshot check returned exit 2 and one legacy digest; a wrong key returned exit 1 with null counts. The snapshot SHA-256 did not change, and the report did not expose any fixture names, text, digests, or paths.
- The follow-up receipt fingerprint guard suite passed 15/15. Malformed input digests, BLOB values, and erasure markers attached to live writes no longer pass replay or backup admission. Valid legacy erased digests remain compatible.
- The exact rollback suite passed 87/87. A node before-image missing only its content had previously produced a false successful rollback with the new text and old commit identity; modern missing content now refuses integrity, backup and rollback without mutating any committed fact. Historical incomplete format-1 undo is explicitly unavailable. Legitimate redacted after-images and sealed previous text remain supported.
- The prior independent compiled-CLI durability probe was rerun on this exact final snapshot: 11/11 checks and 27/27 expected CLI results.

## Concurrent receipt audit

The writer committed 50 synthetic WAL transactions, each publishing one legacy erased digest plus one scrubbed receipt together. The reader independently opened and audited the database 84 times. All 84 reads completed with consistent counts, no unavailable samples, and 37 distinct observed committed counts. Final counts reconciled at 50 legacy receipts, 50 distinct erased IDs, 50 scrubbed receipts, zero unexpected shapes.

[Structured run evidence](results/privacy-audit-concurrency-408ffc9.json)

Re-run after building:
```sh
npm run build:cli
node scripts/verify-privacy-audit-concurrency.mjs
```

The script records the current revision and sample count, which can vary with scheduling. Its invariant is parity among complete snapshots, not a minimum sampling rate. The test does not establish production throughput, OS-wide forensic erasure, physical power-loss behavior, or Windows-specific filesystem durability.
