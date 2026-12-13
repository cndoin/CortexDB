import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, statSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { TenantAccess, permitsProjectTool } from "../src/mcp/tenancy.js";

test("compiled project-init creates private independent role files and never replaces credentials", async t => {
  const dir = mkdtempSync(join(tmpdir(), "cortex-init-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const root = join(dir, "private project");
  const run = (...extra: string[]) => spawnSync(process.execPath, ["dist/cli.js", "project-init",
    "--tenant", "local", "--project", "notes", "--dir", root, ...extra], { encoding: "utf8" });
  for (const flags of [["--require-review=false"], ["--project", "../bad"], ["--unknown"]]) {
    assert.notEqual(run(...flags).status, 0);
    assert.equal(existsSync(root), false);
  }
  const result = run("--require-review");
  assert.equal(result.status, 0, result.stderr);
  const file = join(root, "tenancy.json");
  const config = readFileSync(file, "utf8");
  const tenancy = new TenantAccess(file, {});
  try {
    const tokens = new Set<string>();
    for (const role of ["reader", "writer", "admin"]) {
      const path = join(root, role + ".token");
      const token = readFileSync(path, "utf8").trim();
      assert.match(token, /^[A-Za-z0-9_-]{43}$/);
      tokens.add(token);
      assert.ok(!(config + result.stdout + result.stderr).includes(token));
      if (process.platform !== "win32") assert.equal(statSync(path).mode & 0o777, 0o600);
      const grant = tenancy.authenticate({ authorization: "Bearer " + token });
      assert.ok(grant);
      assert.equal(grant.role, role);
      assert.equal(grant.requireReview, true);
      assert.equal(permitsProjectTool(grant.role, "memory_write", {}, grant.requireReview), role === "admin");
      assert.equal(permitsProjectTool(grant.role, "memory_manage", { op: "candidate_submit" }, grant.requireReview), role !== "reader");
    }
    assert.equal(tokens.size, 3);
    if (process.platform !== "win32") assert.equal(statSync(root).mode & 0o777, 0o700);
    assert.notEqual(run().status, 0);
    assert.equal(readFileSync(file, "utf8"), config);
    for (const role of ["reader", "writer", "admin"]) {
      assert.ok(tokens.has(readFileSync(join(root, role + ".token"), "utf8").trim()));
    }
  } finally {
    await tenancy.close();
  }
});

test("stale queued grants are invalidated on role changes and invalid configurations fail closed", async t => {
  const { initializeProject, manageProjectToken } = await import("../src/cli/project-init.js");
  const { writeFileSync, renameSync } = await import("node:fs");
  const dir = mkdtempSync(join(tmpdir(), "cortex-grants-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const root = join(dir, "scope");
  const file = initializeProject(root, "local", "notes", false, false);
  const initial = readFileSync(file, "utf8");
  const access = new TenantAccess(file, {});
  const auth = (role: string) => access.authenticate({
    authorization: "Bearer " + readFileSync(join(root, role + ".token"), "utf8").trim(),
  });
  const update = (text: string) => {
    writeFileSync(file + ".next", text);
    renameSync(file + ".next", file);
  };
  try {
    const owner = auth("admin")!;
    const reader = auth("reader")!;
    update(initial.replace('"role": "admin"', '"role": "reader"'));
    assert.deepEqual(await access.runTool(owner, "rest", "memory_write", {}, async () => assert.fail()), {
      allowed: false, result: undefined,
    });
    assert.throws(() => access.service(owner), /unavailable/);
    assert.equal(auth("admin")?.role, "reader");
    assert.equal(auth("reader"), reader);
    for (const invalid of ["{}", "{", initial.replace("./projects", "./other"), initial.replace("audit.jsonl", "other.jsonl")]) {
      update(invalid);
      assert.equal(auth("admin"), undefined);
      assert.equal(auth("reader"), undefined);
      update(initial);
      assert.equal(auth("admin")?.role, "admin");
      assert.notEqual(auth("reader"), reader);
    }
    const flags = new Map<string, string>([["dir", root], ["tenant", "local"], ["project", "notes"]]);
    const run = (op: string, extra: Record<string, string> = {}) =>
      manageProjectToken([op], new Map([...flags, ...Object.entries(extra)]));
    assert.throws(() => run("issue", { role: "owner" }), /usage/);
    assert.throws(() => run("rotate", { actor: "000000000000" }), /matching actor/);
    assert.throws(() => run("list", { project: "elsewhere" }), /Unknown tenant/);
    const entries = run("list");
    assert.ok(Array.isArray(entries));
    for (const { actor } of entries.slice(0, 2)) run("revoke", { actor });
    assert.throws(() => run("revoke", { actor: entries[2].actor }), /final project token/);
    assert.equal(auth("admin")?.role, "admin");
  } finally {
    await access.close();
  }
});
