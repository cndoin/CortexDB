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
