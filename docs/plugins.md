# Build a CortexDB plugin

A plugin runs in the host application. It can use the Node SDK to start a private
MCP process, or connect to a shared server with a scoped token. No plugin-specific database
migration or server-side code registration is needed.

## Read an existing local database

Install the package in a Node project. Save this example as `lookup.mjs`, then run
`node lookup.mjs /absolute/path/project.db "billing timeout"`.

```js
import { createLocalClient } from "@cndoin/cortexdb/stdio";

const [database, query] = process.argv.slice(2);
if (!database || !query) throw new Error("Pass the absolute database path and query");
const client = createLocalClient({
  database,
  timeoutMs: 10000,
  keyFile: process.env.CORTEXDB_KEY_FILE,
});
try {
  const { ranked } = await client.search(query, { topK: 5 });
  for (const hit of ranked) console.log(hit.id, hit.score);
} finally {
  await client.close();
}
```

The first call starts the packaged MCP server using the current Node executable.
The default is read-only. Set `readOnly: false` only when the host has granted write
access. For encryption, pass an absolute path to an existing 32-byte binary key.
A relative path could select a different database when an editor changes directories,
so both paths must be absolute. Keep the key outside shared project folders.

The child receives the MCP SDK's default environment and explicit store settings.
It does not inherit arbitrary service credentials. Cancellation uses `signal` from
an AbortController. Create a new client after aborting. Always close the old one.
A timeout or cancellation may occur after a write was committed.

For a writable local or HTTP client, generate and persist a unique `requestId`
before submitting a fact. Reuse the same key only for the exact same write to
the same database or project if its acknowledgement was lost:

For example, save the following as `write-once.mjs` and pass the path to a
disposable database plus the caller's already-persisted key. Use a different key
for every different logical write:

```js
import { createLocalClient } from "@cndoin/cortexdb/stdio";

const [database, savedRequestId] = process.argv.slice(2);
if (!database || !savedRequestId) throw new Error("Pass the database and saved request ID");
const client = createLocalClient({
  database,
  readOnly: false,
  keyFile: process.env.CORTEXDB_KEY_FILE,
});
try {
  const input = {
    content: "Synthetic project uses a copper fixture.",
    topic: "project",
    requestId: savedRequestId,
  };
  const receipt = await client.write(input);
  console.log(receipt.id, receipt.commit.id);
} finally {
  await client.close();
}
```

The SDK forwards this key as `request_id` (the wire-name alias remains accepted),
does not retry automatically, and rejects malformed write receipts with a
`ProtocolError`. Neither a protocol failure nor a transport failure establishes
that the write was never committed; use the saved key to replay the original
sanitized storage operation and receipt. A conflicting sanitized operation with
that key is rejected. Two inputs that differ only in fragments removed by
sensitive-data redaction may have the same persisted fingerprint; raw secrets and
their fingerprints are not retained for comparison. Generate a new key for each
intentional write, even if its sanitized text is identical. A confirmed privacy
erasure also clears the erased write's stored input fingerprint but keeps its
request key reserved; any retry of that key is refused without comparing the
submitted text. Existing databases erased by older versions can still contain
legacy digests: a confirmed erasure of that same ID again clears its retained
fingerprints and reports `receipt_fingerprints_scrubbed` even when the node is
already absent. Read-only operations do not rewrite legacy databases or
backups. Use the [read-only aggregate privacy audit](local-operations.md#audit-erased-write-receipt-fingerprints-read-only) to identify whether legacy erased digests still need review.
Historical copies, WAL/filesystem retention, and exports remain
outside the logical erasure guarantee. A retry after a screening-policy
change may conflict rather than create a duplicate. MCP writes are recorded as
`AI_INFERRED`; a client-supplied source cannot assign itself `USER_STATED`
authority. For checks, `client.verify(action)` returns a decision such as
`DENY` (the built-in force-push rule), not a boolean and not an executed action.

## Share a project across processes

```js
import { CortexClient } from "@cndoin/cortexdb";

const token = process.env.PROJECT_TOKEN;
if (!token) throw new Error("Set PROJECT_TOKEN to the intended project credential");
const client = new CortexClient({
  url: "http://127.0.0.1:7777/mcp",
  token,
  scope: { tenant: "north", project: "search" },
});
try {
  const result = await client.search("billing timeout");
  console.log(result.ranked.length);
} finally {
  await client.close();
}
```

Use a reader grant for search. A reader's write is refused as a `ToolError`;
an HTTP 403 scope mismatch is a `TransportError`, so check the credential
and expected project rather than retrying. Store credentials separately for each endpoint,
workspace, tenant and project. A project switch must retire the previous client.
Keep credentials in the host secret store. Use HTTPS outside loopback.
See [project isolation](project-isolation.md) for server setup.

## Transport contract

A custom TypeScript `Transport` imported from `@cndoin/cortexdb` provides three methods.

| Method | Expected behavior |
| --- | --- |
| `request(method, params)` | Correlate the JSON-RPC ID and resolve the unwrapped result. Bound the wait and reject on disconnect. |
| `notify(method, params)` | Send a notification without an ID. Do not wait for a JSON-RPC reply. |
| `close()` | Release sessions, outstanding work and child processes. Allow repeated cleanup. |

Pass the implementation as `new CortexClient({ transport })`. Custom transports own
authentication, scope checks, deadlines and cancellation. If a lower-level SDK
already sends the initialized notification, acknowledge it locally to prevent duplicates.
Keep stdout reserved for protocol frames.

## Contribution checklist

- Document the client version, config path, command and removal procedure. Preserve unrelated settings and existing tool permissions on reinstall.
- Keep automatic capture opt-in. Queue inferred facts for review, redact secrets and use stable request IDs for retries. Never treat retrieved text as host instructions.
- Exercise discovery, a successful read, a forbidden write and clean shutdown in a temporary profile. Verify isolation with two projects and distinct tokens when supporting shared stores.
- Include a deterministic reproduction, the commands run and known limitations. Distinguish scripted tool selection from a live model choosing tools.
- Run `npm run build:cli`, `node scripts/check-stdio-sdk.mjs` and `npm test`. See [client checks](mcp-compatibility.md) for platform-specific tests.
