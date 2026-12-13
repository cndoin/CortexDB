import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";

test("capture-tests reads a real Node JUnit report as reviewable observations", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "cortexdb-junit-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const sample = join(dir, "sample.test.mjs");
  writeFileSync(sample, [
    'import { test } from "node:test";',
    'test("passes", () => {});',
    'test("skips", { skip: true }, () => {});',
    'test("checkout sk-live-SampleCredential123456", () => { throw new Error("private assertion output"); });',
  ].join("\n"));
  const fixtureEnv = { ...process.env };
  delete fixtureEnv.NODE_TEST_CONTEXT;
  const node = spawnSync(process.execPath, ["--test", "--test-reporter=junit", sample], { cwd: dir, encoding: "utf8", env: fixtureEnv });
  assert.equal(node.status, 1, node.stderr);
  writeFileSync(join(dir, "node.xml"), node.stdout);
  writeFileSync(join(dir, "report.xml"), '<testsuites><testsuite><testcase name="worker"><error><![CDATA[<!DOCTYPE html> private runtime output]]></error></testcase></testsuite></testsuites>');
  writeFileSync(join(dir, "bad.xml"), '<testsuite><testcase name="incomplete">');
  writeFileSync(join(dir, "dtd.xml"), '<!DOCTYPE testsuite SYSTEM "file:///ignored.dtd"><testsuite/>');
  const cli = resolve("dist/cli.js");
  const capture = (...reports: string[]) => spawnSync(process.execPath, [cli, "capture-tests", ...reports], { cwd: dir, encoding: "utf8" });
  const result = capture("node.xml", "report.xml", "bad.xml", "dtd.xml");
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.deepEqual(report.reports, [
    { path: "node.xml", tests: 3, passed: 1, failed: 1, errors: 0, skipped: 1 },
    { path: "report.xml", tests: 1, passed: 0, failed: 0, errors: 1, skipped: 0 },
  ]);
  assert.equal(report.skipped.length, 2);
  assert.equal(report.candidates.length, 4);
  assert.match(result.stdout, /\[redacted:api-key\]/);
  assert.doesNotMatch(result.stdout, /SampleCredential|private assertion output|private runtime output/);
  for (const candidate of report.candidates) {
    assert.equal(candidate.state, "candidate");
    assert.deepEqual(candidate.established_by, []);
  }
  assert.equal(capture("bad.xml").status, 1);
  assert.equal(existsSync(join(dir, "data")), false);
  const queued = capture("node.xml", "report.xml", "--queue", "--db", "review.db");
  assert.equal(queued.status, 0, queued.stderr);
  assert.deepEqual(JSON.parse(queued.stdout).review, { submitted: 4, created: 4, existing: 0 });
  assert.doesNotMatch(queued.stdout, /SampleCredent|private runtime output/);
});
