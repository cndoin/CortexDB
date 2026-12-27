# Versioned refusal metadata and cross-transport restart validation

Baseline: c8d0a53aa752cb5dc3aff81a512ebe21e4215b0c. This change introduces an optional CortexDB V1 error envelope for a deliberately small set of explicitly proven rejections, not a new execution policy or an automatic retry mechanism. The machine contract and recovery boundaries are in [Local operations](../local-operations.md#machine-actionable-rejection-receipts).

## Measured evidence

Linux x86_64, Node 24.24.0, Python 3.12, synthetic disposable SQLite stores only:

- 175/175 targeted Node regressions across REST, MCP stdio and HTTP, SDK response integrity, strict replacements, rates, queue, redaction/erasure and webhooks; final additional narrow guard checks 27/27 (overlapping suites, not additive).
- Python SDK: 23 real-process tests, 6 rate-limit tests, 28 HTTP transport tests; 57/57. Tests exercise old/malformed/error responses, invalid UTF-8 / duplicated keys, status/operation mismatches, actual queue/rate distinctions, stale strict correction, opposite review, keyed replay and loss of acknowledgement.
- Actual compiled SDK and CLI, separate processes: TypeScript `createLocalClient` stdio, real Python client over REST after restart, then actual TypeScript MCP HTTP after another restart and raw stateless MCP 2026-07-28 wire. The original strict correction receipt was byte-value-equivalent at each reuse; the losing strict correction and conflicting payload for the winner's key could not add a memory commit. One synthetic candidate was deliberately rejected, then opposite decisions across transports were refused while repeating its existing decision remained safe. Only the two intended memory ledger commits persisted. Final real `db-check` passed; no model calls.
- The prior exact c8d0a53 compiled TypeScript SDK and Python source SDK also spoke to the changed server, retaining their old exception class/status and human-readable message, successful exact-key replay, and unchanged store stats. Compatibility with arbitrary older third-party clients is not claimed; clients that insist on strict JSON property equality will need to allow the additive property.

The compiled probe's raw machine summary is [structured-error-wire-results.json](structured-error-wire-results.json). It contains no personal configuration, database, local filesystem path, or live account. The validation script can run without the prior SDK; supplying the separate previous checkout additionally exercises both previous SDKs:

```sh
npm run build:cli
node scripts/check-structured-error-wire.mjs
# Optional exact previous-version compatibility:
node scripts/check-structured-error-wire.mjs "$PREVIOUS_BUILT_CHECKOUT"
```

The script creates a temporary store/profile, starts the actual CLI and both MCP transports, uses Python's standard-library HTTP SDK, and deletes the synthetic fixture. It is a local smoke test, not a production performance or crash/power-loss test. It does not reinterpret a transport-level MCP 429 with uncorrelated JSON-RPC ID, an unexpected storage exception, a privacy-erased receipt, or a generic 4xx/5xx as proof of rejection. Existing HTTP status and legacy text remain compatible; uncertainty is explicitly exposed as unknown.
