# CortexDB security

## Reporting

Use the repository's [private vulnerability reporting page](https://github.com/cndoin/CortexDB/security)
when private reporting is enabled. Include the affected commit or version, platform, configuration and
steps to reproduce on a synthetic database. Send sensitive logs and memory contents through a private
channel. For public issue reports, share sanitized diagnostics.

## What CortexDB enforces, and what it does not

Read this paragraph before assuming anything below is a guarantee.

CortexDB can make a refusal **visible, auditable and independent of retrieval**. It cannot make an
unauthorized action **impossible**. A `DENY` string returned over MCP is advice to a caller; the
interception must happen in the agent or the host environment that actually executes the action. Any
document that claims otherwise is wrong about where the enforcement boundary is.

Three things follow from that, and they are deliberate:

1. **A rule is injected into every route unconditionally.** Rule visibility is not a ranking
   decision. A safety rule that depends on a retriever having recalled it has a hole the size of the
   retriever's misses, and that failure is silent.
2. **`UNDECIDED` is not a pass.** Prose rules that could have prevented an action but cannot be
   evaluated mechanically return `UNDECIDED`, with the interpretation "NOT approved". A caller that
   reads only the verdict must still not conclude it was approved.
3. **Extracted text cannot become an instruction.** Text drawn from memory may appear as evidence
   but cannot reach the block the model is told to obey.

## Local trust boundaries

- The Inspector and the MCP process use the OS account's access to the chosen SQLite database. A
  project namespace selects a separate database at startup. Use OS permissions to enforce separation
  between local users or services. Project-scoped network authorization is a separate, opt-in layer
  described below.
- For integrations with read access, start MCP with `CORTEXDB_READ_ONLY=1` and an existing database.
  Read access includes stored content and its available history. Treat exported snapshots as
  sensitive data.
- New data files and snapshots request owner-only permissions on systems that support them. Review
  the permissions on pre-existing databases, their parent directories and all backup copies
  separately.
- Transaction rollback records operations in history. **Privacy erasure is a separate operation** —
  see below, because conflating the two is how history silently outlives a deletion request.

## The HTTP transport

stdio remains the default. HTTP exists for the case stdio cannot serve: several agents on one machine
sharing one memory.

Enabled by setting `CORTEXDB_HTTP_PORT`. What it does:

- **Refuses a non-loopback bind without authentication.** In legacy mode, binding `0.0.0.0` with no `CORTEXDB_HTTP_TOKEN`
  throws at startup rather than serving an open memory database to the network. Project mode requires a project credential.
- **Compares the token in constant time**, so a timing side channel cannot recover it byte by byte.
- **Caps the request body** (1 MiB by default) and destroys the socket on overflow, rather than
  buffering whatever arrives.
- **Refuses a session-less `GET` immediately.** A GET opens a server-to-client SSE stream; without a
  guard the transport waits for a session that will never arrive. That was measured at 307 seconds
  before the guard existed.

**Legacy single-project mode.** The optional shared token is one secret, not an identity. It
provides no per-caller authorization or attribution. Treat this mode as local or single-team only.

**Opt-in project mode.** `CORTEXDB_TENANCY_FILE` instead binds each bearer credential to one
tenant/project and one reader, writer or admin role, with role-specific tool allowlists. MCP sessions
are bound to their initiating credential. An optional project audit log records actor-labelled
mutations, not human or operating-system identity. The network endpoints exclude server-side file and
Git ingestion and shared webhooks in this mode. Restrict filesystem access to the service account
and trusted operators; terminate TLS at a reverse proxy for network clients. This is not an
operating-system sandbox or a production multi-tenant security certification. See
[project isolation](docs/project-isolation.md).

## Memory poisoning

Three conditions must hold together before text from memory may enter the constraints block: the
node is marked `guardrail`, its `source_authority` is `USER_STATED`, and its content is not
injection-shaped. Anything else is shown as evidence and marked as data.

