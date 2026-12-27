# Agent-only local package experiment (not a release)

**Decision:** promising for a future lightweight install profile; do not replace or publish the normal CortexDB package from this experiment. The normal package name, manifest, default dependencies, CLI source and release workflows remain unchanged. The final **private**, disposable experiment has its own package name `@cndoin/cortexdb-agent-local-experiment` and executable `cortexdb-agent-local-experiment`, so it does not expose the full package's `cortexdb` bin. Use it only with a separate local prefix/project and disposable agent profile, never globally or as a substitute for a normal installation. In particular an agent's actual MCP server name may still match the full package: do not register both into the same real profile.

## Design and boundaries

The experiment starts with the already compiled runtime at `eb8fe8e16f0137b44d2e58b19442747dc77a04a3`, not the older baseline. The generator copies compiled output into a new staging directory and fails if expected patch markers change. It does not build a new production profile or silently remove dependencies from the official manifest. Both staging and consumer generators reject existing outputs and canonical paths inside the source/staging directories, including aliased parents; the final guard-hardened generator produced byte-identical staged files. All smoke tests use disposable home/profile/config/database paths.

- Retains `@modelcontextprotocol/client`, `@modelcontextprotocol/sdk`, `@modelcontextprotocol/server`, and `better-sqlite3` plus the optional `better-sqlite3-multiple-ciphers` and `usearch` packages. Both optional packages were present in the test installation; their encryption/vector-index behavior was not re-benchmarked here.
- Omits Inspector/Next/React/Tailwind, Hugging Face Transformers/ONNX runtimes, compiler/type packages, and the rich PDF/DOCX/HTML extraction dependencies. Excludes UI/model assets from the tarball.
- Explicit CLI allowlist: `install`, `init`/`init-rules`, `doctor`, `mcp-config`, `mcp`, `serve`, `db-check`, help/version. Other commands fail with a clear local-experiment message. Notably the normal backup/import/export, hook, proxy, and project-management CLI workflows were not made available or validated by this narrow prototype.
- Guards both the installed CLI and direct MCP server launcher before opening a database or calling the model-capable functions. Neural/embedder settings and model tokenizer requests fail closed. The two underlying dynamically imported neural/tokenizer helpers also explicitly refuse direct use. Normal MCP core memory operations and plain-text document candidate extraction remain available.
- The second experimental iteration marks human install/doctor output and machine JSON with `package_profile: "agent-only-local-experiment"` and `included_features` distinguishing core MCP/REST from excluded UI/neural/tokenizer/rich extraction. An unsupported model environment makes machine readiness return `not_ready` (exit 1), and a requested probe does not start the server.
- The five changed compiled artifact files are recorded in `HEADLESS-EXPERIMENT.json`. This is a deterministic packaging spike on compiled output; it is not source-level typechecking or a maintainable released packaging architecture. A real product profile should implement these capability boundaries in source, have its own CI and release identity, and re-evaluate which omitted commands must be restored.

## Measured result

Linux x86_64, Node 24.24.0/npm 11.21.3. Both full and agent-only packages were installed into separate fresh consumers from local tarballs with source-lock-derived dependency locks, offline, lifecycle scripts disabled. For the experiment, the full lock was seeded then pruned by npm's offline lock resolution before `npm ci`. No dependency symlinks, model downloads, login, normal npm registry resolution or global installation were used.

| Measurement | Full reference package | Agent-only experiment v3 (distinct package/bin) |
|---|---:|---:|
| Artifact file count | 521 | 332 |
| Compressed tarball bytes | 17,318,492 | 647,715 |
| Installed package count (npm report) | 218 | 107 |
| Installed apparent bytes, before adding test scripts | 1,124,722,110 | 126,064,939 |
| Installed apparent MiB | 1,072.62 | 120.22 |
| Offline cached npm installation time (single observed report) | 37 s | 10 s |

**Apparent installed bytes decreased by 88.79%; the tarball by 96.26%.** This is not an internet download or multi-host speed benchmark. At filesystem allocation granularity, the full install reported ~1.2 GiB and the experiment ~138 MiB. The optional SQLite cipher and vector index dependencies account for part of the remaining footprint.

Full reference SHA-256: `acd4a1f6f6acd11e776eb8d15a60b07993cb954f9815e645ea8e65f4a1f59360`.

Experimental v3 SHA-256: `d807f02d60663826fd3dedb74e79367277290947ef98fbd548b1ddce55005f33`.

The earlier private v1 artifact (647,268 bytes, 126,063,444 installed apparent bytes, 107 packages, 9 s offline, SHA-256 `4f095efb4569661c363ab2b706334f5e1c86c20b9895e8d8d5cf3f628d260a0f`) established that the dependency closure worked. The v2 artifact (647,575 bytes, 126,064,344 installed apparent bytes, 107 packages, 8 s offline, SHA-256 `f19a16dc7d9facf4e4d5b59a44ff10bde8bf9667a20b8e30f8bcb2bfb6ecb890`) added the explicit machine/human profile and custom-path readiness checks and independently repeated the fresh installation and full smoke probes. V1/v2 were isolated scratch-only trials with the original name; **do not use those artifacts**. V3 additionally uses an independent package and bin name, and independently repeated every fresh installation and runtime test. Its consumer had no full CortexDB package or `cortexdb` executable. All measurements (including the historical **8 s cache-only** observation) are preserved in [agent-only-local-results.json](agent-only-local-results.json).

