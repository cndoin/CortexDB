import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "node:test";
import { CortexClient, CortexError, ProtocolError, type Transport } from "../src/sdk/client.js";
import { rejectionInfo } from "../src/mcp/error-contract.js";
import { listenHttp } from "../src/mcp/listen.js";
import { parseUniqueJson } from "../src/sdk/unique-json.js";

const request = { content: "synthetic correction", strict_replaces: true, replaces: ["old"] };
const metadata = rejectionInfo("strict_replacement_conflict");
const body = { error: "synthetic refusal", error_info: metadata };
const json = JSON.stringify(body);
const duplicateOutcome = json.replace('"outcome":"rejected"', '"outcome":"unknown","outcome":"rejected"');
const escapedDuplicate = json.replace('"outcome":"rejected"', String.raw`"\u006futcome":"unknown","outcome":"rejected"`);
const nestedDuplicate = json.slice(0, -1) + ',"extra":[{"mode":"unknown","mode":"rejected"}]}';

test("unique JSON detects decoded duplicates within each object, not text or names in distinct objects", () => {
  for (const ambiguous of [duplicateOutcome, escapedDuplicate, nestedDuplicate,
    '{"error_info":{},"error_info":{}}', '{"__proto__":1,"__proto__":2}',
    String.raw`{"a\\b":1,"a\u005cb":2}`, '{"n":1e400}', "[".repeat(600) + "0" + "]".repeat(600)]) {
    assert.throws(() => parseUniqueJson(ambiguous), SyntaxError, ambiguous.slice(0,80));
  }
  const good = { ...body, details: [{ key: 'quoted field: "outcome":"rejected"' }, { key: "different object" }],
    ["__proto__"]: "own unique key", nested: { "a\u005cb": true } };
  assert.deepEqual(parseUniqueJson(JSON.stringify(good)), good);
  assert.deepEqual(parseUniqueJson(String.raw`{"\u006b":1,"nested":{"k":2},"quoted":"{\"k\":1,\"k\":2}"}`),
    { k: 1, nested: { k: 2 }, quoted: '{"k":1,"k":2}' });
});

function clientFor(wire: unknown, seen: unknown[]) {
  const transport: Transport = {
    async request(method, params) {
      if (method === "initialize") return { serverInfo: { name: "fixture", version: "1" } };
      seen.push(params);
      return wire;
    }, async notify() {}, async close() {},
  };
  return new CortexClient({ transport });
}
function rejectExpected(expected: "rejected" | "unknown") {
  return (error: unknown) => {
    assert.ok(error instanceof CortexError);
    assert.equal(error.outcome, expected);
    assert.equal(error.code, expected === "rejected" ? metadata.code : undefined);
    assert.equal(error.recovery, expected === "rejected" ? metadata.recovery : "verify_outcome");
    return true;
  };
}
for (const [label, raw, structured, outcome] of [
  ["valid text-only", json, undefined, "rejected"],
  ["valid mirrored structured/text", json, body, "rejected"],
  ["duplicate outcome text-only", duplicateOutcome, undefined, "unknown"],
  ["escaped duplicate text-only", escapedDuplicate, undefined, "unknown"],
  ["nested duplicate text-only", nestedDuplicate, undefined, "unknown"],
  ["duplicate text alongside otherwise valid structured receipt", duplicateOutcome, body, "unknown"],
] as const) {
  test("TS SDK duplicate-key proof: " + label, async () => {
    const seen: unknown[] = [];
    const client = clientFor({ isError: true, content: [{ type: "text", text: raw }],
      ...(structured === undefined ? {} : { structuredContent: structured }) }, seen);
    try {
      await assert.rejects(client.write(request), rejectExpected(outcome));
      assert.equal(seen.length, 1);
    } finally { await client.close(); }
  });
}

test("HTTP raw JSON-RPC rejects duplicate id, isError, nested metadata and escaped keys before accepting a refusal", async () => {
  // Test through the real fetch HTTP transport, which previously used response.json().
  const cases: [string, (id: number) => string, "rejected" | "unknown"][] = [
    ["valid structured only", id => JSON.stringify({ jsonrpc:"2.0",id,result:{isError:true,structuredContent:body} }), "rejected"],
    ["duplicate response id", id => `{"jsonrpc":"2.0","id":${id+1},"id":${id},"result":{"isError":true,"structuredContent":${json}}}`, "unknown"],
    ["duplicate isError", id => `{"jsonrpc":"2.0","id":${id},"result":{"isError":false,"isError":true,"structuredContent":${json}}}`, "unknown"],
    ["duplicate metadata", id => `{"jsonrpc":"2.0","id":${id},"result":{"isError":true,"structuredContent":${duplicateOutcome}}}`, "unknown"],
    ["escaped duplicate metadata", id => `{"jsonrpc":"2.0","id":${id},"result":{"isError":true,"structuredContent":${escapedDuplicate}}}`, "unknown"],
  ];
  for (const [label, response, outcome] of cases) {
    let writes = 0;
    const server = createServer(async (req, res) => {
      if (req.method === "DELETE") { res.writeHead(200); res.end(); return; }
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const packet = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      if (packet.method === "notifications/initialized") { res.writeHead(202); res.end(); return; }
      res.setHeader("content-type", "application/json");
      if (packet.method === "initialize") {
        res.end(JSON.stringify({ jsonrpc: "2.0", id: packet.id, result: { serverInfo: { name:"fixture", version:"1" } } }));
      } else { writes++; res.end(response(packet.id)); }
    });
    await listenHttp(server, "127.0.0.1", 0);
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const client = new CortexClient({ url: `http://127.0.0.1:${address.port}/mcp` });
    try {
      await assert.rejects(client.write(request), error => {
        assert.ok(error instanceof CortexError, label);
        if (outcome === "unknown") assert.ok(error instanceof ProtocolError, label);
        return rejectExpected(outcome)(error);
      });
      assert.equal(writes, 1, label);
    } finally {
      await client.close();
      server.close();
      server.closeAllConnections();
    }
  }
});
