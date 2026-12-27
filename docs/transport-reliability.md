# Transport reliability

## Local browser isolation

The REST and MCP HTTP listeners validate Host and Origin before dispatching any
operation. A loopback listener accepts only local Host authorities (localhost,
IPv4 127/8 literals, IPv6 ::1), not arbitrary DNS names which could be rebound.
Browser requests with an Origin must match the requested authority. Native
CLI/SDK/Agent clients may omit Origin. This is defense against browser-driven
cross-origin requests to a local memory server, not authentication of a
process on the same machine. Network-facing deployments still require a
bearer token or scoped project credentials, with TLS configured separately.

## Bounded stateful MCP sessions

Legacy stateful MCP sessions default to a maximum of 256 concurrent sessions
(including pending initialization) and an idle interval of 30 minutes.
Override the limits via the positive integer environment variables
`CORTEXDB_HTTP_MAX_SESSIONS` and `CORTEXDB_HTTP_IDLE_SESSION_MS`. An idle
session is reaped on a subsequent legacy request; active requests and open
SSE streams do not count as idle. New initialization at capacity returns 503
with Retry-After. A request for an expired session returns 404, requiring the
client to explicitly close/reinitialize. No automatic mutation retry is
performed. These bounds apply to the legacy stateful transport, not the
modern stateless request path.

## Safe client lifecycle and receipts

- A TypeScript client's close drains calls already admitted before closing
  the MCP session. A call arriving during close negotiates a new session
  afterward. A failed initialization or acknowledgement releases any
  session the server supplied; an unrelated response cannot rotate that
  session ID.
- TypeScript HTTP and Python REST clients reject malformed endpoints, invalid
  timeouts, and non-finite JSON request numbers locally. Native MCP/REST
  response failures can still have an unknown write outcome; verify before
  retrying, and reuse a stable idempotency key only with the identical input.
- Replaying a persisted REST write receipt returns exactly the original
  response, including its original commit ID, even after a server restart.
  It creates no new commit and emits no second commit-created webhook.
  Webhook delivery remains bounded, best effort, and non-retrying; this
  change is not a promise of exactly-once delivery.

The regression tests exercise real loopback HTTP processes and SQLite
fixtures; they do not claim live third-party Agent platform compatibility
or internet deployment security certification.
