# MCP version compatibility

The current server uses TypeScript SDK 1.29.0. We checked the compiled CLI over Streamable HTTP against the handshake protocol and the newer stateless wire format.

| Probe | Observed result |
| --- | --- |
| SDK client using the `2025-11-25` handshake | Connected, listed the CortexDB tools and called `memory_manage` with `op=stats`. |
| `2026-07-28` stateless `server/discover` | Returned HTTP 400 and JSON-RPC error `-32000` because the server expected initialization. |

Clients that support both protocol eras can fall back to the handshake when a modern request receives a legacy error. MCP clients limited to the stateless revision require a server upgrade. Compatibility for the newer revision depends on per-request metadata, method headers and stateless discovery. Maintaining backwards compatibility also requires preserving the current handshake paths and testing project credentials across both paths. [MCP versioning and compatibility](https://modelcontextprotocol.io/specification/2026-07-28/basic/versioning) · [Streamable HTTP binding](https://modelcontextprotocol.io/specification/2026-07-28/basic/transports/streamable-http)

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
