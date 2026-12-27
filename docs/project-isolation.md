# Multi-tenant REST and MCP

Set `CORTEXDB_TENANCY_FILE` to serve multiple tenants and projects. Each credential grants access to one project and one role. REST and MCP Streamable HTTP can use the same configuration and storage root.

## Initialize one private project

From a trusted parent directory, choose a new directory that does not exist. Run under the account that will serve the project.

```sh
cortexdb project-init --dir ./private --tenant acme --project search --require-review
```

The command creates three separate token files, a digest-only tenancy configuration and a Git ignore file. It prints no secrets. The directory is owner-only on Windows and mode 0700 on POSIX, with token files mode 0600. Existing directories are never reused. Keep the parent private. A failed initialization may leave an incomplete directory. Use a fresh name for a retry.

Set `CORTEXDB_TENANCY_FILE` to the absolute path of `private/tenancy.json` for REST and MCP. Give each client only its own token through a protected channel. Use the manual steps below for additional credentials. Keep admin credentials separate from normal agents. Omit `--require-review` to permit direct writer submissions.

## Issue, rotate and revoke credentials

Run these commands in the operator account against the private directory containing tenancy.json. Use the twelve-character actor ID from the list or Inspector. Replace the example IDs with the intended credentials.

```sh
cortexdb project-token list --dir ./private --tenant acme --project search
cortexdb project-token issue --dir ./private --tenant acme --project search --role reader
cortexdb project-token rotate --dir ./private --tenant acme --project search --actor aabbccddeeff
cortexdb project-token revoke --dir ./private --tenant acme --project search --actor 112233445566
```

Issue and rotate write a new private token file under the new actor ID and report its path. Rotate retains the original role. No old token file is overwritten. Update clients to use the new file and restart any stdio proxy using the old one. For an overlap period, issue a replacement first, test the new client, then revoke the old actor. Keep a working administrator token. The final credential for a project can only be rotated.

The CLI validates the complete configuration and replaces it atomically. Do not edit the file concurrently or share the private directory with agents. If an interrupted command leaves .token-update.lock, confirm no operator is updating credentials, inspect the current list and reconcile new token files before removing the stale lock. Treat files without an active actor as unused secrets.

REST and MCP HTTP recheck the regular configuration file on authenticated requests and before queued tool dispatch. Use atomic replacement for manual edits. The file must be at most 4 MiB. Changed grants require a fresh MCP session. Unaffected clients can keep their sessions. Requests already executing may finish. A missing or malformed file suspends project access until repaired. Changes to the storage root or audit path require a restart. When using systemd LoadCredential the running processes receive snapshots, so deploy the updated configuration and restart both units after every change.

## Linux system services

The packaged units in `deploy/systemd` target a fresh systemd host with DynamicUser and LoadCredential support. Reserve the name `cortexdb` and ensure there is no existing account, group or state directory by that name. Both units share a service identity. The state directory is private to that identity. Project grants still control access within the shared service.

Install a trusted build including dist, package.json and production dependencies in /opt/cortexdb, readable but not writable by the service. Make the supported Node executable available in the system service PATH. As an operator, run `cortexdb project-init --systemd --dir ./private --tenant acme --project search --require-review` in a private directory. Install only tenancy.json at /etc/cortexdb/tenancy.json with root ownership and mode 0600. Keep the raw tokens outside the service. Install both unit files into /etc/systemd/system and reload the service manager. Start cortexdb-rest.service and cortexdb-mcp.service. Both listen on loopback, on ports 7333 and 7777 respectively. Restart both after credential changes.

Before serving clients, verify both service processes run under the same non-root UID, /var/lib/cortexdb is mode 0700, a separate unprivileged user cannot read the database, and an authorized REST write is searchable over MCP. The units isolate the storage account. They do not encrypt the database or attribute client operations to OS users.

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

Run on loopback and terminate TLS at a reverse proxy for network clients. Restrict filesystem access to the service account and trusted operators. For normal configuration files, token and role changes are applied on subsequent requests.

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
| `admin` | Writer operations plus writing guardrails, archiving, rolling back, erasing, and rating retrieval paths |

The services return HTTP 401 for missing or invalid credentials. REST returns HTTP 403 for denied operations. MCP returns a tool error for denied calls. REST `GET /health` is available without credentials and reports liveness.

Set `CORTEXDB_HTTP_RATE_LIMIT` and optionally `CORTEXDB_HTTP_RATE_WINDOW_MS` to limit requests per credential. REST and MCP enforce separate budgets. MCP counts protocol requests such as initialization and allows an authenticated owner to close a session even when its budget is exhausted.

