#!/usr/bin/env node
/** Independent installed CLI structured-readiness smoke. Uses only a disposable
 * profile and a synthetic SQLite database, without any model or real client state.
 * node scripts/smoke-installed-doctor-json.mjs <installed-package-root>
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { accessSync, chmodSync, constants, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";

const [arg, ...extra] = process.argv.slice(2);
assert.ok(arg && !extra.length, "pass the disposable installed package root");
const packageRoot = resolve(arg);
const manifest = JSON.parse(readFileSync(join(packageRoot, "package.json"), "utf8"));
const headless = manifest.private === true && manifest.cortexdb_experiment?.profile === "agent-only";
assert.equal(manifest.name, headless ? "@cndoin/cortexdb-agent-local-experiment" : "@cndoin/cortexdb");
const binName = headless ? "cortexdb-agent-local-experiment" : "cortexdb";
assert.ok(packageRoot.split(sep).includes("node_modules"), "not an installed package");
const cli = join(packageRoot, manifest.bin[binName]);
const root = mkdtempSync(join(tmpdir(), "cortexdb-doctor-json-"));
const privateRoots = new Set([root, realpathSync(root)]);
const home = join(root, "home"), work = join(root, "project"), scratch = join(root, "tmp");
for (const dir of [home,work,scratch]) mkdirSync(dir);
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
  /^(PATH|PATHEXT|SYSTEMROOT|COMSPEC|WINDIR|SYSTEMDRIVE|LANG|LC_ALL)$/i.test(key)));
Object.assign(env,{
  HOME:home,USERPROFILE:home,APPDATA:join(home,"AppData"),LOCALAPPDATA:join(home,"LocalAppData"),
  XDG_CONFIG_HOME:join(home,".config"),CODEX_HOME:join(home,".codex"),COPILOT_HOME:join(home,".copilot"),
  TMPDIR:scratch,TMP:scratch,TEMP:scratch,NO_COLOR:"1",CORTEXDB_NEURAL:"0",
  HF_HUB_OFFLINE:"1",TRANSFORMERS_OFFLINE:"1",npm_config_offline:"true",
});
const db = join(work,"first use","synthetic 数据.db");
const config = join(work,".mcp.json");
const args = ["--target","claude-code","--project-only","--db",db,"--core-tools"];
const statuses = [];
function run(args, overrides = {}) {
  const result = spawnSync(process.execPath,[cli,...args],{
    cwd:work,env:{...env,...overrides},encoding:"utf8",timeout:25_000,
  });
  if (result.error) throw result.error;
  return result;
}
function report(flags, status, exit, expectedChecks, overrides = {}) {
  const result = run(["doctor",...args,...flags,"--json"],overrides);
  assert.equal(result.status,exit,result.stderr+"\n"+result.stdout);
  assert.equal(result.stdout.trim().split(/\r?\n/).length,1,"machine-readable stdout must be exactly one line");
  for (const privateRoot of privateRoots) {
    // JSON escapes Windows backslashes, so also reject the serialized spelling.
    assert.ok(!result.stdout.includes(privateRoot) && !result.stdout.includes(JSON.stringify(privateRoot).slice(1,-1)),
      "doctor JSON exposed a private filesystem path");
  }
  if(overrides.CORTEXDB_ENCRYPTION_KEY) assert.ok(!(result.stdout+result.stderr).includes(overrides.CORTEXDB_ENCRYPTION_KEY),"probe exposed advanced environment sentinel");
  const value = JSON.parse(result.stdout);
  assert.equal(value.schema_version,1);
  assert.equal(value.command,"doctor");
  assert.equal(value.status,status);
  assert.equal(value.exit_code,exit);
  assert.equal(value.target,"claude-code");
  assert.equal(value.scope,"project");
  assert.equal(value.probe_requested,flags.includes("--probe"));
  assert.equal(value.server_runner,"node");
  assert.ok(value.checks.every(check=>Object.keys(check).every(key=>["id","status","reason","tool_count"].includes(key))));
  for (const check of expectedChecks) assert.deepEqual(value.checks.find(row=>row.id===check.id),check);
  statuses.push({status,exit,checks:expectedChecks});
  return value;
}
function check(id,status,reason,tool_count) {
  return {id,status,reason,...(tool_count===undefined?{}:{tool_count})};
}

try {
  report([], "not_ready", 1, [check("agent:claude-code","not_ready","config_missing")]);
  assert.ok(!existsSync(config) && !existsSync(db));
  const install = run(["install",...args,"--create"]);
  assert.equal(install.status,0,install.stderr+install.stdout);
  const original = readFileSync(config,"utf8");
  assert.ok(!existsSync(db));
  report([], "first_use", 0,[check("database","first_use","database_parent_not_created"),
    check("agent:claude-code","ready","registration_matches")]);
  assert.equal(run(["doctor",...args]).status,0);
  report(["--probe"],"not_ready",1,[check("mcp_probe","not_ready","probe_database_missing_or_unsafe")]);
  assert.ok(!existsSync(join(work,"first use")),"missing DB probe created a directory");
  assert.equal(readFileSync(config,"utf8"),original);
  const seeded = spawnSync(process.execPath, ["--input-type=module","-e",[
    "const {MemoryService}=await import(process.argv[1]);",
    "const service=new MemoryService({dbPath:process.argv[2]});",
    "try { service.upsert({content:'Synthetic doctor JSON fixture',request_id:'fixture-key'}); } finally {service.close();}",
  ].join("\n"),pathToFileURL(join(packageRoot,"dist","storage","service.js")).href,db],
  {cwd:work,env,encoding:"utf8",timeout:25_000});
  if(seeded.error)throw seeded.error;
  assert.equal(seeded.status,0,seeded.stderr);
  const before=readFileSync(db);
  report([],"ready",0,[check("database","ready","database_path_accessible")]);
  assert.equal(run(["doctor",...args]).status,0);
  report(["--probe"],"ready",0,[check("mcp_probe","ready","probe_discovered",5)]);
  const secret="synthetic-doctor-secret-do-not-echo";
  const advanced=report(["--probe"],"not_ready",1,[check("mcp_probe","not_ready","probe_advanced_environment")],
    {CORTEXDB_ENCRYPTION_KEY:secret});
  assert.ok(!JSON.stringify(advanced).includes(secret));
  const disabled=JSON.parse(original);
  disabled.mcpServers.cortexdb.disabled=true;
  writeFileSync(config,JSON.stringify(disabled));
  report([], "not_ready", 1,[check("agent:claude-code","not_ready","registration_disabled")]);
  writeFileSync(config,original);
  let permissions = "not_tested_on_windows";
  if(process.platform!=="win32"){
    try{
      chmodSync(db,0o400);
      // Do not report success if privileged effective permissions still allow a write.
      let denied = false;
      try{accessSync(db,constants.W_OK);}catch{denied=true;}
      assert.ok(denied,"effective OS access does not enforce this write denial; cannot claim permission test");
      for(const mode of [0o400,0o200]){
        chmodSync(db,mode);
        assert.throws(()=>accessSync(db,constants.R_OK|constants.W_OK));
        report([],"not_ready",1,[check("database","not_ready","database_file_inaccessible")]);
        report(["--probe"],"not_ready",1,[check("database","not_ready","database_file_inaccessible"),
          check("mcp_probe","not_ready","probe_prerequisites_not_ready")]);
        assert.equal(run(["doctor",...args]).status,1);
      }
      permissions="effective_posix_read_and_write_denial_verified";
    }finally{chmodSync(db,0o600);}
  }
  assert.deepEqual(readFileSync(db),before,"structured readiness/probes altered selected database bytes");
  assert.equal(readFileSync(config,"utf8"),original);
  console.log(JSON.stringify({version:manifest.version,readinessReports:statuses,permissions,
    dbBytesUnchanged:true,configBytesUnchanged:true,modelCalls:0}));
}finally{rmSync(root,{recursive:true,force:true,maxRetries:10,retryDelay:200});}
