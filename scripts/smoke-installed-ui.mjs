#!/usr/bin/env node
/**
 * Exercise the packaged Inspector's actual first-use build against a disposable installation.
 *
 *   npm run build:cli
 *   npm pack --ignore-scripts --pack-destination <temp-folder>
 *   npm install --prefix <temp-folder>/consumer --ignore-scripts <temp-folder>/<tarball>
 *   node scripts/smoke-installed-ui.mjs <temp-folder>/consumer/node_modules/@cndoin/cortexdb
 *
 * Pass an already installed, disposable package directory to avoid repeating dependency
 * installation. It must have its platform optional dependencies and no .next/BUILD_ID.
 * The package build is left intact (normal first-use output). Only the smoke test's own
 * temporary home/workspace/database is removed. The test does not load models or publish.
 */
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import assert from "node:assert/strict";

const [installedArgument] = process.argv.slice(2);
if (!installedArgument || process.argv.length !== 3) {
  console.error("usage: node scripts/smoke-installed-ui.mjs <disposable-installed-package-root>");
  process.exit(2);
}
const packageRoot = resolve(installedArgument);
const manifest = JSON.parse(readFileSync(join(packageRoot, "package.json"), "utf8"));
const expectedManifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
assert.equal(manifest.name, expectedManifest.name, "not the CortexDB package");
assert.ok(packageRoot.split(sep).includes("node_modules"), "expected an installed package, not a source checkout");
assert.ok(!existsSync(join(packageRoot, ".next", "BUILD_ID")), "use a fresh disposable installation without an existing Inspector build");
const cli = join(packageRoot, manifest.bin.cortexdb);
const storage = join(packageRoot, "dist", "storage", "service.js");
assert.ok(existsSync(cli) && existsSync(storage), "compile and pack the CLI before the smoke test");

const root = mkdtempSync(join(tmpdir(), "cortexdb-installed-ui-"));
const home = join(root, "home");
const work = join(root, "workspace");
const scratch = join(root, "tmp");
for (const directory of [home, work, scratch]) mkdirSync(directory);
const relativeDb = join("memory folder", "fixture 数据.db");
const db = join(work, relativeDb);
const fixture = "Synthetic CortexDB installed Inspector smoke fixture";
const env = {
  // Do not inherit CORTEXDB_*, credentials, agent paths or custom Node loaders.
  PATH: process.env.PATH,
  SystemRoot: process.env.SystemRoot,
  WINDIR: process.env.WINDIR,
  HOME: home,
  USERPROFILE: home,
  APPDATA: join(home, "AppData"),
  XDG_CONFIG_HOME: join(home, ".config"),
  COPILOT_HOME: join(home, ".copilot"),
  TMPDIR: scratch,
  TEMP: scratch,
  TMP: scratch,
  NEXT_TELEMETRY_DISABLED: "1",
  HF_HUB_OFFLINE: "1",
  TRANSFORMERS_OFFLINE: "1",
  CORTEXDB_DEMO: "0",
  CORTEXDB_PATH: relativeDb,
  npm_config_offline: "true",
  NODE_OPTIONS: "--max-old-space-size=2048",
  UV_THREADPOOL_SIZE: "2",
};
let child;
let exited;
let cleaning;
function cleanOnce() {
  return cleaning ??= cleanup();
}
for (const [signal, code] of [["SIGINT", 130], ["SIGTERM", 143]]) {
  process.once(signal, async () => {
    try { await cleanOnce(); } finally { process.exit(code); }
  });
}
try {
  mkdirSync(join(work, "memory folder"));
  const seed = [
    "const {MemoryService}=await import(process.argv[1]);",
    "const service=new MemoryService({dbPath:process.argv[2]});",
    "try {",
    "const result=service.upsert({content:process.argv[3],source:'USER_STATED',topic:'installed-ui-smoke'});",
    "console.log(JSON.stringify({id:result.node.id,stats:service.stats()}));",
    "} finally {service.close();}",
  ].join("\n");
  const seeded = spawnSync(process.execPath, [
    "--input-type=module", "-e", seed, pathToFileURL(storage).href, db, fixture,
  ], { cwd: work, env, encoding: "utf8", timeout: 30_000 });
  assert.equal(seeded.status, 0, seeded.stderr);
  const state = JSON.parse(seeded.stdout.trim().split(/\r?\n/).at(-1));
  assert.equal(state.stats.nodes, 1);

  const port = await new Promise((resolvePort, reject) => {
    const listener = createServer();
    listener.once("error", reject);
    listener.listen(0, "127.0.0.1", () => {
      const port = listener.address().port;
      listener.close((error) => error ? reject(error) : resolvePort(port));
    });
  });
  const base = `http://127.0.0.1:${port}`;
  child = spawn(process.execPath, [cli, "ui", "--port", String(port)], {
    cwd: work, env, stdio: "inherit", detached: process.platform !== "win32",
  });
  child.once("exit", (code, signal) => { exited = { code, signal }; });
  child.once("error", (error) => { exited = { error }; });
  const deadline = Date.now() + 420_000;
  let page;
  while (Date.now() < deadline) {
    if (exited) throw new Error(`Installed CLI exited before becoming ready: ${JSON.stringify(exited)}`);
    // While the build is in progress connection refusal is expected. Once HTTP responds,
    // a non-200 answer is a real failure rather than a reason to wait seven minutes.
    try {
      page = await fetch(base, { signal: AbortSignal.timeout(4_000) });
    } catch {
      await delay(1_000);
      continue;
    }
    break;
  }
  assert.equal(page?.status, 200, "Inspector root did not return HTTP 200");
  assert.ok((await page.text()).length > 100, "Inspector document was empty");
  async function readJson(path) {
    const response = await fetch(base + path, { signal: AbortSignal.timeout(15_000) });
    assert.equal(response.status, 200, `${path} did not return HTTP 200`);
    return response.json();
  }
  const health = await readJson("/api/database-status");
  assert.equal(health.counts.nodes, 1);
  const inventory = await readJson("/api/memories");
  assert.equal(inventory.nodes.length, 1);
  assert.ok(inventory.nodes.some((node) => node.id === state.id && node.content === fixture));
  assert.ok(!existsSync(join(packageRoot, relativeDb)), "Inspector wrote relative path into package directory");
  assert.ok(existsSync(join(packageRoot, ".next", "BUILD_ID")), "first-use build did not emit BUILD_ID");
  console.log("PASS: installed Inspector first-use build, loopback root, database-status and exact synthetic memory");
} finally {
  await cleanOnce();
}

async function cleanup() {
  if (child?.pid) {
    if (process.platform === "win32") {
      // The CLI's blocking child is Next; terminate only this disposable process tree.
      spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore" });
    } else {
      try { process.kill(-child.pid, "SIGTERM"); } catch (error) {
        if (error.code !== "ESRCH") throw error;
      }
      for (let i = 0; i < 50; i++) {
        try { process.kill(-child.pid, 0); } catch (error) {
          if (error.code === "ESRCH") break;
          throw error;
        }
        await delay(100);
      }
      try { process.kill(-child.pid, "SIGKILL"); } catch (error) {
        if (error.code !== "ESRCH") throw error;
      }
    }
  }
  rmSync(root, { recursive: true, force: true });
}