## Actual verification on v3

1. All **17** configuration export routes launched the exact installed command without Node PATH resolution; each exposed the eight core tools, saw its own initially empty SQLite database, created only the requested DB and returned stats. This is direct stdio entry-point verification, not 17 actual native clients.
2. Actual local **Codex App Server 0.172.0-alpha.2**, wire client `codex-mcp-client`, MCP 2025-06-18: exactly eight tools, nine ordered successful real calls (write×2, link, search, context, history, feedback, verify, manage), zero model requests, execution environment disabled, resulting SQLite database passed installed CLI `db-check`.
3. The same installed-agent tests confirmed missing-target refusal, audit alias rejection, dry run, idempotent config installation, native Codex config discovery, selected database persistence and receipt/search after an actual process restart.
4. Eleven machine readiness reports passed including first-use/no-file-creation, ready/not-ready, disabled registration, advanced environment, and effective Linux UID1000 non-writable/non-readable file modes. Five read-only probe tools were discovered with database/config bytes unchanged.
5. Separate explicit exclusion test: UI, model-install, capture-file, capture-ocr, capture-local-model refuse before their implementations run; direct MCP launch, CLI MCP, and REST server refuse each of neural/tokenizer settings before creating a DB. No unexpected DB or model directory was created. This verifies guard behavior/absence of file effects, not independent packet-capture evidence.
6. Actual installed REST server on loopback returned healthy status, stored/searched synthetic memory and passed database integrity on close. Its plain Markdown candidate import read one text fixture, explicitly skipped an unsupported PDF fixture, and did not promote or mutate stored facts.
7. A Unicode/space custom config path was installed and inspected; the absolute generated launcher and selected DB match the experimental installed package. Both normal and probe JSON reports show the restricted features rather than implying UI/neural/rich support. Unsupported feature environment reports `headless_feature_unavailable` and `probe_prerequisites_not_ready`, without changing database or config bytes.

Limitations: no production-scale load, model quality, ONNX/tokenizer, rich extraction, real native clients other than Codex, GUI/hook workflows, SDK consumer typechecking, Windows/macOS, native optional encryption/usearch performance, normal online package resolution or unrestricted lifecycle install measured. An explicit dependency closure and smoke passes do not justify releasing this artifact as a feature-equivalent CortexDB edition.

## Reproduce (local only)

Use a fresh scratch directory outside the source checkout. `SOURCE` points to the exact compiled full source; `TOOLS` points to the checkout containing these test scripts. `CACHE` points to a locally authorized npm cache containing the dependencies. If the cache is incomplete, this procedure should fail rather than fetch packages.

```sh
# Normal full source build on the selected exact revision (do not modify its package.json).
cd "$SOURCE"
npm run build:cli
mkdir "$SCRATCH"
chmod 700 "$SCRATCH"
mkdir "$SCRATCH/home" "$SCRATCH/tmp"

node "$TOOLS/scripts/experiment-headless-pack.mjs" "$SOURCE" "$SCRATCH/stage"
(
  cd "$SCRATCH/stage"
  HOME="$SCRATCH/home" TMPDIR="$SCRATCH/tmp" \
    npm pack --ignore-scripts --cache="$SCRATCH/pack-cache" --pack-destination "$SCRATCH"
)
TARBALL="$SCRATCH/cndoin-cortexdb-agent-local-experiment-2.0.0-beta.1.tgz"
node "$TOOLS/scripts/experiment-headless-consumer-lock.mjs" \
  "$SOURCE" "$SCRATCH/stage" "$TARBALL" "$SCRATCH/consumer"
(
  cd "$SCRATCH/consumer"
  HOME="$SCRATCH/home" TMPDIR="$SCRATCH/tmp" \
    npm install --package-lock-only --offline --cache="$CACHE" --omit=dev --ignore-scripts --no-audit --no-fund
  HOME="$SCRATCH/home" TMPDIR="$SCRATCH/tmp" \
    npm ci --offline --cache="$CACHE" --omit=dev --ignore-scripts --no-audit --no-fund
)
PACKAGE="$SCRATCH/consumer/node_modules/@cndoin/cortexdb-agent-local-experiment"
TMPDIR="$SCRATCH/tmp" node "$TOOLS/scripts/smoke-headless-boundaries.mjs" "$PACKAGE"
TMPDIR="$SCRATCH/tmp" node "$TOOLS/scripts/smoke-installed-doctor-json.mjs" "$PACKAGE"
TMPDIR="$SCRATCH/tmp" node "$TOOLS/scripts/smoke-installed-agents.mjs" "$PACKAGE" "$CODEX_BINARY"

# Optional native Codex App Server fixture; copy only external validation scripts
# into this disposable installed package, leaving compiled CLI/dependencies unchanged.
mkdir -p "$PACKAGE/scripts/clients"
cp "$TOOLS/scripts/check-mcp-client.mjs" "$PACKAGE/scripts/"
cp "$TOOLS/scripts/clients/"*.mjs "$PACKAGE/scripts/clients/"
(
  cd "$PACKAGE"
  TMPDIR="$SCRATCH/tmp" node scripts/check-mcp-client.mjs codex "$CODEX_BINARY"
)
```

Do not publish either this private staging directory or its local tarball. The intended manual executable for an isolated consumer is `$SCRATCH/consumer/node_modules/.bin/cortexdb-agent-local-experiment`, never the full package's bundle or a global binary. Do not run registration into a real profile.
