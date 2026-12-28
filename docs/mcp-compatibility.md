# MCP version compatibility

The compiled CLI supports the `2026-07-28` stateless protocol and the `2025-11-25` handshake. Both HTTP versions share the configured MCP endpoint, and stdio selects a version when the client connects.

| Probe | Observed result |
| --- | --- |
| SDK 1.29.0 over HTTP | The existing session-based client can list tools and make authenticated calls. |
| SDK 2.5.0 pinned to `2026-07-28` over HTTP | Discovery, tool listing, write and search work without an MCP session ID. |
| SDK 2.5.0 pinned to `2026-07-28` over stdio | The compiled CLI negotiates the pinned version, lists tools and returns project statistics. |
| HTTP request for an unsupported revision | HTTP 400 includes JSON-RPC code `-32022` and a supported-version list. |

Both HTTP modes use the same bearer authentication, rate limits and project grants. A stateless request authenticates independently and uses its credential's project and role. The SDK handles discovery, request metadata and HTTP method headers. [MCP versioning and compatibility](https://modelcontextprotocol.io/specification/2026-07-28/basic/versioning) · [TypeScript SDK migration guide](https://ts.sdk.modelcontextprotocol.io/v2/migration/support-2026-07-28)

## Reproduce the stateless probe

Start the compiled CLI with `CORTEXDB_HTTP_PORT=7334` and a dedicated temporary database. Send the probe to the loopback listener.

```sh
CORTEXDB_HTTP_PORT=7334 node dist/cli.js mcp --db ./data/mcp-compat.db
```

```sh
curl -i http://127.0.0.1:7334/mcp \
  -H 'Content-Type: application/json' \
  -H 'Accept: application/json, text/event-stream' \
  -H 'Mcp-Protocol-Version: 2026-07-28' \
  -H 'Mcp-Method: server/discover' \
  -d '{"jsonrpc":"2.0","id":1,"method":"server/discover","params":{"_meta":{"io.modelcontextprotocol/protocolVersion":"2026-07-28","io.modelcontextprotocol/clientInfo":{"name":"revision-probe","version":"1"},"io.modelcontextprotocol/clientCapabilities":{}}}}'
```

The response includes a discovery result. If bearer authentication is configured, include the appropriate Authorization header on every request.

## Native client checks on Windows

On 2026-12-13 the following clients connected over stdio to the compiled CortexDB CLI at revision `d218246`. Each discovered 23 tools. Each made nine successful calls covering all eight core tools. Two writes supplied distinct IDs for a SUPPORTS edge. Search, context and history returned the test fact. Positive feedback raised activity, verification returned a verdict and management returned node statistics.

| Client | Discovery seen on the wire | Test entry point |
| --- | --- | --- |
| Codex CLI `0.177.4` | `server/discover`, MCP `2026-07-28` | Codex App Server listed the thread's tools and called each with `mcpServer/tool/call`. |
| Claude Code `2.1.341` | `server/discover`, MCP `2026-07-28` | Headless Claude Code loaded an explicit `--mcp-config` with `--strict-mcp-config`. |
| Cursor Desktop `2.6.22` | `cursor-vscode`, `initialize`, MCP `2025-11-25` | Built-in `anysphere.cursor-mcp` discovered the user configuration and handled all nine calls through its MCP lease. |
| Grok Build TUI `2.0.15` | `initialize` and `notifications/initialized`, MCP `2025-11-25` | Grok Build loaded the project's `.cursor/mcp.json`. Its actual tool calls identified the client as `Cursor`. |

Claude Code and Grok Build received deterministic tool-selection responses from loopback model endpoints. Their own MCP runtimes negotiated the protocol and performed the calls against CortexDB and SQLite. This exercise covers local client compatibility. Cloud model sign-in and the Cursor desktop UI are outside the measured scope.

Run the following from the repository root with native executable paths. Each invocation uses an isolated temporary profile and database, validates the handshake and matches responses to tool requests. The harness prints a JSON summary and removes the scratch directory.

```sh
npm run build:cli
node scripts/check-mcp-client.mjs codex /path/to/codex
node scripts/check-mcp-client.mjs claude /path/to/claude
node scripts/check-mcp-client.mjs grok /path/to/grok
node scripts/check-cursor.mjs /path/to/Cursor.exe
node scripts/check-cursor.mjs /path/to/Cursor.exe --wire
node scripts/check-mcp-client.mjs codex /path/to/codex --hook
node scripts/check-mcp-client.mjs claude /path/to/claude --hook
```

Cursor Desktop runs a temporary extension test host with a disposable profile and workspace.
The first pass uses the installed entry as written. The `--wire` pass inserts a stdio
observer that checks the handshake, tool list and ordered calls on one server process.
Both passes check returned content and IDs. The tests exercise the built-in client
without interactive model selection or a signed-in cloud account.

With `--hook`, both client checks verify that a prompt delivers the expected memory ID to a loopback model endpoint without including the corresponding stored text. Both hosts discover the generated project files under a temporary working directory. Codex uses a private CODEX_HOME, checks both generated commands and their source paths, then records their exact hashes in that disposable profile. Claude Code loads only the project settings source. Both clients must return the local PreToolUse rule's denial of a harmless echo marker. The checks leave the operator's settings unchanged and do not exercise interactive trust dialogs.

