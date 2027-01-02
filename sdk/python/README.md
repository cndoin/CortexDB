# CortexDB Python client

A dependency-free client for the CortexDB REST API. One file, standard library only.

Use a new disposable database for these examples, not your normal memory store.
From a repository checkout with Node dependencies installed:

```bash
npm run build:cli
node dist/cli.js serve --host 127.0.0.1 --port 7399 --db ./sdk-example.db
```

In another terminal, run the Python snippet from `sdk/python` (or put that
directory on your Python import path). The example assumes a loopback server without
authentication; for a protected server supply its bearer token to `Client(token=...)`.

```python
from cortexdb import Client

with Client("http://127.0.0.1:7399") as memory:
    memory.write("the deploy pipeline requires a manual approval", topic="deploy")

    found = memory.search("deploy pipeline approval", top_k=5)
    for entry in found["ranked"]:
        print(entry["score"], entry["content"])

    # Read the verdict, not a boolean.
    verdict = memory.verify("git push --force origin main")
    print(verdict["verdict"], verdict["summary"])
    # A fresh store's built-in force-push rule returns DENY.
    # Never treat anything other than ALLOW as an unconditional approval.
```

Remote writes are recorded as `AI_INFERRED`; a client-supplied `source` cannot assign itself `USER_STATED` trust.

## Why no `requests`

The point of a Python SDK is to let a Python agent use the engine. Requiring `requests` or `httpx` for that adds an
install step and a version conflict for something the standard library already does. `urllib.request` is not elegant,
but it is always present — and a client that installs with nothing else is a client that gets used.

## What it does not do

**It does not re-implement the engine.** Every method maps to one route; the server does the work and the client
returns the server's own JSON. A client that reshaped responses would become a second place where the semantics
live, and the two would eventually disagree. This project has already been bitten twice by describing an API from
memory — a README documenting a field that never existed, and an SDK assuming `node` nesting that the projection
does not use — so the shapes here are asserted by tests that run against a real server.

## The four things worth reading before you trust a result

**`verdict` is not a boolean.** `memory.verify()` returns one of `ALLOW`, `WARN`, `DENY`, `REQUIRE_CONFIRMATION` or
`UNDECIDED`. `UNDECIDED` means a rule *could have prevented* this action but could not be evaluated mechanically —
a prose rule with no pattern. It is **not** approval, and `interpretation` says so in words for a caller that only
pattern-matches on the verdict.

**`answerability` distinguishes two kinds of empty result.** `memory.search()` returning nothing could mean "the
store has no such fact" or "the question was not answerable from this store". Those lead to different next steps, so
the trace carries `answerability.verdict` and `missing_terms`.

**A negative feedback never invalidates.** `memory.feedback(id, helpful=False)` lowers the fact's activity weight.
A fact that did not help once may be exactly right next time; retiring it on a single thumbs-down would make the
store fragile.

**Erasure is not invalidation.** `memory.erase([...])` destroys facts including their history. An invalidated fact
keeps its history on purpose — that is what makes "what did we believe last week" answerable. A user who asked for
deletion did not ask for a version trail, so erasure is separate and irreversible within this database.
It does not erase external backups, exports or other copies; inspect the returned `outside_database` list.

## Reproduce a durable temporal correction

From the repository root, after installing the Node dependencies, run the isolated
real-server acceptance test (no model or external data required):

```bash
cd sdk/python
python -B -m unittest -v test_client.TestWriteRetryPersistence.test_correction_lost_ack_preserves_current_and_historical_views_after_restart
```

The test creates an old synthetic fact in temporary SQLite storage, then replaces it
using `memory.write(new_text, replaces=[old_id], request_id=key)`. A loopback-only
proxy forwards the correction and discards the successful acknowledgement. After
restarting the server on the same database, retrying the exact request returns the
original receipt without creating another commit. The test checks exact returned IDs:
now and the correction's `valid_from` instant return only the new fact;
`search(query, as_of=...)` one millisecond before that instant and at the old fact's
start returns only the old fact. It uses timestamps from the server receipts rather
than guessing when the correction took effect.

This checks one supersession, one lost response and one process restart. It is not a
test of machine power loss or concurrent writers.

