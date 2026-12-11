# Multi-tenant REST and MCP

Set `CORTEXDB_TENANCY_FILE` to serve multiple tenants and projects. Each credential grants access to one project and one role. REST and MCP Streamable HTTP can use the same configuration and storage root.

## Configure projects

Generate an independent credential for every agent or integration. The first line is the bearer token to give the client. The second is its SHA-256 digest for the configuration file.

```sh
node -e "const c=require('node:crypto');const token=c.randomBytes(32).toString('base64url');console.log(token);console.log(c.createHash('sha256').update(token).digest('hex'))"
```

Save a file such as `tenancy.json`. Replace the digest placeholders with the lowercase, 64-character digests. Repeat the project object for each tenant and project pair. A digest can appear only once.

```json
{
  "root": "./projects",
  "projects": [
    {
      "tenant": "acme",
      "project": "search",
      "tokens": [
        { "sha256": "<reader-digest>", "role": "reader" },
        { "sha256": "<writer-digest>", "role": "writer" },
        { "sha256": "<admin-digest>", "role": "admin" }
      ]
    }
  ]
}
```

Tenant and project identifiers are 1–63 lowercase ASCII letters, digits, dashes or underscores and start with a letter or digit. Relative roots resolve against the configuration file's directory. In this example, each project's SQLite database, graph, vector index, history and idempotency keys live under `projects/tenant-acme/project-search/`.

## Start the services

Run on loopback and terminate TLS at a reverse proxy for network clients. Restrict filesystem access to the service account and trusted operators. Restart every process using the file to apply token rotation or permission changes.

REST in PowerShell

```powershell
$env:CORTEXDB_TENANCY_FILE = 'C:\CortexDB\tenancy.json'
cortexdb serve --port 7333
```

MCP in a second PowerShell terminal

```powershell
$env:CORTEXDB_TENANCY_FILE = 'C:\CortexDB\tenancy.json'
$env:CORTEXDB_HTTP_PORT = '7334'
cortexdb mcp
```

Send `Authorization: Bearer <project-token>` to REST at `http://127.0.0.1:7333` or configure an MCP Streamable HTTP client with the same header at `http://127.0.0.1:7334/mcp`. Optional headers `X-CortexDB-Tenant` and `X-CortexDB-Project` can assert the expected project. A mismatch returns HTTP 403. Request bodies cannot select a different project's database. An MCP session belongs to the credential that initialized it.

| Role | Project operations |
|---|---|
| `reader` | Search, context, history, action verification, stats, candidate capture, conflict lookup, related memories, and retention or rollback previews |
| `writer` | Reader operations plus writing ordinary facts, recording links and feedback, and promoting candidates |
| `admin` | Writer operations plus writing guardrails, archiving, rolling back, and erasing |

The services return HTTP 401 for missing or invalid credentials. REST returns HTTP 403 for denied operations. MCP returns a tool error for denied calls. REST `GET /health` is available without credentials and reports liveness.

Set `CORTEXDB_HTTP_RATE_LIMIT` and optionally `CORTEXDB_HTTP_RATE_WINDOW_MS` to limit requests per credential. REST and MCP enforce separate budgets. MCP counts protocol requests such as initialization and allows an authenticated owner to close a session even when its budget is exhausted.

The same endpoint also accepts stateless MCP `2026-07-28` clients. Each stateless call supplies its own project credential. [MCP version compatibility](mcp-compatibility.md)

Existing standalone databases continue to use their current settings in single-project mode. Tenancy uses its own storage roots and credentials. The network endpoints in tenancy mode exclude server-side file and Git imports and shared webhooks. Use the trusted local CLI with an explicit project database path for filesystem operations. For text and vector-cache encryption, configure the same pre-provisioned `CORTEXDB_ENCRYPTION_KEY` or existing `CORTEXDB_KEY_FILE` for both services. [Upgrade an existing cache](local-operations.md#protect-an-existing-vector-cache)

## Project audit

Set `"auditLog": "./audit.jsonl"` alongside `root` in the tenancy file to audit authenticated mutation attempts over REST and MCP. Give the server write access to the log's parent directory. Both services append to the same log when they share the configuration. Only trusted operators should read or rotate this file because it contains metadata across projects.

Each event records the time, tenant, project, role, transport, operation and a pseudonymous credential identifier. The request ID links the `started` event to `returned` or `failed`. Permission refusals for known mutations appear as `denied`. Request bodies, fact contents and tokens are excluded. `returned` means the handler returned a result, which may be a no-op. If the log cannot accept a `started` event, the mutation stops before reaching the database. A process exit or disk failure can leave an unmatched `started` event. For retention and independent preservation, manage the log through your existing local logging system.

For a local view, launch `cortexdb ui --db <current-project-memory.db>` with the same `CORTEXDB_TENANCY_FILE` and open **Management → Database status**. Inspector shows up to 30 mutation events for that database from the last 256 KiB of the log.
