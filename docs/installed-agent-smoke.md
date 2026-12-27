# Installed agent setup smoke: evidence and limits

The independent harness `scripts/smoke-installed-agents.mjs` takes a **disposable installed package directory**, not a source checkout. It checks a real npm executable link, local project-only configuration, unchanged repeated registration, honest failure if a requested actual registration was skipped, and the exact configured launcher.

The harness uses a new home, project, temporary directory and synthetic database. It does not inherit credentials or custom agent paths, and it does not log in or invoke any model. It launches the exact generated MCP command from another working directory with an empty PATH; the selected relative database path includes whitespace and Unicode. It checks newline-delimited JSON-RPC stdout, the eight advertised core tools, persistence of a write receipt and retrieval after a restart. An optional absolute Codex executable also validates the configuration through the real local `codex mcp get` parser, then exercises that returned command. This is native configuration discovery, not a native AI model session or GUI test.

## Observed installation on 2026-12-27

- **Baseline adapter revision:** `b3d3203c`, compiled package with fresh source archive, not a published release.
- **Host:** Linux x86_64; Node v24.24.0; npm 11.21.3.
- **Package:** 502 included files; npm tarball 17,268,384 bytes (16.47 MiB); artifact SHA-256 `67f09bdf5bbcc507ba87bf6d2a0312d70a0cc9614aa8689df7f4292c10d89b43`.
- **Fresh consumer install:** 218 packages, npm reported 31 seconds using an existing local tarball cache, `npm ci --offline --ignore-scripts --omit=dev`, with a consumer lock derived from the source lock and the freshly packed package's integrity. No dependency symlink was used.
- **Dependency footprint:** the installed consumer's actual file-size sum was 1,124,521,314 bytes (~1.05 GiB); filesystem disk allocation reported about 1.2 GiB. The largest allocated directories were ONNX Runtime Node (~288 MiB), Next.js (~217 MiB), ONNX Runtime Web (~141 MiB), and @next packages (~107 MiB). This includes UI and neural tooling even though this probe did not invoke either.
- **Passed:** installed npm executable, clean dry run, project-only registration, identical second registration, doctor, absolute launcher with no PATH, selected database first-use creation, restart replay and search. Optional native Codex config read passed using `codex-cli 0.172.0-alpha.2`. No model calls. The subsequent no-op registration assertion was added after this baseline run; re-run against the final integrated package.

### Reproduction and boundaries

For ordinary online installation, use the standard package tarball procedure documented in the script header. Here the ordinary fresh no-lock offline npm installation was attempted and failed with `ENOTCACHED`: the local cache contained dependency tarballs but not the required registry metadata. Therefore the source-lock-derived installation was used to exercise the actual package and fresh dependencies without network access.

The 31-second observation is not an online installation time, a cross-platform benchmark, a first-use GUI build time, or evidence that normal unrestricted lifecycle hooks succeed. Windows, macOS, real external agent approval/restart workflows and model behavior were not exercised by this probe. The package has a substantial dependency footprint; a lightweight agent-only package is a possible future optimization, rather than a change to dependency layout during this reliability sprint.

## Integrated adapter candidate verification

The integrated candidate `cd0678fdeababfcaaabcc24ed616e18794adfacf` was tested from its exact committed source archive and verified compiled CLI (successful build marker), then freshly packed and installed in a new consumer. The source dependency lock was adapted to the consumer and pinned to the new tarball's integrity, exactly as for the baseline; the installed dependencies were not reused or symlinked.

| Evidence | Observed |
|---|---|
| Artifact files | 521 |
| Tarball bytes | 17,312,977 (16.51 MiB) |
| SHA-256 | `763e7e12776e09a72c52d67b9e58f40b7ffe822d89d8667b32e49fb3dbbbc0a9` |
| Installed production packages | 218 |
| Offline locked install (npm report) | 28 seconds |
| Apparent installed bytes | 1,124,703,531 (~1.05 GiB) |

**Pass:** candidate's original installed smoke and expanded independent smoke both returned zero. The latter checks an actual skipped named-target install fails, an audit path colliding with the selected config (including a Linux hard-link alias) refuses the operation without changing either file, a project-only registration never touches home config, the repeated install remains identical, and the chosen Unicode/space-containing relative DB path persists from a different launch directory. Exact launcher with empty PATH passed discovery, write, restart replay and search.

All **17 generated configuration formats** launched the installed MCP binary directly and exposed the eight core tools with an independent selected database: Claude Code, Codex, Cursor, Windsurf, Devin, Cline, Roo Code, Copilot, Continue, Claude Desktop, Gemini, OpenCode, OpenCode v1, OpenClaw, Hermes, Continue CLI, and LangChain. The real local Codex CLI (`0.172.0-alpha.2`) also parsed its isolated registration through `codex mcp get`, and that returned command replayed the same stored receipt.

The installed `doctor --probe` was independently verified on a populated database with both Claude Code-style project configuration and Codex native configuration. It discovered five read-only tools, did not modify the database file bytes or registration, refused a missing DB without creating it, and rejected an advanced encryption-environment sentinel without revealing its value. No model calls, real user configurations, native AI approval workflows or online registry installations were used. The 17 direct-launch checks are not 17 independent real native agent sessions.

## Actual Codex App Server client, not just configuration discovery