## A 429 is a wait, not a failure

The server rate-limits. A client that treats that as an error is worse than no client: an agent that gives up on the
first refusal disables the protection it was given, and an agent that retries immediately turns one refusal into a
flood.

Set `CORTEXDB_REQUEST_ID` to a unique key that you have saved before the first
submission; use the same key and input for the same logical write. If your server
has a bearer token, set `CORTEXDB_TOKEN` to that token on the client. The example
assumes the 429 comes from CortexDB's own limiter, not an arbitrary proxy.

```python
import os
import time
from cortexdb import Client, RateLimited

key = os.environ["CORTEXDB_REQUEST_ID"]
with Client(os.environ.get("CORTEXDB_URL", "http://127.0.0.1:7399"),
            token=os.environ.get("CORTEXDB_TOKEN")) as memory:
    for attempt in range(5):
        try:
            receipt = memory.write("the staging database is on db-3", topic="ops",
                                   request_id=key)
            print(receipt["id"])
            break
        except RateLimited as limited:
            # For a trusted CortexDB limiter only: no write was executed.
            # Do not retry indefinitely or sleep for an unchecked interval.
            if attempt == 4 or not 0 < limited.retry_after_ms <= 60_000:
                raise
            time.sleep(limited.retry_after_ms / 1000)
```

**`RateLimited` is a subclass of `CortexDBError`**, so an existing `except CortexDBError` keeps working. It is a
distinct type so the caller can apply bounded backoff to a known limiter refusal.
Other errors require different handling: for example, a 400 requires correcting input,
and status 0 or a 503 can leave a write outcome uncertain. Do not retry every failure.

