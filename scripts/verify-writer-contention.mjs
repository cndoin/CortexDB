// Run via verify-runtime-stability.mjs with --contention. Both transports are
// separate installed CLI processes. The parent owns the independent write lock.
import assert from 'node:assert/strict';
import { channel } from 'node:diagnostics_channel';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

export async function verifyWriterContention({ pkg, db, live, via, apiRaw }) {
  const Database = createRequire(join(pkg, 'package.json'))('better-sqlite3');
  const holder = new Database(db, { fileMustExist: true });
  const sends = channel('undici:client:sendHeaders');
  const warm = new Set();
  const reused = { rest: 0, mcp: 0 };
  let counting = false;
  const observe = ({ request, socket }) => {
    if (!counting) warm.add(socket);
    else if (warm.has(socket)) {
      if (request.path === '/v1/write') reused.rest++;
      if (request.path === '/mcp') reused.mcp++;
    }
  };
  sends.subscribe(observe);
  const batch = label => live.clients.flatMap((_, i) => ['rest', 'mcp'].map(side => ({
    i, side, input: { content: 'synthetic ' + label + ' ' + side + ' ' + i, request_id: label + '-' + side + '-' + i },
  })));
  const send = ({ i, input, side }) => via(i, input, side);
  const replay = ({ i, input, side }) => via(i, input, side === 'rest' ? 'mcp' : 'rest');
  const checkCount = n => {
    for (const table of ['memory_nodes', 'memory_commits', 'memory_write_requests']) {
      assert.equal(holder.prepare('SELECT COUNT(*) FROM ' + table).pluck().get(), n, table);
    }
  };
  try {
    const prime = batch('prime'), waiting = batch('held');
    await Promise.all(prime.map(send));
    checkCount(prime.length);
    await sleep(50);
    holder.exec('BEGIN IMMEDIATE');
    const start = performance.now();
    counting = true;
    // Stagger the requests so that each server has one request attempting to
    // acquire the lock before the other three reused connections become active.
    const pending = Promise.allSettled(waiting.map(async (row, index) => {
      if (index >= 2) await sleep(250);
      return send(row);
    }));
    await sleep(350);
    const beforeHealth = performance.now();
    const health = await fetch(live.rest.url + '/health', { signal: AbortSignal.timeout(3000) });
    assert.equal(health.status, 200);
    assert.deepEqual(await health.json(), { ok: true });
    const healthMs = Math.round(performance.now() - beforeHealth);
    await sleep(Math.max(0, 11300 - (performance.now() - start)));
    holder.exec('ROLLBACK');
    const heldMs = Math.round(performance.now() - start);
    const receipts = await pending;
    counting = false;
    for (const x of receipts) if (x.status === 'rejected') throw x.reason;
    for (const side of ['rest', 'mcp']) assert.ok(reused[side] >= 2, 'insufficient socket reuse on ' + side);
    assert.ok(heldMs > 10000 && healthMs < 3000);
    for (const [i, row] of waiting.entries()) assert.deepEqual(await replay(row), receipts[i].value);
    checkCount(prime.length + waiting.length);

    // Hold until both transports exhaust their own budgets. No automatic
    // mutation retry and no receipt or node for a rejected operation.
    const [rest, mcp] = batch('exhausted');
    holder.exec('BEGIN IMMEDIATE');
    const began = performance.now();
    const elapsed = () => Math.round(performance.now() - began);
    const rejectedAfterMs = {};
    const [response, outcome] = await Promise.all([
      apiRaw('write', rest.input).finally(() => { rejectedAfterMs.rest = elapsed(); }),
      Promise.allSettled([send(mcp)]).finally(() => { rejectedAfterMs.mcp = elapsed(); }),
    ]);
    assert.equal(response.status, 503);
    assert.equal(response.headers.get('retry-after'), '1');
    const info = { version: 1, code: 'database_busy', outcome: 'rejected', recovery: 'bounded_backoff' };
    assert.deepEqual((await response.json()).error_info, info);
    assert.equal(outcome[0].status, 'rejected');
    for (const key of ['code', 'outcome', 'recovery']) assert.equal(outcome[0].reason[key], info[key]);
    for (const side of ['rest', 'mcp']) assert.ok(rejectedAfterMs[side] >= 14900, 'premature lock timeout on ' + side);
    holder.exec('ROLLBACK');
    await sleep(200);
    checkCount(prime.length + waiting.length);
    for (const row of [rest, mcp]) {
      const receipt = await send(row);
      assert.deepEqual(await replay(row), receipt);
    }
    const writes = prime.length + waiting.length + 2;
    checkCount(writes);
    assert.equal(holder.pragma('quick_check', { simple: true }), 'ok');
    assert.deepEqual(holder.pragma('foreign_key_check'), []);
    return { heldMs, healthMs, reused, contendedWrites: waiting.length, rejectedAfterMs,
      rejectedBeforeMutation: 2, crossTransportReplays: waiting.length + 2, writes };
  } finally {
    sends.unsubscribe(observe);
    if (holder.inTransaction) holder.exec('ROLLBACK');
    holder.close();
  }
}
