#!/usr/bin/env node
// Match a completed report to the compiled CLI installed from the release tarball.
// A day is the default. The published 2.2.0 report is a separate 600-second test.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { runtimeDigest } from './runtime-digest.mjs';

const [pkg, path, profile, ...extra] = process.argv.slice(2);
const short = profile === '--2.2.0-600s';
assert.ok(pkg && path && (profile === undefined || short) && !extra.length,
  'verify-release-soak.mjs <installed package> <result.json> [--2.2.0-600s]');
const metadata = JSON.parse(readFileSync(join(pkg, 'package.json'), 'utf8'));
const report = JSON.parse(readFileSync(path, 'utf8'));
assert.equal(metadata.name, '@cndoin/cortexdb');
assert.equal(report.version, metadata.version);
assert.equal(report.success, true, 'missing successful final checks');
if (short) assert.equal(report.version, '2.2.0');
const duration = short ? 600000 : 86400000;
assert.equal(report.configuredDurationMs, duration);
assert.ok(report.activeMs >= duration && report.elapsedMs >= report.activeMs);
assert.ok(Date.parse(report.measuredAt) - Date.parse(report.startedAt) >= duration);
assert.equal(report.periodMs, short ? 1000 : 30000);
assert.equal(report.restartPeriodMs, short ? 15000 : 1800000);
assert.ok(Number.isSafeInteger(report.cycles) && report.cycles >= (short ? 540 : 2736));
assert.ok(Number.isSafeInteger(report.restarts) && report.restarts >= (short ? 78 : 94) && report.restarts % 2 === 0);
assert.ok(report.monitor.maxIntervalDelayMs < 60000);
assert.equal(report.failed, 0);
for (const key of ['timeouts', 'busyErrors', 'connectionResets']) assert.equal(report.contention[key], 0, key);
assert.equal(report.writes, report.cycles * 4 + 4);
assert.equal(report.corrections, report.cycles * 4);
assert.equal(report.strictConflicts, report.corrections);
assert.equal(report.historyReads, 4 * (report.restarts / 2 + 1));
assert.equal(report.keyConflicts, report.historyReads);
assert.equal(report.replays, report.corrections + report.historyReads);
assert.ok(report.currentReads >= report.replays);
assert.equal(report.deniedWrites, report.health);
assert.ok(report.health >= report.cycles);
assert.equal(report.backupChecks, 1);
assert.equal(report.restoreChecks, 1);
const original = report.originalIntegrity;
assert.deepEqual(report.backupIntegrity, original);
assert.deepEqual(report.restoredIntegrity, original);
assert.deepEqual(original.quick_check, [['ok']]);
assert.deepEqual(original.foreign_key_check, []);
assert.equal(original.cliDbCheck.ok, true);
assert.deepEqual(original.cliDbCheck.issues, []);
for (const table of ['memory_nodes', 'memory_commits', 'memory_write_requests', 'memory_edges']) {
  assert.equal(original[table], table === 'memory_edges' ? report.corrections : report.writes);
  assert.match(original.rowSHA256[table], /^[0-9a-f]{64}$/);
}
assert.equal(original.current_nodes, 4);
const probe = readFileSync(new URL('./verify-runtime-stability.mjs', import.meta.url), 'utf8');
assert.equal(createHash('sha256').update(probe.replaceAll('\r\n', '\n')).digest('hex'), report.probeSHA256);
assert.ok(report.runtime.jsFiles > 0);
assert.deepEqual(runtimeDigest(pkg), report.runtime, 'compiled CLI differs from the timed run');
console.log('Verified', short ? '600-second run' : '24-hour run', report.version, report.activeMs, 'ms,', report.writes, 'writes,', report.runtime.jsFiles, 'JS files');
