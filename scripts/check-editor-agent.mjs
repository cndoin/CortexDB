// Use an extracted VSIX release in a separate VS Code development host.
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { once } from "node:events";
import {
  cpSync,
  mkdtempSync,
  writeFileSync,
  mkdirSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
const ext = resolve(process.argv[2]);
const manifest = JSON.parse(readFileSync(join(ext, "package.json"), "utf8"));
const id = (manifest.publisher + "." + manifest.name).toLowerCase();
const target = {
  "rooveterinaryinc.roo-cline": "roo-code",
  "saoudrizwan.claude-dev": "cline",
}[id];
assert.ok(target, "Expected a Roo Code or Cline extension directory");
const code =
  process.argv[3] ||
  (process.platform === "win32"
    ? join(
        process.env.LOCALAPPDATA,
        "Programs",
        "Microsoft VS Code",
        "Code.exe",
      )
    : "code");
const home = mkdtempSync(join(tmpdir(), "cortex-editor-agent-"));
try {
  let developmentPath = ext;
  if (target === "cline") {
    // Cline exports task commands only. Expose its existing hub in a disposable test copy.
    assert.equal(manifest.version, "4.1.28");
    developmentPath = join(home, "extension");
    cpSync(ext, developmentPath, { recursive: true });
    const bundle = join(developmentPath, "dist", "extension.js");
    const source = readFileSync(bundle, "utf8");
    const marker = "this.watchMcpSettingsFile(),this.initializeMcpServers()";
    assert.equal(source.split(marker).length, 2);
    writeFileSync(
      bundle,
      source.replace(marker, "globalThis.cortexTestHub=this," + marker),
    );
  }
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
      target,
      "--create",
      "--force",
      "--db",
      db,
    ],
    { cwd: work, env },
  );
  writeFileSync(
    test,
    `
 const vscode=require("vscode");
 exports.run=async()=>{
 const {steps,check}=await import(${JSON.stringify(pathToFileURL(resolve("scripts/clients/scenario.mjs")).href)});
 const extension=vscode.extensions.getExtension(${JSON.stringify(id)});
 const api=await extension.activate();
 if(extension.id.toLowerCase().includes("roo-cline"))await vscode.commands.executeCommand("roo-cline.SidebarProvider.focus");
 const getHub=()=>api?.sidebarProvider?.getMcpHub() ?? globalThis.cortexTestHub;
 for(let i=0;i<150;i++){
 const hub=getHub();

 const server=hub?.getServers().find(s=>s.name==="cortexdb");
 if(server?.status==="connected" && server.tools?.length){
 console.log("CortexDB tools discovered",server.tools.length);
 for(const [index,[name,args]] of steps.entries()){
 const result=await hub.callTool("cortexdb",name,args);
 check(index,name,JSON.stringify(result));
 }
 require("node:fs").writeFileSync(${JSON.stringify(passed)},"passed");
 return;
 }
 if(i===149)throw new Error("No connected CortexDB server: "+JSON.stringify({api:Object.keys(api??{}),status:server?.status,error:server?.error}));
 await new Promise(done=>setTimeout(done,200));
 }
 };
 `,
  );
  const args = [
    "--user-data-dir=" + profile,
    "--extensions-dir=" + join(home, "extensions"),
    "--disable-extensions",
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
  console.log(id, manifest.version, "eight tools, nine calls passed");
} finally {
  rmSync(home, {
    recursive: true,
    force: true,
    maxRetries: 10,
    retryDelay: 300,
  });
}
