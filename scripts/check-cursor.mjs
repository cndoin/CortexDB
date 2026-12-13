// Exercise Cursor Desktop's built-in MCP client in an isolated test profile.
import { names } from "./clients/scenario.mjs";
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { once } from "node:events";
import {
  mkdtempSync,
  writeFileSync,
  mkdirSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
assert.ok(process.argv[2], "Provide the Cursor Desktop executable path");
const code = resolve(process.argv[2]);
const traceWire = process.argv[3] === "--wire";
const home = mkdtempSync(join(tmpdir(), "cortex-cursor-"));
try {
  const developmentPath = join(home, "driver");
  mkdirSync(developmentPath);
  writeFileSync(
    join(developmentPath, "package.json"),
    JSON.stringify({
      name: "cortex-probe",
      publisher: "cortexdb",
      version: "0.0.1",
      engines: { vscode: "^1.100.0" },
      main: "./index.cjs",
    }),
  );
  writeFileSync(join(developmentPath, "index.cjs"), "exports.activate=()=>{};");
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([k]) =>
      /^(path|pathext|systemroot|comspec|windir|temp|tmp|tmpdir|lang|LC_ALL|SystemDrive|DISPLAY|XAUTHORITY)$/i.test(
        k,
      ),
    ),
  );
  Object.assign(env, {
    HOME: home,
    USERPROFILE: home,
    APPDATA: home,
    LOCALAPPDATA: home,
    XDG_CONFIG_HOME: home,
  });
  const profile = join(
    home,
    ...(process.platform === "darwin"
      ? ["Library", "Application Support"]
      : []),
    "Code",
  );
  const work = join(home, "work");
  const db = join(home, "editor memory.db");
  const test = join(home, "test.cjs");
  const passed = join(home, "passed");
  mkdirSync(work);
  mkdirSync(join(profile, "User"), { recursive: true });
  writeFileSync(
    join(profile, "User", "settings.json"),
    JSON.stringify({
      "telemetry.telemetryLevel": "off",
      "extensions.autoUpdate": false,
    }),
  );
  execFileSync(
    process.execPath,
    [
      resolve("dist/cli.js"),
      "install",
      "--target",
      "cursor",
      "--create",
      "--force",
      "--db",
      db,
    ],
    { cwd: work, env },
  );
  const wire = join(home, "wire.jsonl");
  if (traceWire) {
    const file = join(home, ".cursor", "mcp.json");
    const settings = JSON.parse(readFileSync(file, "utf8"));
    const entry = settings.mcpServers.cortexdb;
    assert.equal(entry.env.CORTEXDB_PATH, db);
    entry.args = [resolve("scripts/clients/observe.mjs"), db, wire];
    writeFileSync(file, JSON.stringify(settings));
  }
  writeFileSync(
    test,
    `
 const vscode=require("vscode");
 exports.run=async()=>{
 const {steps,check}=await import(${JSON.stringify(pathToFileURL(resolve("scripts/clients/scenario.mjs")).href)});
 const extension=vscode.extensions.getExtension("anysphere.cursor-mcp");
 const api=await extension.activate();
 const lease=api.getMcpLease();
 const trace={withName(){return this}};
 for(let i=0;i<120;i++){
   const clients=await lease.getClients(trace);
   const entry=Object.entries(clients).find(([key])=>key.includes("cortexdb"));
   if(entry){
     const [key,client]=entry;
     const tools=await client.getTools(trace);
     console.log("CORTEX tools",key,tools.length);
     for(const [index,[name,args]] of steps.entries()){
       const result=await client.callTool(trace,name,args,"cortex-test-"+index);
       check(index,name,JSON.stringify(result));
     }
     require("node:fs").writeFileSync(${JSON.stringify(passed)},"passed");
     return;
   }
   if(i===119)throw new Error("Cursor did not discover CortexDB: "+Object.keys(clients));
   await new Promise(done=>setTimeout(done,250));
 }
 };
 `,
  );
  const args = [
    "--user-data-dir=" + profile,
    "--extensions-dir=" + join(home, "extensions"),
    "--disable-updates",
    "--disable-workspace-trust",
    "--skip-welcome",
    "--skip-release-notes",
    "--disable-telemetry",
    "--extensionDevelopmentPath=" + developmentPath,
    "--extensionTestsPath=" + test,
    work,
  ];
  const child = spawn(code, args, {
    cwd: work,
    env,
    stdio: "inherit",
    timeout: 75000,
  });
  const [exit] = await once(child, "close");
  assert.equal(exit, 0);
  assert.equal(readFileSync(passed, "utf8"), "passed");
  assert.ok(readFileSync(db).length);
  if (traceWire) {
    const rows = readFileSync(wire, "utf8")
      .trim()
      .split(/\r?\n/)
      .map((line) => JSON.parse(line));
    const init = rows.find(
      (row) =>
        row.side === "request" &&
        ["initialize", "server/discover"].includes(row.method),
    );
    assert.ok(init);
    const response = (request) =>
      rows.find(
        (row) =>
          row.pid === request.pid &&
          row.serial === request.serial &&
          row.side === "response" &&
          row.ok,
      );
    const ack = response(init);
    assert.ok(ack?.protocol);
    assert.equal(init.client, "cursor-vscode");
    const offered = rows.find(
      (row) =>
        row.pid === init.pid &&
        row.method === "tools/list" &&
        row.side === "request",
    );
    assert.ok(
      offered &&
        names.every((name) => response(offered)?.tools?.includes(name)),
    );
    const calls = rows.filter(
      (row) =>
        row.pid === init.pid &&
        row.side === "request" &&
        row.method === "tools/call" &&
        response(row),
    );
    assert.deepEqual(
      calls.map((row) => row.tool),
      names,
    );
    console.log("CORTEX handshake", init.client, init.method, ack.protocol);
  }
  console.log("Cursor Desktop: eight tools, nine calls passed");
} finally {
  rmSync(home, {
    recursive: true,
    force: true,
    maxRetries: 10,
    retryDelay: 300,
  });
}
