/**
 * Webhook event notification (module 16).
 *
 * The plan lists "Webhook 事件通知" as a module 16 task. Before this file there was no notification mechanism of any kind: a
 * caller had to poll `memory_manage op=log` to learn that anything had been written.
 *
 * THE DESIGN QUESTION IS WHAT A WEBHOOK MUST NOT DO, and these tests are organised around that rather than around the happy
 * path:
 *
 *   1. It must not make a write depend on another service's availability. A memory engine whose writes block on an HTTP POST
 *      is an engine that stops working when the receiver does, and this project's claim is that it runs offline.
 *   2. It must not become an unbounded queue. A receiver that stops reading would grow the engine until the process died,
 *      which is a worse failure than a missed notification -- so overflow is DROPPED and COUNTED.
 *   3. It must not upload memory content by default. The plan forbids uploading user data by default, and a webhook payload
 *      leaves the machine, so content is opt-in per subscription.
 *   4. It must not leak the signing secret. A listing that returns it turns any manage-capable caller into a credential read.
 *   5. It must not accept a `file:` or `data:` URL, which would make webhook registration a local file read.
 *
 * Each of those is a test below, and each was verified by breaking the implementation.
 */
import { listenHttp } from "../src/mcp/listen.js";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { createServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import {
  WebhookDispatcher,
  commitEvent,
  signPayload,
  type WebhookEvent,
} from "../src/mcp/webhooks.js";
import { startRestServer } from "../src/mcp/rest.js";
import { MemoryService } from "../src/storage/service.js";
import { DEFAULT_CONFIG } from "../src/engine/types.js";

const NOW = Date.parse("2026-12-01T00:00:00.000Z");

const AT = "2026-12-10T00:00:00.000Z";

function event(): WebhookEvent {
  return commitEvent(
    { id: 7, hash: "000007-abc12345", message: "wrote a fact", op_count: 2 },
    { at: AT, namespace: "default" },
  );
}

/** A fetch that records what it was sent and answers with the status given. */
function recorder(status = 200) {
  const calls: { url: string; init: { headers: Record<string, string>; body: string } }[] = [];
  const impl = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({
      url: String(url),
      init: { headers: (init?.headers ?? {}) as Record<string, string>, body: String(init?.body ?? "") },
    });
    return new Response(null, { status });
  }) as unknown as typeof fetch;
  return { calls, impl };
}