[Codex App Server](https://learn.chatgpt.com/docs/app-server) · [Claude Code MCP](https://code.claude.com/docs/en/mcp) · [Grok Build MCP](https://docs.grok.com/build/features/mcp-servers) · [Cursor's transition to Grok Build](https://grok.com/news/cursor-is-now-grok-build)

## Hermes Agent

With Python 3.13 in a separate virtual environment, run the following from the repository root.

```sh
npm run build:cli
python -m pip install 'hermes-agent[mcp]==0.19.0'
python -B scripts/check-hermes.py
```

The compiled CLI records the absolute path of the Node interpreter used to generate
the configuration. Regenerate it if Node moves. This avoids a managed Node download
when Hermes starts the server. Windows checks passed on Hermes 0.19.0 with MCP 1.26.0
and Hermes source revision `05862f9e` with MCP 2.3.0.

The test writes the exact output of `mcp-config --target hermes` to a temporary profile's
`config.yaml`. Hermes reads the profile, starts CortexDB over stdio and dispatches nine
calls through its registry. The test checks the requested database file and reuses the
generated memory IDs for linking, history and feedback. Tool selection is scripted.

## OpenClaw and Continue CLI

Run the following from the repository root with installed clients. The Windows run used Node 26.13.1.
Pass paths to the OpenClaw package directory and the Continue CLI entry file.

```sh
npm run build:cli
node scripts/check-openclaw.mjs /path/to/node_modules/openclaw
node scripts/check-continue.mjs /path/to/node_modules/@continuedev/cli/dist/cn.js
```

OpenClaw 2026.12.10 checks the generated configuration with `mcp probe`. Its internal
session runtime then dispatches all eight tools. The test depends on that version's
internal module path. Continue CLI 1.5.47 runs in headless mode against a loopback
OpenAI-compatible endpoint that selects the same tools and checks their responses.
Both tests use temporary profiles and verify the target database exists. They do
not exercise cloud accounts, the OpenClaw Gateway UI or the Continue IDE extension.

Generate a Continue CLI configuration fragment with
`cortexdb mcp-config --target continue-cli --db /path/to/memory.db`.
Merge its array into the assistant's `mcpServers` list, retaining the existing model definitions.

## Cline and Roo Code

The installer prefers `~/.cline/data/settings/cline_mcp_settings.json` for Cline 4.
It writes the stdio command, arguments and environment under `transport`. Existing
legacy editor settings remain a fallback when the new file is absent. To inspect
the selected path first, run `cortexdb install --target cline --dry-run`.

Run `npm run build:cli` and extract the official VSIX archives into separate directories.
The test expects the extracted `extension` folder with its own `package.json`.

```sh
node scripts/check-editor-agent.mjs /path/to/roo-cline-3.54.0/extension
node scripts/check-editor-agent.mjs /path/to/cline-4.1.28/extension
```

Pass the VS Code executable path as a second argument when needed. The harness runs a
temporary VS Code profile with a generated workspace and writes the configuration there
before first launch. Workspace trust prompts are disabled only in that instance.
Roo Code exposes its MCP hub through its sidebar provider. Cline 4.1.28 exports task
commands only, so the harness adds a reference to its MCP hub in a temporary copy.
Both checks use the extension's own discovery and dispatch code. They cover nine calls
across the eight core tools. They do not exercise model selection or interactive approvals.

## Compact discovery

Set `CORTEXDB_TOOL_PROFILE=core` in the MCP server environment or the project stdio proxy environment to advertise only the eight canonical tools. Read-only and project permissions can reduce the list further. Restart the server and refresh the client's tool list. The default includes legacy aliases for existing integrations.

This setting reduces the schemas sent to the model. It does not grant or revoke access. Cached legacy calls still pass through the same permission checks. In proxy mode the local filter can only narrow the upstream list.

Use `cortexdb mcp-config --target hermes --core-tools` to print a compact configuration or `cortexdb install --target cursor --core-tools --dry-run` to preview installation.

## Qwen Code and Kiro (local configuration)

Both accept the `mcpServers` map with a local executable, arguments and environment. Install with `--target qwen-code` or `--target kiro`; aliases `qwen` and `kiro-cli` resolve to the same targets. Start with `--dry-run`. Use `--project-only` to avoid changing global configuration. Global Qwen profiles follow `QWEN_HOME`, including relative paths. For Kiro CLI V3, use a valid absolute `KIRO_HOME` that is neither the home directory nor its ancestor; invalid explicit values are refused instead of silently changing the default profile. IDE and other CLI versions should use their actual default or explicit config file.

A registration does not confer trust or automatic approvals. Existing per-server policy is preserved, and the user must review the client's own security prompts. The direct SDK launch check is:

```sh
npm run build:cli
node scripts/check-agent-configs.mjs qwen-code kiro
```

This opens the exact generated command and checks discovery plus isolated database statistics. It is not a native Qwen/Kiro GUI session, trust-dialog check, signed-in agent session or cloud/mobile deployment. Official configuration references: [Qwen settings](https://qwenlm.github.io/qwen-code-docs/en/users/configuration/settings/), [Qwen MCP](https://qwenlm.github.io/qwen-code-docs/en/users/features/mcp/), [Kiro MCP](https://kiro.dev/docs/mcp/configuration/), [Kiro CLI settings](https://kiro.dev/docs/cli/reference/settings/).

### Real Qwen Code CLI discovery

On Linux, Qwen Code 0.32.0 independently loaded both CortexDB's global and
workspace registrations. The global server reported Connected and opened the
synthetic database; the workspace server reported Pending approval without
creating a database or changing the global registration. No approval was
granted, and no model was invoked. This is native configuration and discovery
evidence, not model-driven tool execution or a Windows/macOS result.

To reproduce with a separately installed Qwen CLI (the published JavaScript
entry file), build CortexDB and run:

```sh
npm run build:cli
node scripts/check-native-qwen-registration.mjs /absolute/path/to/qwen-code/cli-entry.js
```

The helper creates disposable profiles, disables telemetry where supported,
and removes the temporary databases. It does not approve the workspace.