The same `cd0678fdeababfcaaabcc24ed616e18794adfacf` candidate passed the repository's native Codex MCP scenario against both a disposable compiled source fixture and the **freshly installed npm tarball** described above. For the latter, only the external validation scripts were copied into the disposable installed package's scripts directory; the compiled CLI and installed dependencies remained unmodified.

Observed client: `codex-cli 0.172.0-alpha.2`, actual wire client `codex-mcp-client`, negotiated MCP protocol `2025-06-18` via `initialize` and `notifications/initialized`. The native App Server advertised exactly 8 canonical core tools and successfully performed all 9 ordered calls:

`memory_write`, `memory_write`, `memory_link`, `memory_search`, `memory_context`, `memory_history`, `memory_feedback`, `memory_verify`, `memory_manage`.

The actual fixture validates returned IDs/content, binds the related calls to IDs returned by the server, matches each successful wire response to its request, and independently ran the installed CLI's `db-check` against the resulting database. Database integrity passed. The native thread used an isolated private profile, ephemeral session, read-only permission, approval never, **no execution environments**, and a loopback-only model-provider dead end. The test asserted **zero model requests**; it did not use a cloud model or sign in. The first two attempts with the unnecessary local execution environment failed before tool discovery because this Linux host's nested filesystem sandbox helper rejected its app-server socket directory permissions. Explicitly disabling execution environments in the direct MCP-only thread resolved that without weakening the sandbox.

The native Codex client and its MCP runtime are real, but this is a scripted fixture, not autonomous model reasoning or a GUI test. The local executor had no other native Claude, Grok, Gemini, OpenCode or Cursor executable available on PATH. Their previous documented compatibility evidence is not a new native retest; the 17 export-level direct-route results remain separate from this one actual native client result. Hook mode and interactive approval dialogs were not re-tested.

## Final adapter runtime candidate: eb8fe8e

After the core and structured-readiness changes, an entirely new consumer installation was made from the exact committed runtime candidate `eb8fe8e16f0137b44d2e58b19442747dc77a04a3`, its source archive, and compiled CLI verified by the matching successful build marker. This is a separate measurement from the preceding historical artifacts, not a relabeling of their evidence.

| Evidence | Observed |
|---|---|
| Artifact files | 521 |
| Tarball bytes | 17,318,492 (16.52 MiB) |
| SHA-256 | `acd4a1f6f6acd11e776eb8d15a60b07993cb954f9815e645ea8e65f4a1f59360` |
| Fresh installed production packages | 218 |
| Offline locked installation (npm report) | 37 seconds |
| Apparent installed bytes before adding validation scripts | 1,124,722,110 (~1.05 GiB) |

Linux x86_64, Node 24.24.0 and npm 11.21.3; the fresh consumer was installed with `npm ci --offline --ignore-scripts --omit=dev` using the source-lock-derived consumer lock and the fresh tarball's integrity. No dependency symlink or preceding consumer installation was reused.

**Installed agent smoke:** all 17 config-export direct launches passed again against the exact installed command, with eight canonical tools and separate selected databases. Clean dry run, refusal of skipped actual registration, same-path/hard-link audit alias rejection without config mutation, project-only registration, stable reinstall, selected DB first use, exact launcher with empty PATH, persisted receipt replay/search after restart, and read-only probe five tools/unchanged bytes passed. Native Codex configuration discovery passed separately.

**Actual native App Server:** the real `codex-cli 0.172.0-alpha.2` used its own `codex-mcp-client` and negotiated MCP `2025-06-18` through `initialize` and `notifications/initialized`. It discovered exactly 8 canonical tools and completed the same nine tool calls in order. Installed CLI `db-check` passed on the resulting database. The native test reported zero model requests and explicitly disabled execution environments. Only external validation scripts were copied into the disposable package's scripts folder; the actual compiled package and installed dependencies were untouched.

**Structured machine readiness:** independent `scripts/smoke-installed-doctor-json.mjs` passed 11 reports using the installed CLI and a populated synthetic database. Each report was a single versioned JSON line with the matching process exit code:

- Missing registration: `not_ready`, exit 1, `config_missing`.
- Matching registration + missing DB: `first_use`, exit 0, `database_parent_not_created`.
- Probe of missing DB: `not_ready`, exit 1, `probe_database_missing_or_unsafe`; no DB or directory created.
- Existing readable/writable DB: `ready`, exit 0, `database_path_accessible`.
- Existing DB with read-only discovery: `ready`, exit 0, `probe_discovered`, 5 tools.
- Advanced environment and disabled registration: `not_ready`, exit 1 with the appropriate reason; no sentinel secret or private root path disclosed.
- Actual POSIX read-only mode (0400) and write-only mode (0200): as non-root UID 1000, effective OS access denial was independently checked. Both ordinary doctor and probe returned `not_ready`, exit 1, `database_file_inaccessible`; the probe specifically reported `probe_prerequisites_not_ready` without starting the server.

Database and registration file bytes were identical before and after readiness/probe checks, and the permission-test fixture was restored and removed. No user settings or real records were used. These are installation and local transport results, not a neural/HNSW performance benchmark, an online unrestricted lifecycle installation, a Windows/macOS execution test, a new native GUI/other-agent session, or a cloud-model or hook-mode validation. Historical compatibility evidence remains separate.