describe("webhook dispatch", () => {
  it("delivers an event to a registered subscription", async () => {
    const { calls, impl } = recorder();
    const dispatcher = new WebhookDispatcher({ fetchImpl: impl });
    dispatcher.subscribe({ id: "a", url: "https://example.test/hook" });

    dispatcher.emit(event());
    await dispatcher.idle();

    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.url, "https://example.test/hook");
    const body = JSON.parse(calls[0]!.init.body) as WebhookEvent;
    assert.equal(body.type, "commit.created");
    assert.equal(body.commit.id, 7);
    assert.equal(body.namespace, "default");
    assert.equal(dispatcher.stats().delivered, 1);
  });

  it("does not deliver fact content unless the subscription opts in", async () => {
    // THE PRIVACY DEFAULT. A payload leaves the machine; the plan forbids uploading user data by default.
    const { calls, impl } = recorder();
    const dispatcher = new WebhookDispatcher({ fetchImpl: impl });
    dispatcher.subscribe({ id: "plain", url: "https://example.test/a" });
    dispatcher.subscribe({ id: "opted", url: "https://example.test/b", includeContent: true });

    dispatcher.emit(event(), "the billing timeout is ninety seconds");
    await dispatcher.idle();

    const plain = JSON.parse(calls.find((call) => call.url.endsWith("/a"))!.init.body) as Record<string, unknown>;
    const opted = JSON.parse(calls.find((call) => call.url.endsWith("/b"))!.init.body) as Record<string, unknown>;

    assert.equal(plain.content, undefined, "content must not be sent to a subscription that did not opt in");
    assert.equal(opted.content, "the billing timeout is ninety seconds", "an opted-in subscription gets it");

    // And the metadata itself must never carry the text, or the opt-out would be cosmetic.
    assert.ok(!JSON.stringify(plain).includes("ninety seconds"), "the fact text leaked into the metadata payload");
  });

  it("signs the exact bytes it sends, so a receiver can verify", async () => {
    const { calls, impl } = recorder();
    const dispatcher = new WebhookDispatcher({ fetchImpl: impl });
    dispatcher.subscribe({ id: "signed", url: "https://example.test/hook", secret: "shhh" });

    dispatcher.emit(event());
    await dispatcher.idle();

    const sent = calls[0]!;
    const expected = `sha256=${createHmac("sha256", "shhh").update(sent.init.body, "utf8").digest("hex")}`;
    assert.equal(sent.init.headers["x-cortexdb-signature"], expected);
    // A signature over a re-serialised body would not verify, which is the bug this catches.
    assert.equal(signPayload("shhh", sent.init.body), expected);
  });

  it("counts a non-2xx as rejected and does not retry", async () => {
    const { calls, impl } = recorder(500);
    const dispatcher = new WebhookDispatcher({ fetchImpl: impl });
    dispatcher.subscribe({ id: "a", url: "https://example.test/hook" });

    dispatcher.emit(event());
    await dispatcher.idle();

    const stats = dispatcher.stats();
    assert.equal(stats.rejected, 1);
    assert.equal(stats.delivered, 0);
    assert.equal(calls.length, 1, "no retry: a retry queue is a second store with its own durability problem");
  });

  it("counts a connection failure as failed and never throws into the caller", async () => {
    // THIS IS RULE 1. A write must not fail because a receiver is down.
    const failing = (async () => {
      throw new Error("ECONNREFUSED");
    }) as unknown as typeof fetch;
    const dispatcher = new WebhookDispatcher({ fetchImpl: failing });
    dispatcher.subscribe({ id: "a", url: "https://example.test/hook" });

    assert.doesNotThrow(() => dispatcher.emit(event()));
    await dispatcher.idle();
    assert.equal(dispatcher.stats().failed, 1);
  });

  it("drops and counts events when the queue is full rather than growing without bound", async () => {
    // A receiver that stops reading must not be able to grow the engine until the process dies.
    //
    // MEASURED: my first version of this test hung for ten minutes. Its fake fetch returned a promise that never settled,
    // and the cleanup called `idle()`, which waits for the in-flight delivery -- so the test waited on itself. A test that
    // cannot finish is not a failing test, it is a stuck one, and a timeout would have been the only clue. The gate below is
    // releasable, and the assertion about the queue happens WHILE the first delivery is still blocked, which is exactly the
    // state that matters.
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const blocked = (async () => {
      await gate;
      return new Response(null, { status: 200 });
    }) as unknown as typeof fetch;

    const dispatcher = new WebhookDispatcher({ fetchImpl: blocked, queueLimit: 2 });
    dispatcher.subscribe({ id: "a", url: "https://example.test/hook" });

    // The first emit starts a delivery that blocks on the gate; the rest fill the queue and then overflow it.
    for (let i = 0; i < 6; i++) dispatcher.emit(event());
    // Let the drain loop reach the awaiting point before inspecting the counters.
    await Promise.resolve();
    await Promise.resolve();

    const stats = dispatcher.stats();
    assert.ok(stats.dropped > 0, `nothing was dropped (queued=${stats.queued} dropped=${stats.dropped})`);
    assert.ok(
      stats.queued <= 3,
      `the queue grew to ${stats.queued} with a limit of 2; a bounded queue is the point`,
    );

    release?.();
    await dispatcher.idle();
    assert.equal(dispatcher.stats().queued, 0, "everything resolves once the receiver accepts again");
  });

  it("filters by event type", async () => {
    const { calls, impl } = recorder();
    const dispatcher = new WebhookDispatcher({ fetchImpl: impl });
    dispatcher.subscribe({ id: "created-only", url: "https://example.test/hook", events: ["commit.created"] });

    dispatcher.emit(event());
    dispatcher.emit(
      commitEvent(
        { id: 8, hash: "000008-def", message: "rolled back", op_count: 1 },
        { at: AT, namespace: "default", type: "commit.rolled-back" },
      ),
    );
    await dispatcher.idle();

    assert.equal(calls.length, 1, "only the subscribed type is delivered");
    assert.equal(JSON.parse(calls[0]!.init.body).type, "commit.created");
  });

  it("refuses a non-http URL, because webhook registration must not become a local file read", async () => {
    const dispatcher = new WebhookDispatcher();
    assert.throws(() => dispatcher.subscribe({ id: "a", url: "file:///etc/passwd" }), /must use http or https/);
    assert.throws(() => dispatcher.subscribe({ id: "a", url: "data:text/plain,hello" }), /must use http or https/);
    assert.throws(() => dispatcher.subscribe({ id: "a", url: "not a url" }), /not a valid URL/);
  });

  it("does not return the signing secret from a listing", async () => {
    // A listing endpoint that echoes the secret turns any manage-capable caller into a credential read.
    const dispatcher = new WebhookDispatcher();
    dispatcher.subscribe({ id: "a", url: "https://example.test/hook", secret: "shhh" });
    const listed = dispatcher.list();
    assert.equal(listed.length, 1);
    assert.equal(listed[0]!.secret, "***");
    assert.ok(!JSON.stringify(listed).includes("shhh"));
  });

  it("replaces rather than duplicates on re-subscribe, so a config reload is idempotent", () => {
    const dispatcher = new WebhookDispatcher();
    dispatcher.subscribe({ id: "a", url: "https://example.test/one" });
    dispatcher.subscribe({ id: "a", url: "https://example.test/two" });
    assert.equal(dispatcher.stats().subscriptions, 1);
    assert.equal(dispatcher.list()[0]!.url, "https://example.test/two");
  });

  it("does nothing when no subscription exists", async () => {
    const { calls, impl } = recorder();
    const dispatcher = new WebhookDispatcher({ fetchImpl: impl });
    dispatcher.emit(event());
    await dispatcher.idle();
    assert.equal(calls.length, 0);
    assert.equal(dispatcher.stats().attempts, 0);
  });
});

