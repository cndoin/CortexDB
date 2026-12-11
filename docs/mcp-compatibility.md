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

On 2026-12-11, the vendor clients below connected to the compiled CortexDB CLI at revision `d124b07`. Each client used stdio and a separate SQLite database seeded only by its own test write. Each discovered all 23 tools, successfully called `memory_write`, found the exact written text with `memory_search`, and returned node statistics from `memory_manage` with `op: "stats"`.

| Client | Discovery seen on the wire | Test entry point |
| --- | --- | --- |
| Codex CLI `0.174.0-alpha.17` | `server/discover`, MCP `2026-07-28` | Codex App Server listed the thread's tools and called each with `mcpServer/tool/call`. |
| Claude Code `2.1.341` | `server/discover`, MCP `2026-07-28` | Headless Claude Code loaded an explicit `--mcp-config` with `--strict-mcp-config`. |
| Cursor / Grok Build TUI `2.0.15` | `initialize` and `notifications/initialized`, MCP `2025-11-25` | Grok Build loaded the project's `.cursor/mcp.json`. Its actual tool calls identified the client as `Cursor`. |

Claude Code and Grok Build received deterministic tool-selection responses from loopback model endpoints. Their own MCP runtimes negotiated the protocol and performed the calls against CortexDB and SQLite. This exercise covers local client compatibility. Cloud model sign-in and the Cursor desktop UI are outside the measured scope.

To repeat the database round trip, configure an isolated MCP server entry with the absolute Node executable as `command` and `["<checkout>/dist/cli.js", "mcp", "--db", "<scratch>/memory.db"]` as `args`. Use the client's MCP controls to list tools, write a unique test sentence with `memory_write`, search its distinctive words with `memory_search`, then request `memory_manage` statistics. Save the client version, transport, protocol revision, and tool outcomes.

[Codex App Server](https://learn.chatgpt.com/docs/app-server) · [Claude Code MCP](https://code.claude.com/docs/en/mcp) · [Grok Build MCP](https://docs.grok.com/build/features/mcp-servers) · [Cursor's transition to Grok Build](https://grok.com/news/cursor-is-now-grok-build)