The same endpoint also accepts stateless MCP `2026-07-28` clients. Each stateless call supplies its own project credential. [MCP version compatibility](mcp-compatibility.md)

Existing standalone databases continue to use their current settings in single-project mode. Tenancy uses its own storage roots and credentials. The network endpoints in tenancy mode exclude server-side file and Git imports and shared webhooks. Use the trusted local CLI with an explicit project database path for filesystem operations. For text and vector-cache encryption, configure the same pre-provisioned `CORTEXDB_ENCRYPTION_KEY` or existing `CORTEXDB_KEY_FILE` for both services. [Upgrade an existing cache](local-operations.md#protect-an-existing-vector-cache)

## Connect a stdio Agent to the separate server process

Run the MCP HTTP service under an account that owns the project data. Give the Agent process its own account with read access to one project token file. The proxy runs as the Agent and only opens that token file and the MCP connection. The data directory, tenancy configuration and database keys stay with the server account.

Use this command and argument list in a stdio client’s MCP server entry, substituting the absolute path to the installed CortexDB CLI and the Agent’s token file.

```json
{
  "command": "node",
  "args": [
    "/absolute/path/to/cortexdb/dist/cli.js",
    "mcp-proxy",
    "--upstream", "http://127.0.0.1:7334/mcp",
    "--token-file", "/agent-private/project-token.txt"
  ]
}
```

The remote server enforces the token’s project and role for every forwarded tool operation. Use HTTPS for an upstream outside loopback. File and directory access for the two accounts is managed by the operating system.

## Require review before project writers save memories

Set `"requireReview": true` in a project entry and reconnect clients with changed grants. Writer tokens use `memory_manage` or `POST /v1/manage` with `op: "candidate_submit"`, a UUID `request_id`, and candidate `content`. Optionally supply `topic`, `provenance`, and evidence records with `kind`, `ref`, and `at`. Reuse the request ID for a retry.

Project admins can list the queue with `op: "candidate_list"` and decide with `op: "candidate_review"`, the submitted `id`, and `decision: "approve"` or `"reject"`. They can supply updated evidence while approving. Local Inspector operators can review the current database under **Management → Candidate review**. A candidate must still pass the evidence checks. For general memories, a candidate captured before a newer, still-current, incompatible user-stated assertion stays pending unless a fresh user reference at or after that assertion is supplied. This check uses the conservative configuration conflict parser (not a semantic similarity guess), never silently replaces either assertion, and does not treat task/runtime-scoped candidates as general memory. Unparseable content remains outside the check. Once decided, the queue clears its copy of the submitted text. For new approvals, admins can read the evidence used in the decision with `candidate_list` and `state: "approved"`. The evidence and submission fingerprint rotate with the encryption key and are removed when the linked fact is erased. References are supplied by the reviewer or submitter. The service checks their format and age without fetching external systems. A project may hold up to 1,000 pending candidates.

## Bound concurrent work

Each REST or MCP server process defaults to eight executing tool requests and 32 waiting requests. Set `CORTEXDB_MAX_INFLIGHT` and `CORTEXDB_MAX_QUEUED` to adjust those limits. A full queue returns REST 503 with `Retry-After`, or an MCP tool error. A disconnected, cancelled or expired request leaves the waiting queue before its tool runs.

Asynchronous search stops at the next cancellation check. An in-progress synchronous SQLite transaction runs to completion. Use the fact write’s `request_id` to retry an operation whose response was lost. The request queue works alongside per-project rate limiting.

## Project audit

Set `"auditLog": "./audit.jsonl"` alongside `root` in the tenancy file to audit authenticated mutation attempts over REST and MCP. Give the server write access to the log's parent directory. Both services append to the same log when they share the configuration. Only trusted operators should read or rotate this file because it contains metadata across projects.

Each event records the time, tenant, project, role, transport, operation and a pseudonymous credential identifier. The request ID links the `started` event to `returned` or `failed`. Permission refusals for known mutations appear as `denied`. Request bodies, fact contents and tokens are excluded. `returned` means the handler returned a result, which may be a no-op. If the log cannot accept a `started` event, the mutation stops before reaching the database. A process exit or disk failure can leave an unmatched `started` event. For retention and independent preservation, manage the log through your existing local logging system.

For a local view, launch `cortexdb ui --db <current-project-memory.db>` with the same `CORTEXDB_TENANCY_FILE` and open **Management → Database status**. Inspector shows up to 30 mutation events for that database from the last 256 KiB of the log.
