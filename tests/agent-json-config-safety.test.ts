import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { injectJsonServer, writeAgentConfig, type ServerEntry } from "../src/cli/config-writer.js";
import { probeSupportsRegistration } from "../src/cli/doctor-probe.js";

const entry: ServerEntry = {command: process.execPath, args: ["/synthetic/path/server.js"], env: {CORTEXDB_PATH: "/synthetic/path/memory.db"}};

test("ambiguous duplicate JSON keys in existing agent profiles fail closed before backup or write", () => {
  const fixtures = [
    '{"theme":"dark","theme":"light","mcpServers":{}}',
    String.raw`{"mcpServers":{"cortexdb":{"command":"other","\u0063ommand":"node","args":[]}}}`,
    '{"mcpServers":{},"mcpServers":{"other":{"command":"xyz"}}}',
    '{"mcpServers":{},"preferences":{"threshold":1e400}}',
  ];
  const root = mkdtempSync(join(tmpdir(), "cortex-json-config-"));
  try {
    const path = join(root, ".claude.json");
    for (const source of fixtures) {
      writeFileSync(path,source);
      assert.throws(() => injectJsonServer(source,"cortexdb",entry), /not valid JSON|duplicate keys/);
      assert.throws(() => writeAgentConfig(path,"json","cortexdb",entry,{preview:true}), /not valid JSON|duplicate keys/);
      assert.throws(() => writeAgentConfig(path,"json","cortexdb",entry,{}), /not valid JSON|duplicate keys/);
      assert.equal(readFileSync(path,"utf8"),source);
      assert.deepEqual(readdirSync(root),[".claude.json"]);
      assert.equal(probeSupportsRegistration(source,"json",entry),false);
    }
  } finally { rmSync(root,{recursive:true,force:true}); }
});

test("an unduplicated JSON config preserves literal duplicate-looking string content and is idempotent", () => {
  const original = JSON.stringify({preferences:{note:'"theme":"dark","theme":"light"'},mcpServers:{other:{command:"other"}}});
  const first=injectJsonServer(original,"cortexdb",entry);
  assert.equal(JSON.parse(first.content).preferences.note,JSON.parse(original).preferences.note);
  assert.equal(JSON.parse(first.content).mcpServers.other.command,"other");
  assert.equal(injectJsonServer(first.content,"cortexdb",entry).changed,false);
  assert.equal(probeSupportsRegistration(first.content,"json",entry),true);
});
