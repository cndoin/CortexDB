#!/usr/bin/env node
// End-to-end synthetic stability probe of an actual installed package, not source.
// Usage: node scripts/verify-runtime-stability.mjs <installed package root> <new output dir> <expected version> [seconds=90|--contention]
import assert from 'node:assert/strict';
import { spawn, execFile, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { performance } from 'node:perf_hooks';
import { runtimeDigest } from './runtime-digest.mjs';

const [pkgArg, outputArg, expectedVersion, seconds = '90', ...extra] = process.argv.slice(2);
const lockProbe = seconds === '--contention';
if (!pkgArg || !outputArg || !expectedVersion || extra.length || (!lockProbe && (!/^\d+$/.test(seconds) || +seconds < 25 || +seconds > 259200))) {
  throw Error('usage: verify-runtime-stability.mjs <installed package root> <new output dir> <expected version> [25..259200 seconds|--contention]');
}
// For day-scale runs, space writes out so we test service lifetime and
// memory pressure without turning one replacement chain into a stress test
// of a different bound. Keep reads active between writes.
const soak = +seconds > 3600;
const period = soak ? Math.max(30000, Math.ceil(+seconds / 3000) * 1000) : 1000;
const restartPeriod = soak ? 1800000 : 15000;
const pkg = resolve(pkgArg), root = resolve(outputArg);
assert.ok(!existsSync(root), 'output directory must not exist (never reuse another database)');
assert.ok(pkg.split(/[\\/]/).includes('node_modules'), 'use an installed package');
const manifest = JSON.parse(readFileSync(join(pkg, 'package.json'), 'utf8'));
assert.equal(manifest.name, '@cndoin/cortexdb');
assert.equal(manifest.version, expectedVersion);
const cli = join(pkg, manifest.bin.cortexdb);
const { CortexClient } = await import(pathToFileURL(join(pkg, 'dist/sdk/client.js')).href);
const sha256 = p => createHash('sha256').update(readFileSync(p)).digest('hex');
const runtimeHashes = () => Object.fromEntries([
  'package.json', manifest.bin.cortexdb, 'dist/storage/write-admission.js', 'dist/storage/service.js',
  'dist/storage/store.js', 'dist/storage/operation-errors.js', 'dist/mcp/error-response.js', 'dist/mcp/error-contract.js',
  'dist/mcp/tenancy.js', 'dist/mcp/mutations.js',
  'dist/mcp/server.js', 'dist/mcp/rest.js', 'dist/mcp/handlers.js', 'dist/mcp/listen.js', 'dist/sdk/client.js',
].map(file => [file, existsSync(join(pkg, file)) ? sha256(join(pkg, file)) : null]));
const initialHashes = runtimeHashes();
const runtime = runtimeDigest(pkg);
const probeSHA256 = createHash('sha256')
  .update(readFileSync(new URL(import.meta.url), 'utf8').replaceAll('\r\n', '\n')).digest('hex');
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
let lastRss = -Infinity, sampling=false;
const monitor={maxIntervalDelayMs:0,rssMisses:0};
let lastInterval;
const startedAt=new Date().toISOString();
const contention={busyErrors:0,timeouts:0,connectionResets:0,maxInFlight:0};
let activeStart, activeEnd;
let cycles = 0;
let inFlight=0;
const sizes={walPeakBytes:0,dbPeakBytes:0};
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
function assertServersRunning() {
  for (const { child, role } of [live.rest, live.mcp]) {
    assert.equal(child.exitCode, null, role + ' exited before planned shutdown');
    assert.equal(child.signalCode, null, role + ' terminated before planned shutdown');
  }
}
async function disconnect() {
  if (!live) return;
  const group = live;
  live = null;
  try { await Promise.all(group.clients.map(c => c.close())); }
  finally { await Promise.all([stopChild(group.rest), stopChild(group.mcp)]); }
}
// Keep diagnostics for the actual operation that threw. Expected conflicts
// and concurrent requests must not overwrite another request's evidence.
const failedOperations = new WeakMap();
function failureDetails(error) {
  const cause = error?.cause ?? error?.detail?.cause ?? error?.detail;
  return {
    operation: failedOperations.get(error),
    name: error?.name, status: error?.status, code: error?.code,
    cause: cause?.code, errno: cause?.errno, systemCall: cause?.syscall,
  };
}
async function timed(kind, fn) {
  const begin = performance.now();
  contention.maxInFlight=Math.max(contention.maxInFlight,++inFlight);
  try { return await fn(); }
  catch(e){
    if (e instanceof Error) failedOperations.set(e, kind);
    const cause = e?.cause?.code ?? e?.detail?.cause?.code ?? e?.detail?.code ?? e?.code;
    if (cause === 'ECONNRESET') contention.connectionResets++;
    if(/SQLITE_BUSY|database is locked|database_busy/i.test(String(e?.code)+' '+String(e?.message)))contention.busyErrors++;
    if(/timeout|timed out/i.test(String(e?.name)+' '+String(e?.message)))contention.timeouts++;
    throw e;
  }
  finally { inFlight--;latency.push({ kind, ms: performance.now() - begin }); }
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
      error.status = response.status;
      error.errorInfo = body?.error_info;
      error.code = error.errorInfo?.code;
      throw error;
    }
    return body.result;
  });
}
function via(i, payload, transport) {
  return transport === 'rest' ? api('write', payload)
    : timed('mcp_write', () => live.clients[i].write(payload));
}
async function healthAndAuth() {
  const unauthorizedHealth = await timed('rest_health', () =>
    fetch(live.rest.url + '/health', { signal: AbortSignal.timeout(10000) }));
  assert.equal(unauthorizedHealth.status, 200);
  assert.deepEqual(await unauthorizedHealth.json(), { ok: true });
  const denied = await timed('rest_unauthorized_write', () =>
    apiRaw('write', { content: 'Must not persist synthetic unauthorized write', request_id: 'denied:' + tally.deniedWrites }, 'wrong-token'));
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
  const historic = await timed('mcp_history', () =>
    live.clients[i].search(s.seed.content, { topic: s.payload.topic, mode: 'lexical', at: '2000-01-02T00:00:00.000Z', topK: 20 }));
  assert.ok(historic.ranked.some(x => x.id === s.seed.id && x.content === s.seed.content), 'seed missing in historical query');
  assert.ok(historic.ranked.every(x => x.id === s.seed.id), 'future fact leaked into historical query');
  tally.historyReads++;
  await assert.rejects(via(i, { ...s.payload, content: s.payload.content + ' different input' }, 'rest'), e => {
    assert.equal(e.status, 400);
    assert.deepEqual(e.errorInfo, { version: 1, code: 'write_request_key_conflict', outcome: 'rejected', recovery: 'inspect_request_key' });
    return true;
  });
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
  if (winners.length !== 1 || outcomes.some(x=>x.status==="rejected" && x.reason?.code!=="strict_replacement_conflict")) {
    // JSON.stringify(Error) hides the cause of a failed transport. Keep
    // diagnostics bounded and omit URLs, response bodies and credentials.
    const attempts = outcomes.map((x, j) => {
      const role = j ? "mcp" : "rest";
      const child = live[role].child;
      const e = x.status === "rejected" ? x.reason : undefined;
      return { role, result:x.status, ...failureDetails(e),
        message:String(e?.message ?? "").slice(0,180),
        exit:child.exitCode, signal:child.signalCode };
    });
    assert.fail(JSON.stringify({chain:i,round:n,winners:winners.length,attempts}));
  }
  const winner = winners[0], loser = outcomes[1 - winner];
  assert.equal(loser.status, 'rejected');
  assert.equal(loser.reason.code, 'strict_replacement_conflict', String(loser.reason));
  if (winner === 1) assert.equal(loser.reason.status, 409, 'REST strict conflict status');
  assert.deepEqual(loser.reason.errorInfo, {
    version: 1, code: 'strict_replacement_conflict', outcome: 'rejected', recovery: 'refresh_state',
  });
  const receipt = outcomes[winner].value;
  assert.equal(receipt.content, pair[winner].content, 'unmodified correction text');
  assert.deepEqual(receipt.superseded, [s.receipt.id]);
  assert.equal(receipt.replacement_outcomes[0].status, 'superseded');
  tally.strictConflicts++; tally.corrections++; tally.writes++;
  s.payload = pair[winner]; s.receipt = receipt;
  assert.deepEqual(await via(i, s.payload, winner === 0 ? 'mcp' : 'rest'), receipt);
  tally.replays++;
  await current(i);
}
function windowsRss(pid){
  // Synchronous tasklist calls used to block all fetch callbacks. Keep each
  // measurement optional and allow at most one pair of helpers at a time.
  return new Promise(resolve=>{
    if(!Number.isSafeInteger(pid))return resolve(0);
    execFile('tasklist.exe',['/FI','PID eq '+pid,'/FO','CSV','/NH'],
      {encoding:'utf8',windowsHide:true,timeout:4000},(err,row)=>{
        const field=!err&&/,"([^"]+)"\s*$/.exec(row)?.[1];
        resolve(field?Number(field.replace(/\D/g,'')):0);
      });
  });
}
async function sample() {
  const now=performance.now();
  if(lastInterval!==undefined)monitor.maxIntervalDelayMs=Math.max(monitor.maxIntervalDelayMs,Math.round(now-lastInterval-1000));
  lastInterval=now;
  if (!live) return;
  for(const [kind,file] of [['walPeakBytes',db+'-wal'],['dbPeakBytes',db]]){
    try{sizes[kind]=Math.max(sizes[kind],statSync(file).size);}catch{/* checkpoints may truncate/remove the WAL */}
  }
  if(sampling||(process.platform==='win32' && now-lastRss<(soak?60000:10000)))return;
  lastRss=now;
  sampling=true;
  const group=live;
  try{
    const readings=await Promise.all([group.rest,group.mcp].map(async p=>{
      try{
        const pid=p.child.pid;
        const kib=process.platform==='win32'?await windowsRss(pid):
          Number(/VmRSS:\s+(\d+)/.exec(readFileSync('/proc/'+pid+'/status','utf8'))?.[1]);
        if(!(kib>0)||live!==group||p.child.exitCode!==null||p.child.signalCode!==null)return false;
        tally.peakRssKiB[p.role]=Math.max(tally.peakRssKiB[p.role],kib);
        return true;
      }catch{return false;}
    }));
    if(readings.every(Boolean))tally.rssSamples++;
    else monitor.rssMisses++;
  }finally{sampling=false;}
}
function summary() {
  const groups = {};
  for (const entry of latency) (groups[entry.kind] ??= []).push(entry.ms);
  const latenciesMs = {};
  for (const [kind, rows] of Object.entries(groups)) {
    rows.sort((a, b) => a - b);
    latenciesMs[kind] = { n: rows.length, p50: +rows[Math.floor((rows.length - 1) * .5)].toFixed(2), p95: +rows[Math.floor((rows.length - 1) * .95)].toFixed(2), p99: +rows[Math.floor((rows.length - 1) * .99)].toFixed(2), max: +rows.at(-1).toFixed(2) };
  }
  return { version: manifest.version, packageJsonSHA256: sha256(join(pkg, 'package.json')), cliSHA256: sha256(cli), serverSHA256: sha256(join(pkg, 'dist/mcp/server.js')), node: process.version, platform: process.platform, arch: process.arch,
    runtime, runtimeSHA256: initialHashes, probeSHA256, startedAt, measuredAt:new Date().toISOString(), cycles,
    activeMs: activeStart === undefined ? 0 : Math.floor((activeEnd ?? performance.now()) - activeStart),
    periodMs:period, restartPeriodMs:restartPeriod, sizes, contention, monitor,
    configuredDurationMs: lockProbe ? null : +seconds * 1000, elapsedMs: Math.round(performance.now() - start), ...tally, latenciesMs };
}
function integrity(database) {
  const report = JSON.parse(runCli(database, ['db-check', '--db', database]));
  assert.equal(report.ok, true); assert.deepEqual(report.issues, []);
  const py = `import sqlite3,json,sys,hashlib
c=sqlite3.connect(sys.argv[1]); o={'quick_check':c.execute('pragma quick_check').fetchall(),'foreign_key_check':c.execute('pragma foreign_key_check').fetchall()}
o['rowSHA256']={}
for t in ['memory_nodes','memory_commits','memory_write_requests','memory_edges']:
 key='request_id' if t=='memory_write_requests' else 'id'
 h=hashlib.sha256()
 o[t]=0
 for row in c.execute('select * from '+t+' order by '+key):
  h.update(json.dumps(row,default=lambda b:{'blob':b.hex()},separators=(',',':')).encode()+bytes([10]))
  o[t]+=1
 o['rowSHA256'][t]=h.hexdigest()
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
async function runStability() {
  timer = setInterval(sample, 1000);
  for (let i = 0; i < workers; i++) {
    const payload = { content: 'synthetic zircon observatory chain ' + i + ' revision seed', topic: 'synthetic-chain-' + i, request_id: 'stable:' + i + ':seed', valid_from: '2000-01-01T00:00:00.000Z' };
    const seed = await api('write', payload);
    assert.equal(seed.content, payload.content, 'unmodified seed text');
    states.push({ round: 0, payload, receipt: seed, seed });
    tally.writes++;
  }
  activeStart = performance.now();
  let nextRestart = activeStart + restartPeriod;
  const deadline = activeStart + +seconds * 1000;
  while (performance.now() < deadline) {
    const begin = performance.now();
    await Promise.all(states.map((_, i) => round(i)));
    await healthAndAuth();
    cycles++;
    if (performance.now() >= nextRestart && performance.now() + 2000 < deadline) {
      assertServersRunning();
      await disconnect(); await connect(db);
      tally.restarts += 2; nextRestart += restartPeriod;
      for (let i = 0; i < workers; i++) await replayCurrentAndHistory(i);
    }
    if (cycles % (soak ? 2 : 10) === 0 || cycles === 1) {
      console.log(JSON.stringify(summary()));
      writeFileSync(join(root, 'progress.json'), JSON.stringify(summary(), null, 2));
    }
    const until=Math.min(deadline,begin+period);
    if(soak){
      while(performance.now()+5000<until){
        await sleep(5000);
        await current(Math.floor((performance.now()-begin)/5000)%workers);
      }
    }
    await sleep(Math.max(0,until-performance.now()));
  }
  activeEnd = performance.now();
  assert.ok(activeEnd - activeStart >= +seconds * 1000, 'short observation window');
  assert.equal(contention.busyErrors + contention.timeouts + contention.connectionResets, 0);
  assert.equal(tally.strictConflicts, cycles * workers);
  assert.equal(tally.corrections, cycles * workers);
  assert.equal(tally.writes, workers + cycles * workers);
  if (soak) {
    // A suspended machine must not pass on elapsed wall time alone.
    assert.ok(cycles >= Math.floor(0.95 * +seconds * 1000 / period), 'incomplete cycle coverage');
    assert.ok(monitor.maxIntervalDelayMs < 60000, 'monitoring gap of at least one minute');
    assert.ok(tally.restarts >= 2 * (Math.floor(+seconds * 1000 / restartPeriod) - 1), 'missing restarts');
  }
  assert.ok(tally.restarts >= 2, 'must exercise a complete service restart');
  assert.ok(tally.corrections >= 4, 'must exercise all correction chains');
  // Take an online snapshot with both services still open, but no mutation in
  // flight. Do not imply this tests a physically concurrent copy and write.
  assertServersRunning();
  await healthAndAuth();
  runCli(db, ['db-backup', backup, '--db', db]);
  await healthAndAuth();
  assertServersRunning();
  const backupIntegrity = integrity(backup); tally.backupChecks++;
  assertServersRunning();
  await disconnect();
  const originalIntegrity = integrity(db);
  assert.deepEqual(backupIntegrity, originalIntegrity);
  runCli(restored, ['db-restore', backup, '--db', restored]);
  assert.deepEqual(integrity(restored), originalIntegrity);
  await connect(restored);
  for (let i = 0; i < workers; i++) await replayCurrentAndHistory(i);
  await healthAndAuth();
  assertServersRunning();
  await disconnect();
  const restoredIntegrity = integrity(restored); tally.restoreChecks++;
  assert.deepEqual(restoredIntegrity, originalIntegrity);
  assert.deepEqual(integrity(db), originalIntegrity); // source never modified by restored replay
  clearInterval(timer);
  return { ...summary(), originalIntegrity, backupIntegrity, restoredIntegrity, success: true };
}
try {
  assert.equal(runCli(db, ['--version']), expectedVersion);
  await connect(db);
  let result;
  if (lockProbe) {
    const { verifyWriterContention } = await import('./verify-writer-contention.mjs');
    const details = await verifyWriterContention({ pkg, db, live, via, apiRaw });
    await disconnect();
    const check = JSON.parse(runCli(db, ['db-check', '--db', db]));
    assert.equal(check.ok, true);
    assert.deepEqual(check.issues, []);
    result = { version: expectedVersion, node: process.version, platform: process.platform,
      startedAt, ...details, cliDbCheck: check, success: true };
  } else {
    result = await runStability();
  }
  assert.deepEqual(runtimeHashes(), initialHashes, 'runtime changed during validation');
  assert.deepEqual(runtimeDigest(pkg), runtime, 'compiled JS changed during validation');
  writeFileSync(join(root, 'result.json'), JSON.stringify(result, null, 2));
  console.log('FINAL', JSON.stringify(result));
} catch (error) {
  tally.failed++;
  // Capture before shutdown so our own cleanup never looks like a service crash.
  const services = live ? [live.rest, live.mcp].map(({ role, child }) => ({
    role, exit: child.exitCode, signal: child.signalCode,
  })) : [];
  const failure = { ...summary(), error: String(error), stack: error?.stack,
    failureDetails: failureDetails(error), services, success: false };
  writeFileSync(join(root, 'failure.json'), JSON.stringify(failure, null, 2));
  console.error('FAILED', JSON.stringify(failure)); process.exitCode = 1;
} finally {
  clearInterval(timer);
  if (live) await Promise.allSettled([disconnect()]);
  await Promise.allSettled(allChildren.map(stopChild));
}