describe("webhooks, wired into the REST server", () => {
  it("does not forward an opted-in body or signature to a redirected URL", async () => {
    const paths: string[] = [];
    const receiver = createServer((req, res) => {
      paths.push(req.url!);
      req.resume();
      if (req.url === "/hook") res.writeHead(307, { location: "/other" }).end();
      else res.writeHead(204).end();
    });
    await listenHttp(receiver, "127.0.0.1", 0);
    try {
      const port = (receiver.address() as { port: number }).port;
      const hooks = new WebhookDispatcher();
      hooks.subscribe({ id: "redirect", url: `http://127.0.0.1:${port}/hook`, includeContent: true, secret: "fixture" });
      hooks.emit(event(), "fixture content");
      await hooks.idle();
      assert.deepEqual(paths, ["/hook"]);
      assert.equal(hooks.stats().rejected, 1);
    } finally {
      receiver.close();
    }
  });

  it("notifies after a write, without content for a subscription that did not opt in", async () => {
    // The end-to-end property, which unit tests on the dispatcher cannot establish: that a real write through a real HTTP
    // route actually reaches a real receiver, and that the privacy default survives the wiring.
    const received: { headers: Record<string, string | string[] | undefined>; body: Record<string, unknown> }[] = [];
    const receiver = createServer((req, res) => {
      let body = "";
      req.on("data", (chunk) => (body += chunk));
      req.on("end", () => {
        received.push({ headers: req.headers, body: JSON.parse(body) as Record<string, unknown> });
        res.writeHead(204).end();
      });
    });
    const receiverPort = await listenHttp(receiver, "127.0.0.1", 0);

    const service = new MemoryService({ dbPath: ":memory:", config: { ...DEFAULT_CONFIG, now: NOW } });
    const failures: string[] = [];
    const webhooks = new WebhookDispatcher({
      fetchImpl: async (url, init) => {
        try {
          return await fetch(url, init);
        } catch (error) {
          failures.push(String(error instanceof Error ? error.cause ?? error.message : error));
          throw error;
        }
      },
    });
    webhooks.subscribe({ id: "plain", url: `http://127.0.0.1:${receiverPort}/plain` });
    webhooks.subscribe({
      id: "opted",
      url: `http://127.0.0.1:${receiverPort}/opted`,
      includeContent: true,
      secret: "s3cr3t",
    });

    const running = await startRestServer({
      host: "127.0.0.1",
      port: 0,
      context: { service, now: NOW } as never,
      webhooks,
    });

    try {
      const fixture = "sk-" + "ExampleFixtureA".repeat(2);
      const response = await fetch(`http://127.0.0.1:${running.port}/v1/write`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          id: "w1",
          content: `the ledger has 42 entries and a fixture token ${fixture}`,
          source: "USER_STATED",
          topic: "t",
        }),
      });
      assert.equal(response.status, 200, "the write must succeed regardless of delivery");
      const saved = (await response.json()).result as { content: string; commit: { id: number; hash: string } };

      await webhooks.idle();
      assert.equal(received.length, 2, "one delivery per subscription " +
        JSON.stringify({ receiverPort, stats: webhooks.stats(), failures }));

      const plain = received.find((entry) => String(entry.headers.host) !== undefined && entry.body.content === undefined);
      const opted = received.find((entry) => entry.body.content !== undefined);
      assert.ok(plain, "the non-opted subscription must receive a payload");
      assert.equal(plain.body.content, undefined, "content must not reach a subscription that did not opt in");
      assert.ok(opted, "the opted subscription must receive the content");
      assert.equal(opted.body.content, saved.content);
      assert.match(saved.content, /\[redacted:api-key\]/);
      assert.ok(!JSON.stringify(received).includes(fixture));
      assert.ok(opted.headers["x-cortexdb-signature"], "an opted subscription with a secret is signed");
      assert.equal(opted.body.type, "commit.created");
      assert.equal((opted.body.commit as { id: number }).id, saved.commit.id);

      const other = service.upsert({ content: "Another record exists after the target commit." });
      assert.notEqual(other.commit.id, saved.commit.id);
      const rollback = await fetch(`http://127.0.0.1:${running.port}/v1/manage`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ op: "rollback", commit_id: saved.commit.id }),
      });
      assert.equal(rollback.status, 200);
      await rollback.json();
      await webhooks.idle();
      const events = received.filter((entry) => entry.body.type === "commit.rolled-back");
      assert.equal(events.length, 2);
      for (const { body } of events) {
        assert.equal((body.commit as { id: number }).id, saved.commit.id);
        assert.equal(body.content, undefined);
      }
      assert.ok(events.every(({ headers }) => headers["x-cortexdb-delivery"] !== opted.headers["x-cortexdb-delivery"]));
    } finally {
      await running.close();
      receiver.close();
      service.close();
    }
  });

  it("does not notify for a read, so a webhook is not a request log", async () => {
    // The scope decision. Announcing every route would make this a request log, which is a far larger privacy surface than
    // "your memory changed" -- and the payload would then have to describe reads, which is worse.
    const received: unknown[] = [];
    const receiver = createServer((req, res) => {
      let body = "";
      req.on("data", (chunk) => (body += chunk));
      req.on("end", () => {
        received.push(JSON.parse(body));
        res.writeHead(204).end();
      });
    });
    const receiverPort = await listenHttp(receiver, "127.0.0.1", 0);

    const service = new MemoryService({ dbPath: ":memory:", config: { ...DEFAULT_CONFIG, now: NOW } });
    const webhooks = new WebhookDispatcher();
    webhooks.subscribe({ id: "all", url: `http://127.0.0.1:${receiverPort}/all` });
    const running = await startRestServer({
      host: "127.0.0.1",
      port: 0,
      context: { service, now: NOW } as never,
      webhooks,
    });

    try {
      await fetch(`http://127.0.0.1:${running.port}/v1/search`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ query: "anything" }),
      });
      await webhooks.idle();
      assert.deepEqual(received, [], "a search must not emit a commit event");
    } finally {
      await running.close();
      receiver.close();
      service.close();
    }
  });
});

