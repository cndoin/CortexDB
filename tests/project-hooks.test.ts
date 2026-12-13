import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { configureHooks } from "../src/cli/project-hooks.js";

for (const agent of ["codex", "claude"]) {
  test(
    agent + " CLI previews, backs up and removes only its generated hooks",
    (t) => {
      const root = mkdtempSync(join(tmpdir(), "cortex hooks "));
      t.after(() => rmSync(root, { recursive: true, force: true }));
      const invoke = (...flags: string[]) =>
        spawnSync(
          process.execPath,
          [
            resolve("dist/cli.js"),
            "hooks",
            "--agent",
            agent,
            "--db",
            "team work.db",
            ...flags,
          ],
          { cwd: root, encoding: "utf8", timeout: 10000 },
        );
      const run = (...flags: string[]) => {
        const result = invoke(...flags);
        assert.equal(result.status, 0, result.stderr);
        return JSON.parse(result.stdout);
      };
      const scoped = run(
        "--guard",
        "--project",
        "orion",
        "--principal",
        "agent-1",
        "--environment",
        "staging",
      );
      assert.match(
        scoped.proposed.PreToolUse[0].hooks[0].command,
        /--project orion --principal agent-1 --environment staging/,
      );
      assert.doesNotMatch(
        scoped.proposed.UserPromptSubmit[0].hooks[0].command,
        /orion/,
      );
      assert.notEqual(
        invoke("--guard", "--project", "bad value", "--apply").status,
        0,
      );
      assert.notEqual(invoke("--environment", "staging", "--apply").status, 0);
      const preview = run("--guard");
      assert.equal(preview.applied, false);
      assert.ok(!existsSync(preview.path));
      const group = { hooks: [{ type: "command", command: "echo existing" }] };
      const original = { other: true, hooks: { UserPromptSubmit: [group] } };
      mkdirSync(join(root, "." + agent));
      writeFileSync(preview.path, JSON.stringify(original));
      const applied = run("--guard", "--apply");
      assert.equal(applied.applied, true);
      assert.equal(
        readFileSync(applied.backup, "utf8"),
        JSON.stringify(original),
      );
      const read = () => JSON.parse(readFileSync(preview.path, "utf8"));
      assert.equal(read().hooks.UserPromptSubmit.length, 2);
      assert.deepEqual(read().hooks.UserPromptSubmit[0], group);
      assert.match(
        read().hooks.PreToolUse[0].hooks[0].command,
        /team work\.db/,
      );
      assert.deepEqual(run("--guard", "--apply").changed, []);
      assert.equal(run("--guard", "--remove", "--apply").applied, true);
      assert.deepEqual(read(), original);
      assert.notEqual(invoke("--apply=false").status, 0);
      assert.notEqual(invoke("--unknown", "--apply").status, 0);
      assert.deepEqual(read(), original);
    },
  );
}

test("hook configuration leaves malformed, conflicting and linked settings untouched", (t) => {
  const root = mkdtempSync(join(tmpdir(), "cortex-hook-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const options = { guard: true, apply: true, remove: false };
  const invoke = () => configureHooks(root, "claude", "demo.db", options);
  mkdirSync(join(root, ".claude"));
  const file = join(root, ".claude", "settings.json");
  for (const text of [
    "broken",
    "[]",
    '{"hooks":null}',
    '{"hooks":{"UserPromptSubmit":[{}]}}',
    '{"hooks":{"UserPromptSubmit":[{"hooks":[{"command":"old hook-context"}]}]}}',
  ]) {
    writeFileSync(file, text);
    assert.throws(invoke);
    assert.equal(readFileSync(file, "utf8"), text);
  }
  writeFileSync(file, "{}");
  linkSync(file, join(root, "copy.json"));
  assert.throws(invoke, /unlinked/);
  assert.equal(readFileSync(file, "utf8"), "{}");
});
