#!/usr/bin/env node
// Run after build:cli through npm run smoke:installed-agents. The disposable
// consumer installs the exact package and source-pinned production dependencies.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const source = fileURLToPath(new URL("..", import.meta.url));
const npm = process.env.npm_execpath;
assert.ok(npm && existsSync(npm), "invoke via npm run smoke:installed-agents");
const args = process.argv.slice(2);
assert.ok(args.every(arg => ["--offline", "--with-ui"].includes(arg)) && new Set(args).size === args.length);
const offline = args.includes("--offline");
const withUi = args.includes("--with-ui");
const root = mkdtempSync(join(tmpdir(), "cortex-packed-"));
const consumer = join(root, "consumer");
function run(command, argv, cwd, capture = false, options = {}) {
  const result = spawnSync(command, argv, {
    cwd, encoding: "utf8", stdio: capture ? ["ignore", "pipe", "inherit"] : "inherit",
    windowsHide: true, timeout: 300_000, ...options
  });
  if (result.error) throw result.error;
  assert.equal(result.status, 0, `${argv[0]} failed: ${result.signal ?? result.status}`);
  return result.stdout?.trim();
}
const runNpm = (argv, cwd, capture = false) => run(process.execPath, [npm, ...argv], cwd, capture);
try {
  const manifest = JSON.parse(readFileSync(join(source, "package.json"), "utf8"));
  assert.ok(existsSync(join(source, manifest.bin.cortexdb)), "build CLI first");
  // npm 10 still runs prepare on pack even with --ignore-scripts; its build
  // messages can mix with --json output. Do not parse stdout or silence a
  // failing hook. Take the one regular artifact from an empty destination.
  const packDir = join(root, "artifact");
  mkdirSync(packDir);
  runNpm(["pack", "--ignore-scripts", "--pack-destination", packDir], source);
  const entries = readdirSync(packDir, {withFileTypes:true});
  assert.equal(entries.length, 1, "expected exactly one packed artifact");
  const artifact = entries[0];
  assert.ok(artifact.isFile() && artifact.name.endsWith(".tgz"), "expected a regular tarball");
  const bytes = readFileSync(join(packDir, artifact.name));
  const integrity = "sha512-" + createHash("sha512").update(bytes).digest("base64");
  mkdirSync(consumer);
  const dependency = "file:../artifact/" + artifact.name;
  const consumerManifest = {name:"cortex-smoke-consumer", version:"1.0.0", private:true,
    dependencies:{[manifest.name]:dependency}};
  writeFileSync(join(consumer, "package.json"), JSON.stringify(consumerManifest));
  const lock = JSON.parse(readFileSync(join(source, "package-lock.json"), "utf8"));
  assert.equal(lock.lockfileVersion, 3);
  const originalRoot = lock.packages[""];
  assert.equal(originalRoot.name, manifest.name);
  assert.equal(originalRoot.version, manifest.version);
  const { devDependencies, ...packageRoot } = originalRoot;
  // Keep platform optional entries and dev marks; npm ci selects production
  // dependencies for the current OS rather than reusing source node_modules.
  lock.name = consumerManifest.name; lock.version = consumerManifest.version;
  lock.packages[""] = {name:consumerManifest.name, version:consumerManifest.version, dependencies:consumerManifest.dependencies};
  lock.packages["node_modules/" + manifest.name] = {...packageRoot, resolved:dependency, integrity};
  writeFileSync(join(consumer, "package-lock.json"), JSON.stringify(lock));
  runNpm(["ci", "--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund", ...(offline ? ["--offline"] : [])], consumer);
  const installed = join(consumer, "node_modules", ...manifest.name.split("/"));
  const installedManifest = JSON.parse(readFileSync(join(installed, "package.json"), "utf8"));
  assert.equal(installedManifest.name, manifest.name);
  assert.equal(installedManifest.version, manifest.version);
  assert.deepEqual(installedManifest.bin, manifest.bin);
  for (const file of ["dist/cli.js", "dist/mcp/server.js", "dist/storage/service.js"]) {
    assert.ok(existsSync(join(installed, file)), "missing compiled package entry: " + file);
  }
  if (process.platform === "win32") {
    // Test the real npm .cmd shim, not merely node dist/cli.js. This path
    // comes from our disposable fixture; no caller argument is interpolated.
    const shim = join(consumer, "node_modules", ".bin", "cortexdb.cmd");
    assert.ok(existsSync(shim));
    assert.equal(run(process.env.ComSpec || "cmd.exe",
      ["/d", "/s", "/c", `""${shim}" --version"`], consumer, true,
      {windowsVerbatimArguments:true}), manifest.version);
  }
  for (const file of ["smoke-installed-agents.mjs", "smoke-installed-doctor-json.mjs", "agent-group-platform-check.mjs"]) {
    run(process.execPath, [join(source, "scripts", file), installed], consumer);
  }
  if (withUi) {
    run(process.execPath, [join(source, "scripts", "smoke-installed-ui.mjs"), installed], consumer, false, {timeout:480_000});
    run(process.execPath, [join(source, "scripts", "smoke-installed-ui-manager.mjs"), installed], consumer, false, {timeout:180_000});
  }
  console.log(JSON.stringify({platform:process.platform, arch:process.arch, node:process.version,
    version:manifest.version, tarballBytes:bytes.length,
    sha256:createHash("sha256").update(bytes).digest("hex"),
    installation:offline?"fresh locked offline cache":"fresh locked npm ci",
    installedAgentSmoke:true, doctorJsonSmoke:true, overlappingAgentGroupSmoke:true, installedInspector:withUi?"passed":"not requested", localAgentManager:withUi?"passed":"not requested", modelCalls:0, nativeAgentGui:"not tested"}));
} finally {
  rmSync(root,{recursive:true,force:true,maxRetries:10,retryDelay:200});
}