it("does not emit a second commit event when replaying an idempotent receipt after restart", async () => {
  const directory = mkdtempSync(join(tmpdir(),"cortex-webhook-replay-"));
  const database = join(directory,"memory.db");
  let service = new MemoryService({dbPath:database});
  // A receiver is deliberately added only after the initial write; replays must
  // not send this older content to a subscription that never saw the commit.
  const deliveries: unknown[] = [];
  const dispatcher = new WebhookDispatcher({
    fetchImpl: async (_url, options) => {
      deliveries.push(JSON.parse(String(options?.body)));
      return new Response(null,{status:204});
    },
  });
  let server = await startRestServer({port:0,context:{service,now:NOW},webhooks:dispatcher});
  const payload = {content:"synthetic test for durable replay",request_id:"test-webhook-replay"};
  async function write(body: object) {
    const response=await fetch(`http://127.0.0.1:${server.port}/v1/write`,{
      method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify(body),
    });
    assert.equal(response.status,200);
    return response.json();
  }
  try {
    const first=await write(payload);
    await server.close();
    service.close();
    service = new MemoryService({dbPath:database});
    dispatcher.subscribe({id:"new-subscriber",url:"http://127.0.0.1:1234/fixture",includeContent:true});
    server=await startRestServer({port:0,context:{service,now:NOW},webhooks:dispatcher});
    assert.deepEqual(await write(payload),first);
    await dispatcher.idle();
    assert.equal(deliveries.length,0);
    assert.equal(service.stats().commits,1);
    await write({content:"synthetic subsequent write",request_id:"new-key"});
    await dispatcher.idle();
    assert.equal(deliveries.length,1);
    assert.equal(service.stats().commits,2);
  } finally {
    await server.close();
    service.close();
    rmSync(directory,{recursive:true,force:true});
  }
});

it("a corrupted live row cannot resurrect a privacy-erased durable receipt", async () => {
  const service = new MemoryService({dbPath:":memory:"});
  try {
    const input={id:"erased-fixture",content:"synthetic private text",request_id:"erase-replay-once"};
    const receipt=service.upsert(input);
    const previous=service.store.getNode(input.id)!;
    const {eraseFacts}=await import("../src/storage/erase.js");
    eraseFacts(service.store.db,[{id:input.id}],{now:Date.now()});
    // Deliberately bypass the service's allocated-ID guard to exercise the
    // replay path's defense in depth against a physically corrupted store.
    service.store.upsertNode({...previous,created_commit:receipt.commit.id});
    assert.throws(()=>service.upsert(input),/privacy-erased write cannot be replayed/);
  } finally { service.close(); }
});
