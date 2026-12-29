#!/usr/bin/env node
// End-to-end synthetic stability probe of an actual installed package, not source.
// Usage: node scripts/verify-runtime-stability.mjs <installed package root> <new output dir> <expected version> [seconds=90]
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { performance } from 'node:perf_hooks';

const [pkgArg, outputArg, expectedVersion, seconds = '90', ...extra] = process.argv.slice(2);
if (!pkgArg || !outputArg || !expectedVersion || extra.length || !/^\d+$/.test(seconds) || +seconds < 25 || +seconds > 3600) {
  throw Error('usage: verify-runtime-stability.mjs <installed package root> <new output dir> <expected version> [25..3600 seconds]');
}
const pkg = resolve(pkgArg), root = resolve(outputArg);
assert.ok(!existsSync(root), 'output directory must not exist (never reuse another database)');
assert.ok(pkg.split(/[\\/]/).includes('node_modules'), 'use an installed package');
const manifest = JSON.parse(readFileSync(join(pkg, 'package.json'), 'utf8'));
assert.equal(manifest.name, '@cndoin/cortexdb');
assert.equal(manifest.version, expectedVersion);
const cli = join(pkg, manifest.bin.cortexdb);
const { CortexClient } = await import(pathToFileURL(join(pkg, 'dist/sdk/client.js')).href);
const sha256 = p => createHash('sha256').update(readFileSync(p)).digest('hex');
mkdirSync(root, { recursive: true });
const home = join(root, 'home'), temp = join(root, 'tmp');
mkdirSync(home); mkdirSync(temp);
const db = join(root, 'fixture.db'), backup = join(root, 'backup.db'), restored = join(root, 'restored.db');
const token = 'synthetic-runtime-smoke-token', workers = 4, start = performance.now();
const tally = {
  writes: 0, corrections: 0, strictConflicts: 0, keyConflicts: 0, replays: 0,
  currentReads: 0, historyReads: 0, health: 0, deniedWrites: 0, restarts: 0,
  backupChecks: 0, restoreChecks: 0, failed: 0, peakRssKiB: { rest: 0, mcp: 0 },
  rssSamples: 0, externalModelCallsRequested: 0
};
const latency = [];
const states = [];
let live = null, timer;
const allChildren = [];
const sleep = ms => new Promise(r => setTimeout(r, ms));
function isolatedEnv(database) {
  return {
    ...Object.fromEntries(Object.entries(process.env).filter(([k]) => /^(PATH|PATHEXT|SYSTEMROOT|COMSPEC|WINDIR|SYSTEMDRIVE|LANG|LC_ALL)$/i.test(k))),
    HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: join(home, '.config'), TMPDIR: temp, TEMP: temp, TMP: temp,
    CORTEXDB_PATH: database, CORTEXDB_HTTP_TOKEN: token, CORTEXDB_HTTP_PORT: '0',
    CORTEXDB_NEURAL: '0', HF_HUB_OFFLINE: '1', TRANSFORMERS_OFFLINE: '1'
  };
}
function runCli(database, args) {
  return execFileSync(process.execPath, [cli, ...args], {
    cwd: root, env: isolatedEnv(database), encoding: 'utf8', timeout: 60000
  }).trim();
}
async function launch(role, database) {
  const child = spawn(process.execPath, [cli, ...(role === 'rest' ? ['serve', '--port', '0'] : ['mcp'])], {
    cwd: root, env: isolatedEnv(database), stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true
  });
  const closed = once(child, 'close');
  const proc = { child, closed, role };
  allChildren.push(proc);
  let output = '';
  child.stdout.on('data', b => { output = (output + b).slice(-32000); });
  child.stderr.on('data', b => { output = (output + b).slice(-32000); });
  const pattern = role === 'rest' ? /http:\/\/127\.0\.0\.1:\d+/ : /http:\/\/127\.0\.0\.1:\d+\/mcp/;
  const until = performance.now() + 30000;
  while (performance.now() < until && child.exitCode === null && child.signalCode === null) {
    const match = pattern.exec(output);
    if (match) return Object.assign(proc, { url: match[0] });
    await sleep(25);
  }
  throw Error(role + ' failed to announce loopback startup: ' + output);
}
async function stopChild(proc) {
  if (proc.child.exitCode === null && proc.child.signalCode === null) proc.child.kill('SIGTERM');
  const deadline = setTimeout(() => {
    if (proc.child.exitCode === null && proc.child.signalCode === null) proc.child.kill('SIGKILL');
  }, 5000);
  try { await proc.closed; } finally { clearTimeout(deadline); }
}
async function connect(database) {
  const rest = await launch('rest', database);
  const mcp = await launch('mcp', database);
  const clients = Array.from({ length: workers }, () => new CortexClient({ url: mcp.url, token, timeoutMs: 20000 }));
  live = { rest, mcp, clients };
  await Promise.all(clients.map(c => c.initialize()));
}
async function disconnect() {
  if (!live) return;
  const group = live;
  live = null;
  try { await Promise.all(group.clients.map(c => c.close())); }
  finally { await Promise.all([stopChild(group.rest), stopChild(group.mcp)]); }
}
async function timed(kind, fn) {
  const begin = performance.now();
  try { return await fn(); }
  finally { latency.push({ kind, ms: performance.now() - begin }); }
}
async function apiRaw(name, payload, bearer = token) {
  return fetch(live.rest.url + '/v1/' + name, {
    method: 'POST',
    headers: { authorization: 'Bearer ' + bearer, 'content-type': 'application/json' },
    body: JSON.stringify(payload), signal: AbortSignal.timeout(20000)
  });
}
async function api(name, payload) {
  return timed('rest_' + name, async () => {
    const response = await apiRaw(name, payload), body = await response.json();
    if (!response.ok) {
      const error = Error(body?.error ?? 'HTTP ' + response.status);
      error.status = response.status; error.code = body?.error_info?.code; throw error;
    }
    return body.result;
  });
}
function via(i, payload, transport) {
  return transport === 'rest' ? api('write', payload)
    : timed('mcp_write', () => live.clients[i].write(payload));
}
async function healthAndAuth() {
  const unauthorizedHealth = await fetch(live.rest.url + '/health', { signal: AbortSignal.timeout(10000) });
  assert.equal(unauthorizedHealth.status, 200);
  assert.deepEqual(await unauthorizedHealth.json(), { ok: true });
  const denied = await apiRaw('write', { content: 'Must not persist synthetic unauthorized write', request_id: 'denied:' + tally.deniedWrites }, 'wrong-token');
  assert.equal(denied.status, 401); await denied.text();
  tally.deniedWrites++; tally.health++;
}
async function current(i) {
  const s = states[i];
  const found = await api('search', { query: s.receipt.content, topic: s.payload.topic, mode: 'lexical', top_k: 20 });
  assert.ok(found.ranked.some(x => x.id === s.receipt.id && x.content === s.receipt.content));
  assert.ok(found.ranked.every(x => x.id === s.receipt.id), 'stale same-topic hit');
  tally.currentReads++;
}
async function replayCurrentAndHistory(i) {
  const s = states[i];
  const replay = await via(i, s.payload, 'mcp');
  assert.deepEqual(replay, s.receipt);
  tally.replays++;
  await current(i);
  // Seed starts in the past and later corrections occur at true server time.
  // Query an instant strictly between those clocks rather than relying on
  // a millisecond race around same-time validity transitions.
  const historic = await live.clients[i].search(s.seed.content, { topic: s.payload.topic, mode: 'lexical', at: '2000-01-02T00:00:00.000Z', topK: 20 });
  assert.ok(historic.ranked.some(x => x.id === s.seed.id && x.content === s.seed.content), 'seed missing in historical query');
  assert.ok(historic.ranked.every(x => x.id === s.seed.id), 'future fact leaked into historical query');
  tally.historyReads++;
  await assert.rejects(via(i, { ...s.payload, content: s.payload.content + ' different input' }, 'rest'), e => e?.code === 'write_request_key_conflict' && e.status === 400);
  tally.keyConflicts++;
}
async function round(i) {
  const s = states[i], n = ++s.round;
  const pair = ['a', 'b'].map(tag => ({
    content: 'synthetic zircon observatory chain ' + i + ' revision ' + n + ' ' + tag,
    topic: s.payload.topic, request_id: 'stable:' + i + ':' + n + ':' + tag,
    replaces: [s.receipt.id], strict_replaces: true
  }));
  const outcomes = await Promise.allSettled([via(i, pair[0], 'rest'), via(i, pair[1], 'mcp')]);
  const winners = outcomes.map((x, j) => x.status === 'fulfilled' ? j : -1).filter(j => j >= 0);
  if (winners.length !== 1) {
    // JSON.stringify(Error) hides the cause of a failed transport. Keep
    // diagnostics bounded and omit URLs, response bodies and credentials.
    const attempts = outcomes.map((x, j) => {
      const role = j ? "mcp" : "rest";
      const child = live[role].child;
      const e = x.status === "rejected" ? x.reason : undefined;
      return { role, result:x.status, name:e?.name, status:e?.status, code:e?.code,
        message:String(e?.message ?? "").slice(0,180),
        cause:e?.cause?.code ?? e?.detail?.cause?.code ?? e?.detail?.code,
        exit:child.exitCode, signal:child.signalCode };
    });
    assert.fail(JSON.stringify({chain:i,round:n,winners:winners.length,attempts}));
  }
  const winner = winners[0], loser = outcomes[1 - winner];
  assert.equal(loser.status, 'rejected');
  assert.equal(loser.reason.code, 'strict_replacement_conflict', String(loser.reason));
  const receipt = outcomes[winner].value;
  assert.deepEqual(receipt.superseded, [s.receipt.id]);
  assert.equal(receipt.replacement_outcomes[0].status, 'superseded');
  tally.strictConflicts++; tally.corrections++; tally.writes++;
  s.payload = pair[winner]; s.receipt = receipt;
  assert.deepEqual(await via(i, s.payload, winner === 0 ? 'mcp' : 'rest'), receipt);
  tally.replays++;
  await current(i);
}
function sample() {
  if (!live) return;
  for (const p of [live.rest, live.mcp]) {
    try {
      const value = +/VmRSS:\s+(\d+)/.exec(readFileSync('/proc/' + p.child.pid + '/status', 'utf8'))[1];
      tally.peakRssKiB[p.role] = Math.max(tally.peakRssKiB[p.role], value);
    } catch { /* RSS is Linux-only; not a correctness assertion. */ }
  }
  tally.rssSamples++;
}
function summary() {
  const groups = {};
  for (const entry of latency) (groups[entry.kind] ??= []).push(entry.ms);
  const latenciesMs = {};
  for (const [kind, rows] of Object.entries(groups)) {
    rows.sort((a, b) => a - b);
    latenciesMs[kind] = { n: rows.length, p50: +rows[Math.floor((rows.length - 1) * .5)].toFixed(2), p95: +rows[Math.floor((rows.length - 1) * .95)].toFixed(2), max: +rows.at(-1).toFixed(2) };
  }
  return { version: manifest.version, packageJsonSHA256: sha256(join(pkg, 'package.json')), cliSHA256: sha256(cli), serverSHA256: sha256(join(pkg, 'dist/mcp/server.js')), node: process.version, platform: process.platform, arch: process.arch,
    configuredDurationMs: +seconds * 1000, elapsedMs: Math.round(performance.now() - start), ...tally, latenciesMs };
}
function integrity(database) {
  const report = JSON.parse(runCli(database, ['db-check', '--db', database]));
  assert.equal(report.ok, true); assert.deepEqual(report.issues, []);
  const py = `import sqlite3,json,sys
c=sqlite3.connect(sys.argv[1]); o={'quick_check':c.execute('pragma quick_check').fetchall(),'foreign_key_check':c.execute('pragma foreign_key_check').fetchall()}
for t in ['memory_nodes','memory_commits','memory_write_requests','memory_edges']:
 o[t]=c.execute('select count(*) from '+t).fetchone()[0]
o['current_nodes']=c.execute('select count(*) from memory_nodes where invalidated_at is null and valid_to is null').fetchone()[0]
print(json.dumps(o))`;
  const result = JSON.parse(execFileSync('python3', ['-c', py, database], { encoding: 'utf8', timeout: 60000 }));
  assert.deepEqual(result.quick_check, [['ok']]); assert.deepEqual(result.foreign_key_check, []);
  assert.equal(result.memory_nodes, tally.writes);
  assert.equal(result.memory_commits, tally.writes);
  assert.equal(result.memory_write_requests, tally.writes);
  assert.equal(result.memory_edges, tally.corrections);
  assert.equal(result.current_nodes, workers);
  return { ...result, cliDbCheck: report };
}
try {
  assert.equal(runCli(db, ['--version']), expectedVersion);
  await connect(db);
  timer = setInterval(sample, 1000);
  for (let i = 0; i < workers; i++) {
    const payload = { content: 'synthetic zircon observatory chain ' + i + ' revision seed', topic: 'synthetic-chain-' + i, request_id: 'stable:' + i + ':seed', valid_from: '2000-01-01T00:00:00.000Z' };
    const seed = await api('write', payload);
    states.push({ round: 0, payload, receipt: seed, seed });
    tally.writes++;
  }
  let cycle = 0, lastRestart = performance.now(), deadline = performance.now() + +seconds * 1000;
  while (performance.now() < deadline) {
    const begin = performance.now();
    await Promise.all(states.map((_, i) => round(i)));
    await healthAndAuth();
    cycle++;
    if (performance.now() - lastRestart >= 15000 && performance.now() + 2000 < deadline) {
      await disconnect(); await connect(db);
      tally.restarts += 2; lastRestart = performance.now();
      for (let i = 0; i < workers; i++) await replayCurrentAndHistory(i);
    }
    if (cycle % 10 === 0) {
      console.log(JSON.stringify(summary()));
      writeFileSync(join(root, 'progress.json'), JSON.stringify(summary(), null, 2));
    }
    await sleep(Math.max(0, 1000 - (performance.now() - begin)));
  }
  assert.ok(tally.restarts >= 2, 'must exercise a complete service restart');
  assert.ok(tally.corrections >= 4, 'must exercise all correction chains');
  // Take an online snapshot with both services still open, but no mutation in
  // flight. Do not imply this tests a physically concurrent copy and write.
  runCli(db, ['db-backup', backup, '--db', db]);
  const backupIntegrity = integrity(backup); tally.backupChecks++;
  await disconnect();
  const originalIntegrity = integrity(db);
  assert.deepEqual(backupIntegrity, originalIntegrity);
  runCli(restored, ['db-restore', backup, '--db', restored]);
  assert.deepEqual(integrity(restored), originalIntegrity);
  await connect(restored);
  for (let i = 0; i < workers; i++) await replayCurrentAndHistory(i);
  await healthAndAuth();
  await disconnect();
  const restoredIntegrity = integrity(restored); tally.restoreChecks++;
  assert.deepEqual(restoredIntegrity, originalIntegrity);
  assert.deepEqual(integrity(db), originalIntegrity); // source never modified by restored replay
  clearInterval(timer);
  const result = { ...summary(), originalIntegrity, backupIntegrity, restoredIntegrity, success: true };
  writeFileSync(join(root, 'result.json'), JSON.stringify(result, null, 2));
  console.log('FINAL', JSON.stringify(result));
} catch (error) {
  tally.failed++;
  const failure = { ...summary(), error: String(error), stack: error.stack, success: false };
  writeFileSync(join(root, 'failure.json'), JSON.stringify(failure, null, 2));
  console.error('FAILED', JSON.stringify(failure)); process.exitCode = 1;
} finally {
  clearInterval(timer);
  if (live) await Promise.allSettled([disconnect()]);
  await Promise.allSettled(allChildren.map(stopChild));
}
