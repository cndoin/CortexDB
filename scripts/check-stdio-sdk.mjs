import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLocalClient } from "@cndoin/cortexdb/stdio";
import { ToolError, TransportError } from "@cndoin/cortexdb";

const dir = mkdtempSync(join(tmpdir(), "cortex-stdio-"));
try {
  const database = join(dir, "project memory.sqlite");
  const keyFile = join(dir, "project.key");
  writeFileSync(keyFile, randomBytes(32), { mode: 0o600 });
  assert.throws(
    () => createLocalClient({ database: "relative.db" }),
    TypeError,
  );
  assert.throws(
    () => createLocalClient({ database, timeoutMs: -1 }),
    TypeError,
  );
  const writer = createLocalClient({ database, keyFile, readOnly: false });
  const content = "A cobalt notebook uses a copper clasp.";
  let id;
  let corrected;
  let previous;
  const updatedContent = "A synthetic ruby compass has a silver casing.";
  const correctionKey = "package-correction-once";
  try {
    const [a, b] = await Promise.all([
      writer.initialize(),
      writer.initialize(),
    ]);
    assert.deepEqual(a, b);
    id = (await writer.write({ content })).id;
    assert.ok(id);
    previous = await writer.write({ content: "A synthetic ruby compass has a copper casing.", topic: "package-correction" });
    await new Promise(resolve => setTimeout(resolve, 20));
    corrected = await writer.write({ content: updatedContent, topic: "package-correction",
      replaces: [previous.id], requestId: correctionKey });
    assert.deepEqual(corrected.superseded, [previous.id]);
  } finally {
    await writer.close();
  }
  assert.ok(!readFileSync(database).includes(Buffer.from(content)));
  const resumed = createLocalClient({ database, keyFile, readOnly: false });
  try {
    const before = await resumed.manage("stats");
    assert.deepEqual(await resumed.write({ content: updatedContent, topic: "package-correction",
      replaces: [previous.id], requestId: correctionKey }), corrected);
    assert.deepEqual(await resumed.manage("stats"), before);
    assert.deepEqual((await resumed.search("synthetic ruby compass", { topic: "package-correction" })).ranked.map(hit => hit.id), [corrected.id]);
    assert.deepEqual((await resumed.search("synthetic ruby compass", { topic: "package-correction", at: previous.valid_from })).ranked.map(hit => hit.id), [previous.id]);
    const history = await resumed.history(previous.id, { follow: true });
    assert.ok(history.replacements.includes(corrected.id));
    await assert.rejects(resumed.write({ content: "different synthetic fact", topic: "package-correction",
      replaces: [previous.id], requestId: correctionKey }), ToolError);
    assert.deepEqual(await resumed.manage("stats"), before);
  } finally {
    await resumed.close();
  }
  const cancel = new AbortController();
  const reader = createLocalClient({
    database,
    keyFile,
    signal: cancel.signal,
  });
  try {
    assert.equal((await reader.search("cobalt notebook")).ranked[0].id, id);
    await assert.rejects(reader.write({ content: "should fail" }), ToolError);
    await reader.close();
    assert.equal((await reader.search("copper")).ranked[0].content, content);
    cancel.abort();
    await assert.rejects(reader.search("cobalt"), TransportError);
  } finally {
    await reader.close();
  }
  console.log(
    "Local SDK encrypted write, keyed temporal correction after restart, read-only reopen and cancellation passed",
  );
} finally {
  rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 250 });
}
