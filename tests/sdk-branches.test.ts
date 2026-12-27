/**
 * SDK client branches that had no test: the injected transport, `feedback`'s optional arguments, and the plain-text fallback.
 *
 * THIS FILE WAS REWRITTEN AFTER ITS FIRST VERSION FAILED TO COMPILE, and the corrections are the interesting part:
 *
 *   - I invented a `Transport` with `initialize`/`listTools`/`callTool`. The real interface is `request`/`notify`/`close`, because
 *     the SDK speaks JSON-RPC: a notification must NOT wait for a reply, and the header comment records that the first version
 *     sent `initialize` through `request` and every call hung for its full timeout. A stub built on my imagined interface would
 *     have tested a client that does not exist.
 *   - I called `client.call(...)`, which is private. The tool-specific methods are the public surface, so the plain-text
 *     fallback has to be reached through one of those. Reaching a private method would have tested something a caller cannot do.
 *
 * WHAT EACH BRANCH IS WORTH:
 *
 *   1. THE INJECTED TRANSPORT (constructor line 347). Every existing test passed a `url`, so this path was never run. It is how
 *      an embedder or CLI drives the tools with no HTTP at all.
 *   2. `feedback`'s OPTIONAL ARGUMENTS. `outcome` has a server-side default, so the payload must OMIT the key rather than send
 *      `undefined`. The two look identical in JavaScript and differ on the wire.
 *   3. THE PLAIN-TEXT FALLBACK. A tool may return prose; throwing on it would turn a valid response into a protocol error.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { CortexClient, type Transport } from "../src/sdk/client.js";

interface Sent {
  method: string;
  params: unknown;
  isNotification: boolean;
}

/** A JSON-RPC transport that answers from a table, so the client's own logic is what is under test. */
function stubTransport(
  answers: Record<string, unknown>,
  sent: Sent[] = [],
): Transport {
  return {
    async request(method: string, params: unknown) {
      sent.push({ method, params, isNotification: false });
      if (method === "initialize") return { protocolVersion: "2025-06-18", serverInfo: { name: "stub", version: "0.0.0" } };
      const answer = answers[method];
      if (answer === undefined) throw new Error(`no stub answer for ${method}`);
      return answer;
    },
    async notify(method: string, params: unknown) {
      sent.push({ method, params, isNotification: true });
    },
    async close() {
      /* nothing to release */
    },
  } as Transport;
}

/** The shape the client reads from a tool result. */
function toolResult(payload: unknown) {
  return { content: [{ type: "text", text: typeof payload === "string" ? payload : JSON.stringify(payload) }] };
}

describe("an injected transport", () => {
  it("shares one handshake across simultaneous calls and renegotiates after close", async () => {
    const sent: Sent[] = [];
    const client = new CortexClient({ transport: stubTransport({}, sent) });
    await Promise.all(Array.from({ length: 12 }, () => client.initialize()));
    assert.deepEqual(sent.map(entry => entry.method), ["initialize", "notifications/initialized"]);
    await client.close();
    assert.equal(client.info, null);
    await client.initialize();
    assert.equal(sent.length, 4);
  });

  it("is used without a url, so the client works with no HTTP at all", async () => {
    // The reason the option exists: an embedder, a CLI, or a test drives the tools directly.
    const sent: Sent[] = [];
    const client = new CortexClient({
      transport: stubTransport({ "tools/call": toolResult({ results: [], seeds: [] }) }, sent),
    });

    await client.search("anything");
    assert.ok(
      sent.some((entry) => entry.method === "tools/call"),
      `the transport was never asked to call a tool: ${JSON.stringify(sent.map((entry) => entry.method))}`,
    );
  });

  it("prefers the injected transport over a url when both are given", async () => {
    // A wrapper that stubs the transport while a config still supplies a url. If the url won, the call would hit a live server
    // and the test would pass on someone else's data.
    const sent: Sent[] = [];
    const client = new CortexClient({
      url: "http://127.0.0.1:1/never-reached",
      transport: stubTransport({ "tools/call": toolResult({ results: [], seeds: [] }) }, sent),
    });

    await client.search("anything");
    assert.ok(sent.length > 0, "the stub must have been used; the url would have refused the connection");
  });

  it("refuses construction with neither, and says what to do", () => {
    assert.throws(() => new CortexClient({}), /transport or a url is required/i);
    assert.throws(() => new CortexClient({}), /CORTEXDB_HTTP_PORT/);
  });

  it("sends initialize as a REQUEST and any follow-up notification separately", async () => {
    // The recorded defect: sending `initialize` as a notification, or sending `notifications/initialized` as a request, produces
    // a stall or a hang. The distinction is asserted because it is the one the SDK's own header comment calls out.
    const sent: Sent[] = [];
    const client = new CortexClient({
      transport: stubTransport({ "tools/call": toolResult({ results: [], seeds: [] }) }, sent),
    });

    await client.search("anything");
    const methods = sent.map((entry) => `${entry.method}${entry.isNotification ? " (notify)" : ""}`);
    assert.ok(methods.includes("initialize"), `initialize must be sent: ${methods.join(", ")}`);
  });
});