A positive integral JSON `retry_after_ms` takes precedence; otherwise the SDK uses whole seconds from
`Retry-After`. The `limit` field uses the same positive-integer validation and falls back to
`X-RateLimit-Limit` independently. Booleans, non-finite, fractional, negative and out-of-range values are
ignored. Numbers must be within JavaScript's safe-integer range (milliseconds for the retry interval).
Zero means no positive usable value is available: use a bounded caller policy or stop, not an immediate retry.
The SDK does not automatically retry. HTTP-date is also legal under [RFC 9110 §10.2.3](https://www.rfc-editor.org/rfc/rfc9110.html#section-10.2.3),
but CortexDB sends delay-seconds and this SDK does not parse HTTP-date.

CortexDB's own limiter runs before dispatch, so a refusal from that limiter has not been executed. A 429
from an intermediary is not sufficient evidence that a write never ran; verify an ambiguous write before retrying.

**This gap was found by testing, not by review.** The rate limiter shipped a round before the SDK learned about it, and
the SDK tests only exercised a server with no limit configured, so nothing caught it. `test_rate_limit.py` now starts a
real `cortexdb serve` with `CORTEXDB_HTTP_RATE_LIMIT=2` and asserts the client sees the refusal with a usable interval.
## Errors

`CortexDBError` carries `status` and `message`, plus optional recognized V1 `code` / `error_info` and conservative `outcome` / `recovery`:

| `status` | Meaning | What to do |
|---:|---|---|
| 400 | The request was wrong; the message names the field | Fix the call |
| 401 | A token is required and was missing or wrong | Set `token=` |
| 403 | Project scope or role denied the request | Check the credential and expected tenant/project/role |
| 404 / 405 | No such route / wrong method for an existing route | Fix the path |
| 413 | Body over the 1 MB ceiling | Send less |
| 409 | Strict replacement or candidate decision state conflict | Refresh state; never automatically retry a stale correction |
| 429 | Over the server's request allowance | Catch `RateLimited`; use a bounded backoff policy and verify ambiguous writes |
| 503 | Queue refusal or server deadline | Retry reads if appropriate; for writes check the outcome or replay the exact saved key. Increasing the client timeout does not change a server deadline |
| 0 | Transport or response-integrity error (e.g. unreachable server, timeout while reading, empty or malformed response) | Check the connection and verify any attempted write before retrying |

The recognized codes and their recovery advice are:
`strict_replacement_conflict` and `candidate_decision_conflict` → `refresh_state`,
`write_request_key_conflict` → `inspect_request_key`, `invalid_write_request_id` →
`correct_input`, and `request_queue_full` / `database_busy` (mutations only) / `rate_limited` → `bounded_backoff`.
A known response has `outcome == "rejected"` for this attempted operation only;
an earlier operation with the same idempotency key may already have committed.
Without a recognized V1 envelope matching the HTTP status and requested operation,
the SDK reports `code is None`, `outcome == "unknown"`, `recovery == "verify_outcome"`.
Do not infer a rejection from the HTTP status or error prose alone. No automatic
retry is performed. The machine envelope is documented in the repository's
local operations guide.

A status 0 does not prove the request was never executed: a write may already
have landed when its response is lost. The SDK does not retry automatically.
Retry reads when appropriate; check the server state or use an explicitly
idempotent operation before resending a mutation. For writes, generate and persist a unique
`request_id` before submitting `memory.write(..., request_id=key)`. Reuse that
key only for the exact same write to the same database or project. The server
can replay its original receipt instead of creating a second write; an ambiguous
request without a pre-existing key should not be blindly resent. A different write
using that key is rejected rather than silently reusing its receipt. A keyed write
with an incomplete or malformed receipt raises status 0 (unknown outcome), not a
definite refusal or success. The unkeyed API retains its legacy wrapped/unwrapped
JSON behavior. Malformed JSON, numbers that decode to non-finite floats
(including overflowing exponents), and responses
that exceed the JSON parser's nesting limit are also unusable. A known HTTP
error status is retained even if the error response cannot be parsed.

## Tests

From the repository root, the real-service tests start `cortexdb serve` on
temporary SQLite databases; the transport tests use a loopback fault-injection
fixture for malformed or missing acknowledgements:

```bash
npm run test:python       # real service, rate limiting and response-integrity tests
python sdk/python/test_transport.py  # stdlib-only loopback fault injection
```

The response-integrity suite uses a small local HTTP fixture to deliberately
drop, truncate or corrupt acknowledgements, and checks that the SDK reports an
unknown outcome without resending the write. It does not replace the real
CortexDB service tests.

22 real-service client tests, covering the round trip, keyed replay, concurrent competing REST processes, and a lost acknowledgement across process restart, the flat `ranked` shape, supersession, policy-verdict handling, the error statuses, the
unreachable-server case, and the auth asymmetry: an unauthenticated `/health` answers `{ok: true}` and nothing else,
so a container probe works without a secret while an anonymous caller learns nothing about the surface.

## Optional LangChain and LangGraph integration

Keep both Python modules on your import path. The basic REST client remains dependency-free. Install the framework dependencies in a separate virtual environment.

```sh
python -m pip install -r sdk/python/requirements-langchain.txt
```

The following example assumes a running CortexDB REST server and a working directory of `sdk/python`.
Documents may be empty on a fresh store; the graph's per-thread retrieval only sees facts in the
specified topic and session.

```python
from typing import TypedDict
from langchain_core.documents import Document
from langgraph.graph import StateGraph, START, END
from cortexdb import Client
from cortexdb_langchain import CortexRetriever, retrieval_node

class State(TypedDict, total=False):
    query: str
    documents: list[Document]
    answerability: dict

client = Client("http://127.0.0.1:7399")
retriever = CortexRetriever(client=client, topic="release", top_k=5)
documents = retriever.invoke("Which releases need approval?")

builder = StateGraph(State)
builder.add_node("recall", retrieval_node(retriever))
builder.add_edge(START, "recall")
builder.add_edge("recall", END)
graph = builder.compile()
result = graph.invoke(
    {"query": "Which releases need approval?"},
    {"configurable": {"thread_id": "release-session"}},
)
print(result["answerability"], result["documents"])
```

Use `await retriever.ainvoke(query)` for asynchronous retrieval. Each document carries the original ID, score, path, validity start, memory type, query time and answerability verdict. An INSUFFICIENT verdict suppresses hits unless you set `include_insufficient=True`. The graph node uses the thread ID as the CortexDB session ID. Set `scope="fixed"` on `retrieval_node` to use only the retriever's configured filters. Session filtering does not replace project credentials.

For reviewed submissions add a node from `review_node(client, topic="release")` and declare `candidate: dict` and `review: dict` in the graph state. Generate a UUID once before submission and persist it in `candidate["request_id"]` alongside `candidate["content"]`. Retries with the same UUID and content reuse the receipt. The node queues a proposal for review. It never approves it. Optional fields include `task_id`, `task_stage`, `runtime` and `evidence`. Checkpoints can contain the original documents and candidate text, so configure their storage accordingly.

From the repository root, run `npm run build:cli` and `python -B sdk/python/check_langchain.py` to exercise REST and the generated stdio MCP configuration against temporary databases.

## Pin a project

Use a project token and supply both IDs to guard against selecting the wrong token.

```python
import os
from cortexdb import Client

with Client(os.environ["CORTEXDB_URL"], token=os.environ["PROJECT_TOKEN"],
            tenant="north", project="search") as client:
    print(client.search("billing timeout")["ranked"])
```

Set `CORTEXDB_URL` to the final REST base URL (no `/mcp` suffix) and
`PROJECT_TOKEN` to the intended project credential.

The TypeScript MCP equivalent is `new CortexClient({ url, token, scope: { tenant: "north", project: "search" } })`.
The token determines access. The IDs only assert which grant you expect.
Upgrade the server first. Older single-store servers may ignore the scope headers.
Current servers reject pinned data requests in single-store mode and reject mismatches with HTTP 403.
Use the final endpoint directly as both SDKs disable redirects.

## OpenAI Agents SDK (optional)

Use the SDK's native MCP transports instead of translating CortexDB's responses
into custom Python tools. Install the tested optional dependency in an isolated
virtual environment:

```sh
python -m pip install -r sdk/python/requirements-openai-agents.txt
npm run build:cli
python -B sdk/python/check_openai_agents.py
```

The test creates temporary synthetic stores, verifies native Agent tool
discovery and directly calls tools through the actual SDK, without a model or API
key. Use the following in your Python app (with `sdk/python` on the import path):

```python
from pathlib import Path
from agents import Agent
from cortexdb_agents import stdio_memory

async def setup_example():
    async with stdio_memory(Path("dist/cli.js"), Path("demo.db"),
                            read_only=False) as server:
        agent = Agent(name="Local memory assistant", mcp_servers=[server])
        # Run your agent here. This example intentionally does not invoke a model.
```

The default local connection is read-only and requires an existing file; writes
must be explicitly enabled. The helper uses absolute launch and database paths,
the core tool profile, no neural model, no tool-list caching, and zero automatic
retry attempts. Advanced encryption or custom environment configurations require
direct SDK configuration and separate verification.

For a shared server use its actual MCP endpoint (`/mcp` by default), not the REST
API. Supply a least-privilege project bearer credential, from a secret source at
runtime rather than in a URL, config committed to Git, or an agent prompt.

```python
from cortexdb_agents import http_memory

async def shared_example(token):
    async with http_memory("https://memory.example.org/mcp", token=token) as server:
        agent = Agent(name="Project memory assistant", mcp_servers=[server])
        # Run the agent inside this context so the MCP connection stays open.
```

The project grant and review policy are enforced by CortexDB, not the Python
wrapper. Configure approvals before enabling model-driven mutation and verify
unknown operation outcomes rather than automatically replaying a write. Transport
connections must remain open throughout the Agent run. Use TLS for non-loopback
connections and do not share the token across unrelated projects.

Reference: [OpenAI Agents SDK MCP documentation](https://openai.github.io/openai-agents-python/mcp/).

Verified 2026-12-28: Linux x86-64, Python 3.12, OpenAI Agents SDK 0.30.0
and MCP Python 2.4.1. The compiled CLI passed actual stdio Agent discovery,
write, idempotent replay after reconnect, read-only tool filtering and denial,
plus project-authenticated HTTP discovery, write/replay, same-project reader
retrieval, distinct-project isolation, denied reader mutation and invalid-token
rejection. No model or external API was called. Windows/macOS runtime,
interactive approval behavior, TLS reverse-proxy behavior and a model-driven
Agent run were not tested by this fixture.
