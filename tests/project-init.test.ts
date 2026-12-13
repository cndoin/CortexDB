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
