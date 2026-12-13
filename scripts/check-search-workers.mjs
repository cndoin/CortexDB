import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryService } from "../dist/storage/service.js";
import { search } from "../dist/mcp/handlers.js";

const dir = mkdtempSync(join(tmpdir(), "cortex-worker-smoke-"));
const open = name => new MemoryService({
  dbPath: join(dir, name + ".db"), lowMemory: false, encryptionKey: randomBytes(32),
});
const services = [];
try {
  const a = open("first");
  services.push(a);
  const b = open("second");
  services.push(b);
  a.upsert({ id: "region", content: "Billing region Osaka" });
  b.upsert({ id: "region", content: "Billing region Kyoto" });
  const ask = async service => {
    const result = await search({ query: "billing region", mode: "lexical" },
      { service, now: Date.now(), allowSearchWorker: true, signal: AbortSignal.timeout(15000) });
    return result.ranked[0]?.content;
  };
  // A bad worker limit must fail here, proving this is the compiled worker entry.
  process.env.CORTEXDB_SEARCH_WORKERS = "9";
  await assert.rejects(ask(a), /SEARCH_WORKERS/);
  process.env.CORTEXDB_SEARCH_WORKERS = "1";
  assert.equal(await ask(a), "Billing region Osaka");
  a.upsert({ id: "region", content: "Billing region Tokyo" });
  assert.equal(await ask(a), "Billing region Tokyo");
  assert.equal(await ask(b), "Billing region Kyoto");
  assert.equal(await ask(a), "Billing region Tokyo");
  console.log("Compiled search worker verified encrypted project switching and write visibility");
} finally {
  for (const service of services) service.close();
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}