describe("feedback argument shaping", () => {
  it("omits outcome and note when they are not given, rather than sending undefined", async () => {
    // `outcome` has a server-side default. Sending the key at all must be the caller's choice, and JSON.stringify drops
    // `undefined` -- so a payload built with the key present behaves the same on the wire but differs in what a reader of the
    // code believes was sent.
    const sent: Sent[] = [];
    const client = new CortexClient({
      transport: stubTransport({ "tools/call": toolResult({ reinforced: ["a"], outcome: "success" }) }, sent),
    });

    await client.feedback(["a"]);
    const call = sent.find((entry) => entry.method === "tools/call");
    const args = (call?.params as { arguments?: Record<string, unknown> } | undefined)?.arguments ?? {};
    assert.deepEqual(Object.keys(args).sort(), ["node_ids"], `the payload was ${JSON.stringify(args)}`);
  });

  it("forwards an explicit failure outcome, because a failure is a real signal", async () => {
    const sent: Sent[] = [];
    const client = new CortexClient({
      transport: stubTransport({ "tools/call": toolResult({ reinforced: ["a"], outcome: "failure" }) }, sent),
    });

    await client.feedback(["a"], { outcome: "failure" });
    const call = sent.find((entry) => entry.method === "tools/call");
    const args = (call?.params as { arguments?: Record<string, unknown> } | undefined)?.arguments ?? {};
    assert.equal(args.outcome, "failure");
  });

  it("forwards a note when given, and returns what the server said", async () => {
    const sent: Sent[] = [];
    const client = new CortexClient({
      transport: stubTransport({ "tools/call": toolResult({ reinforced: ["a", "b"], outcome: "success" }) }, sent),
    });

    const result = await client.feedback(["a", "b"], { outcome: "success", note: "tests passed" });
    const call = sent.find((entry) => entry.method === "tools/call");
    const args = (call?.params as { arguments?: Record<string, unknown> } | undefined)?.arguments ?? {};
    assert.equal(args.note, "tests passed");
    assert.deepEqual(result.reinforced, ["a", "b"]);
    assert.equal(result.outcome, "success");
  });
});

it("forwards retrieval routing and the scope of a policy check", async () => {
  const sent: Sent[] = [];
  const client = new CortexClient({ transport: stubTransport({ "tools/call": toolResult({
    id: "fixture", content: "Backups need review.", valid_from: "2026-06-01T00:00:00Z",
    memory_type: "SEMANTIC", superseded: [], source: "USER_STATED", commit: { id: 1, hash: "fixture" },
  }) }, sent) });
  const at = "2026-06-01T00:00:00Z";
  await client.search("backup schedule", {
    mode: "routed", topK: 5, topic: "infra", sessionId: "backup", at, vectorIndex: "ivf-pq", useFeedback: false,
  });
  await client.verify("review backup", { project: "publishing", principal: "reviewer", environment: "staging" });
  await client.write({ content: "Backups need review.", guardrail: true });
  assert.deepEqual(sent.filter(({ method }) => method === "tools/call").map(({ params }) => params), [
    { name: "memory_search", arguments: {
      query: "backup schedule", mode: "routed", top_k: 5, topic: "infra", session_id: "backup", as_of: at,
      vector_index: "ivf-pq", use_feedback: false,
    } },
    { name: "memory_verify", arguments: {
      action: "review backup", project: "publishing", principal: "reviewer", environment: "staging",
    } },
    { name: "memory_write", arguments: { content: "Backups need review.", is_guardrail: true } },
  ]);
});

describe("the plain-text fallback", () => {
  it("returns a non-JSON tool result as a string instead of throwing", async () => {
    // A tool that returns prose is valid. Reached through the PUBLIC surface: `verify` is what a caller uses.
    const client = new CortexClient({
      transport: stubTransport({ "tools/call": toolResult("not json at all") }),
    });

    const result = await client.verify("deploy");
    assert.equal(result, "not json at all", "prose must come back as prose, not as a thrown parse error");
  });

  it("still parses a JSON tool result", async () => {
    // The control: a `safeParse` that always returned the raw string would pass the test above and break every real call.
    const client = new CortexClient({
      transport: stubTransport({ "tools/call": toolResult({ verdict: "ALLOW", enforced: false }) }),
    });

    const result = (await client.verify("deploy")) as unknown as { verdict: string };
    assert.equal(result.verdict, "ALLOW");
  });
});

it("close drains admitted writes and later calls use a new handshake", async () => {
  const events: string[] = [];
  let entered!: () => void;
  let finish!: () => void;
  const started = new Promise<void>(resolve => entered = resolve);
  const gate = new Promise<void>(resolve => finish = resolve);
  let calls = 0;
  const client = new CortexClient({transport: {
    async request(method) {
      events.push(method);
      if (method === "initialize") return {serverInfo:{name:"fixture",version:"1"}};
      if (++calls === 1) { entered(); await gate; }
      return {structuredContent:{
        id:"synthetic",content:"fact",valid_from:"2026-01-01T00:00:00Z",memory_type:"SEMANTIC",superseded:[],
        source:"AI_INFERRED",commit:{id:calls,hash:"fixture"},
      }};
    },
    async notify() { events.push("initialized"); },
    async close() { events.push("close"); },
  }});
  const writing = client.write({content:"fact"});
  await started;
  const closing = client.close();
  const later = client.write({content:"fact"});
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(events,["initialize","initialized","tools/call"]);
  finish();
  await Promise.all([writing,closing,later]);
  assert.deepEqual(events,["initialize","initialized","tools/call","close","initialize","initialized","tools/call"]);
  await client.close();
});
