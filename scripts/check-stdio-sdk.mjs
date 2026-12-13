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
  try {
    const [a, b] = await Promise.all([
      writer.initialize(),
      writer.initialize(),
    ]);
    assert.deepEqual(a, b);
    id = (await writer.write({ content })).id;
    assert.ok(id);
  } finally {
    await writer.close();
  }
  assert.ok(!readFileSync(database).includes(Buffer.from(content)));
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
    "Local SDK encrypted write, read-only reopen, restart and cancellation passed",
  );
} finally {
  rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 250 });
}
