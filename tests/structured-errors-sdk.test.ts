import assert from "node:assert/strict";
import { test } from "node:test";
import { CortexClient, CortexError, ProtocolError, ToolError, TransportError, type Transport } from "../src/sdk/client.js";
import { knownRejection } from "../src/mcp/error-response.js";
import { rejectionInfo, type OperationErrorCode } from "../src/mcp/error-contract.js";
import { WorkQueue, WorkQueueFull } from "../src/mcp/work-queue.js";

const strict = { content: "Synthetic correction", strict_replaces: true, replaces: ["old"] } as const;
const request = { ...strict, replaces: [...strict.replaces], requestId: "once" };
const message = "strict_replaces old: predecessor already invalidated";
const metadata = rejectionInfo("strict_replacement_conflict");
const body = {error: message, error_info: metadata};
const text = (value: unknown) => [{ type: "text", text: JSON.stringify(value) }];
const failure = (value: unknown) => ({ isError: true, content: text(value) });
function clientFor(value: unknown, seen: unknown[]): CortexClient {
  const transport: Transport = {
    async request(method, params) {
      if (method === "initialize") return { serverInfo: { name: "fixture", version: "1" } };
      seen.push(params);
      if (value instanceof Error) throw value;
      return value;
    },
    async notify() {}, async close() {},
  };
  return new CortexClient({ transport });
}

for (const [label, wire, expected] of [
  ["legacy text with exact conflict message", failure({error: message}), undefined],
  ["new text-only envelope", failure(body), metadata.code],
  ["new structured-only envelope", {isError:true, structuredContent:body}, metadata.code],
  ["matching text and structured envelope", {...failure(body), structuredContent:body}, metadata.code],
  ["future version", failure({...body, error_info:{...metadata,version:2}}), undefined],
  ["mismatched recovery", failure({...body,error_info:{...metadata,recovery:"bounded_backoff"}}), undefined],
  ["unknown code", failure({...body,error_info:{...metadata,code:"future_code"}}), undefined],
  ["unknown outcome", failure({...body,error_info:{...metadata,outcome:"unknown"}}), undefined],
  ["empty error message", failure({...body,error:""}), undefined],
  ["wrong operation code", failure({...body,error_info:rejectionInfo("candidate_decision_conflict")}), undefined],
  ["structured content conflicts with text", {...failure(body), structuredContent:{...body,error_info:rejectionInfo("write_request_key_conflict")}}, undefined],
  ["structured content missing metadata", {...failure(body), structuredContent:{error:message}}, undefined],
  ["structured content null", {...failure(body), structuredContent:null}, undefined],
  ["different message copies", {...failure(body), structuredContent:{...body,error:"different"}}, undefined],
  ["second conflicting text block", {isError:true,content:[...text(body),...text({...body,error_info:rejectionInfo("request_queue_full")})]}, undefined],
  ["JSONRPC error detail isn't a tool result", new ToolError(message, body), undefined],
  ["transport unknown", new TransportError("socket died"), undefined],
  ["protocol unknown", new ProtocolError("wrong response id"), undefined],
  ["valid key conflict", failure({error:"request_id already used with different input",error_info:rejectionInfo("write_request_key_conflict")}), "write_request_key_conflict"],
  ["writer busy before mutation", failure({error:"Writer busy",error_info:rejectionInfo("database_busy")}), "database_busy"],
  ["valid queue rejection", failure({error:"CortexDB request queue is full",error_info:rejectionInfo("request_queue_full")}), "request_queue_full"],
] as const) {
  test("SDK error metadata: " + label, async () => {
    const seen: unknown[] = [];
    const client = clientFor(wire, seen);
    try {
      await assert.rejects(client.write(request), (error: unknown) => {
        assert.ok(error instanceof CortexError);
        assert.equal(error.code, expected);
        assert.equal(error.outcome, expected ? "rejected" : "unknown");
        assert.equal(error.recovery, expected ? rejectionInfo(expected as OperationErrorCode).recovery : "verify_outcome");
        return true;
      });
      assert.equal(seen.length, 1, "SDK must never automatically retry");
    } finally { await client.close(); }
  });
}

test("legacy response with error_info but no isError is not a rejection receipt", async () => {
  const seen: unknown[] = [];
  const client = clientFor({ content: text(body) }, seen);
  try {
    await assert.rejects(client.write(request), (err: unknown) => err instanceof ProtocolError && err.outcome === "unknown");
    assert.equal(seen.length, 1);
  } finally { await client.close(); }
});

test("untyped text cannot gain a rejection proof even if it mimics a known class", async () => {
  for(const message of ["strict_replaces predecessor: predecessor not found", "Candidate already has a different decision.", "request_id already used with different input", "CortexDB request queue is full"]) {
    assert.equal(knownRejection(new Error(message)), undefined);
  }
  const queue = new WorkQueue({concurrent:1,pending:0});
  let release!: ()=>void;
  const busy = queue.run(new AbortController().signal, () => new Promise<void>(resolve => { release=resolve; }));
  let invoked = false;
  await assert.rejects(queue.run(new AbortController().signal, async()=>{invoked=true;}), err => {
    assert.ok(err instanceof WorkQueueFull);
    assert.deepEqual(knownRejection(err), {status:503,info:rejectionInfo("request_queue_full")});
    return true;
  });
  assert.equal(invoked,false);
  release(); await busy;
});