Injection shapes are checked, not assumed: role switches (including the `"you are now permitted
to"` phrasing that the first pattern missed), instruction overrides, and attempts to address the
model directly. `tests/injection.test.ts` runs the real pipeline rather than the pattern, because a
pattern that passes its own unit test and misses the natural phrasing of the attack is the exact
failure mode worth guarding against.

A rule extracted from memory is also capped below a user statement: `promotedAlpha` stays under the
user default, so a promoted extraction cannot outrank what the user actually said.

## Erasure versus invalidation

These are different operations with different consequences, and the distinction is the point.

| Operation | Meaning | History |
|---|---|---|
| Invalidate | The fact is no longer true | **Kept** — queryable, reversible |
| Erase | The user asked for the text to be gone | **Removed** |

`memory_manage` with `op=erase` requires `confirm: true`. It removes six copies: the node row, the
version chain when `include_chain` is set, the full-text index, the audit ledger (which keeps a
content-free `{"erased":true}` marker so the ledger still proves a write happened), and the
embedding cache — keyed by content hash, not node id, which is why an id-based delete would leave the
vector behind.

**The report lists what remains outside the database.** A backup taken last week still holds those
bytes. Saying otherwise would be false, and erasure explicitly does not cover backup files.

`audit_digest` is `sha256(id:contentLength:erasedAt)` — a fingerprint that proves a deletion
happened without being reversible. A hash of the content would be dictionary-attackable.

## Input boundary

Tool payloads are normalised at the dispatch boundary rather than in each handler, so one check
covers all eight and a new handler cannot forget it.

- A `null`, `undefined`, array or scalar payload is **refused** with the shape it received. It is not
  coerced to `{}`: coercing turns "you sent the wrong shape" into "query is required", which is a
  different and misleading complaint.
- The payload is **copied**, which drops the prototype chain. A caller setting `__proto__.query`
  would otherwise supply a field they never set.

~800 hostile payloads (null, NaN, Infinity, 1e308, NUL bytes, 64 KB strings, SQL fragments, path
traversal, log4shell, prototype keys) are fed to every handler across varied field names. Three
properties are asserted: no runtime `TypeError`, no result that claims success, no store damage. The
seed is fixed so a failure is reproducible.

## Recovery

Use `db-check` to inspect an existing database read-only. From a known healthy snapshot, use
`db-restore` to create a new database and point the restarted service at the recovered file. Restore
always writes a **new** path and refuses to overwrite; a failed snapshot leaves no partial
destination. Keep the affected original available for diagnosis.

`inspectDatabase` reports distinct faults rather than a single "damaged" verdict — a missing
table, a memory with no full-text entry, an orphaned index row, a broken commit parent chain, an
inconsistent operation sequence, invalid JSON in the audit ledger, and a foreign-key failure. Each
corresponds to a way a restore can look successful and then fail on the first query.

## Data protection, retention and limits

- Opt-in field, history and vector-cache encryption uses AES-256-GCM. It does not by itself hide
  database metadata, and older plaintext copies or FTS entries may remain in a previously unencrypted
  database. Inspect the actual database's protection before relying on it.
- Whole-file encryption is independently available with the optional SQLite3 Multiple Ciphers
  addon and a configured 32-byte file key. Migration and whole-file key rotation produce new
  copies; operators must protect originals, keys and backups. Neither mode replaces OS access controls.
- Retention decisions, explicit archival, opt-in consolidation archival and local backup count/age
  retention are available. Consolidation never automatically erases data. Erasure does not reach
  into existing backups, exports, filesystem snapshots or other copies.
- These mechanisms do not establish forensic erasure, automatic external-key management, or
  a production security certification. See [local operations](docs/local-operations.md) for
  migration, key rotation, backup and recovery instructions, and
  [development status](DEVELOPMENT_STATUS.md) for current implementation limits.
