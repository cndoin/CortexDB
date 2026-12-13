import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { captureLocalCandidates } from "../src/ingest/local-candidates.js";
import { captureGitDiffs } from "../src/ingest/git-diff.js";
import { MemoryService } from "../src/storage/service.js";
import { listCandidates } from "../src/storage/candidate-review.js";

const run = promisify(execFile);
const cli = resolve("dist/cli.js");

test("local line selection queues only screened source lines and rejects invented references", async t => {
  const dir = mkdtempSync(join(tmpdir(), "cortex-lines-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "facts.md");
  const dbPath = join(dir, "queue.db");
  const line = "项目决定使用 SQLite 保存审核队列。";
  const sensitive = "sk-" + "abcdef1234567890".repeat(3);
  writeFileSync(file, [line, sensitive, "", line, "Thanks!", "是否改用其他存储？", "How are you?"].join("\n"));
  const bodies: string[] = [];
  const message = (content: string) => JSON.stringify({ choices: [{ message: { content } }] });
  const select = (lines: unknown[]) => message(JSON.stringify({ lines, fact: "invented text" }));
  const replies = [select([1, 4, 1, 5, 6, 7]), select([2]), select([99]), select([1.5]), message("invalid"), "{}", "{", "x".repeat(66000)];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    bodies.push(body);
    if (!replies.length) res.writeHead(503).end();
    else res.end(replies.shift());
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.closeAllConnections(); server.close(); });
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  const options = { model: "fixture", port: addr.port };
  const { stdout } = await run(process.execPath, [cli, "capture-local-model", file, "--model", options.model,
    "--port", String(addr.port), "--queue", "--db", dbPath]);
  assert.deepEqual(JSON.parse(stdout).review, { submitted: 1, created: 1, existing: 0 });
  const service = new MemoryService({ dbPath });
  try {
    const pending = listCandidates(service, "pending", "", 10);
    assert.equal(pending.entries.length, 1);
    assert.ok(JSON.stringify(pending).includes(line));
    assert.doesNotMatch(JSON.stringify(pending), /invented text/);
    assert.equal(service.allNodesAsNodes().length, 0);
  } finally {
    service.close();
  }
  for (const expected of [/absent/, /absent/, /invalid line/, /JSON line/, /no message/, /malformed/, /64 KiB/, /503/]) {
    const result = await captureLocalCandidates([file], options);
    assert.equal(result.candidates.length, 0);
    assert.match(result.skipped[0].reason, expected);
  }
  assert.ok(bodies.every(body => body.includes(line) && !body.includes(sensitive)));
  for (const input of ["", "x".repeat(1001), sensitive]) {
    writeFileSync(file, input);
    assert.deepEqual((await captureLocalCandidates([file], options)).candidates, []);
  }
  assert.equal(bodies.length, 9);
  for (const input of ["a\0b", "x".repeat(13000)]) {
    writeFileSync(file, input);
    assert.equal((await captureLocalCandidates([file], options)).skipped.length, 1);
  }
});

test("Git summaries enter review once per commit without exposing patch contents", async t => {
  const dir = mkdtempSync(join(tmpdir(), "cortex-changes-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const git = (...args: string[]) => run("git", ["-c", "user.name=Fixture", "-c", "user.email=test@example.invalid",
    "-c", "commit.gpgsign=false", ...args], { cwd: dir });
  await git("init", "-q");
  writeFileSync(join(dir, "notes.txt"), "private text\n");
  writeFileSync(join(dir, "data.bin"), Buffer.from([0, 1, 0]));
  await git("add", "notes.txt", "data.bin");
  await git("commit", "-qm", "fixture");
  const first = captureGitDiffs(dir, ["HEAD", "HEAD", "not-a-revision", "0000000"]);
  assert.equal(first.skipped.length, 2);
  assert.equal(first.candidates.length, 1);
  assert.equal(first.reports[0].binaryFiles, 1);
  assert.equal(first.reports[0].parent, null);
  writeFileSync(join(dir, "notes.txt"), "other private text\n");
  await git("commit", "-qam", "change");
  const second = captureGitDiffs(dir, ["HEAD"]);
  assert.equal(second.reports[0].parent, first.reports[0].sha);
  const dbPath = join(dir, "review.db");
  const submit = () => run(process.execPath, [cli, "capture-git-diff", "HEAD", first.reports[0].sha,
    "--repo", dir, "--queue", "--db", dbPath]);
  assert.equal(JSON.parse((await submit()).stdout).review.created, 2);
  assert.equal(JSON.parse((await submit()).stdout).review.existing, 2);
  const service = new MemoryService({ dbPath });
  try {
    const pending = listCandidates(service, "pending", "", 10);
    assert.equal(pending.entries.length, 2);
    assert.ok(JSON.stringify(pending).includes(first.reports[0].sha));
    assert.doesNotMatch(JSON.stringify(pending), /private text/);
  } finally {
    service.close();
  }
});
