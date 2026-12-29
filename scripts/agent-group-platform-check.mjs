#!/usr/bin/env node
/** Portable installed-entry smoke for overlapping group registration.
 * Usage: node scripts/agent-group-platform-check.mjs /path/to/installed/package
 * The caller must supply the candidate package (not an older release).
 * A source checkout is supported for local development, but explicitly labeled as such.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(process.argv[2] ?? fileURLToPath(new URL("..", import.meta.url)));
const manifest = JSON.parse(readFileSync(join(root,"package.json"),"utf8"));
const cli = join(root,manifest.bin.cortexdb);
assert.ok(existsSync(cli), "compiled candidate CLI is missing");
const fixture = mkdtempSync(join(tmpdir(),"cortex-group-platform "));
const home = join(fixture,"home");
const cwd = join(fixture,"workspace");
const claudeProfile = join(home,"claude-profile");
const codexProfile = join(home,"codex-profile");
for (const path of [home,cwd,claudeProfile,codexProfile]) mkdirSync(path,{recursive:true});
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
  /^(PATH|PATHEXT|SYSTEMROOT|COMSPEC|WINDIR|SYSTEMDRIVE|LANG|LC_ALL|LD_LIBRARY_PATH|DYLD_LIBRARY_PATH)$/i.test(key)));
Object.assign(env,{HOME:home,USERPROFILE:home,APPDATA:join(home,"AppData"),
  LOCALAPPDATA:join(home,"LocalAppData"),XDG_CONFIG_HOME:join(home,".config"),
  CLAUDE_CONFIG_DIR:claudeProfile,CODEX_HOME:codexProfile,
  TMPDIR:fixture,TMP:fixture,TEMP:fixture,NO_COLOR:"1",CORTEXDB_NEURAL:"0",
  HF_HUB_OFFLINE:"1",TRANSFORMERS_OFFLINE:"1"});
const claudeConfig = join(claudeProfile,".claude.json");
const codexConfig = join(codexProfile,"config.toml");
writeFileSync(claudeConfig, JSON.stringify({theme:"dark",mcpServers:{other:{command:"unrelated"}}}));
writeFileSync(codexConfig,"# preserved fixture\n[mcp_servers.other]\ncommand = \"unrelated\"\n");
function run(args,success=true){
  const child=spawnSync(process.execPath,[cli,...args],{
    cwd,env,encoding:"utf8",timeout:30_000,windowsHide:true
  });
  if(child.error)throw child.error;
  if(success)assert.equal(child.status,0,`${args.join(" ")}: ${child.stdout}\n${child.stderr}`);
  else assert.notEqual(child.status,0,`${args.join(" ")} unexpectedly succeeded`);
  return child.stdout;
}
function bytes(path){return readFileSync(path)}
function status(){
  const obj=JSON.parse(run(["memory-group","status","--json"]));
  assert.equal(obj.schema_version,1);
  assert.ok(Array.isArray(obj.groups)&&Array.isArray(obj.agents));
  return obj;
}
function matching(group,target){
  return status().groups.some(g=>g.name===group && g.members.some(m=>m.agent===target && m.state==="matching"));
}
function membership(op,name,target,dryRun=false){
  return run(["memory-group",op,name,"--target",target,...(dryRun?["--dry-run"]:[])]);
}
try{
  run(["install","--target","codex","--isolated"]);
  run(["install","--target","claude-code","--isolated"]);
  const initial=bytes(claudeConfig);
  assert.equal(status().groups.length,0,"fresh install must not implicitly share");
  membership("join","alpha","claude-code",true);
  assert.deepEqual(bytes(claudeConfig),initial,"dry-run must not edit profile");
  membership("join","alpha","codex");
  membership("join","alpha","claude-code");
  membership("join","beta","claude-code");
  assert.ok(matching("alpha","codex")&&matching("alpha","claude-code")&&matching("beta","claude-code"));
  assert.equal(matching("beta","codex"),false);
  const joined=JSON.parse(readFileSync(claudeConfig,"utf8"));
  assert.ok(joined.mcpServers.cortexdb&&joined.mcpServers["cortexdb-group-alpha"]&&joined.mcpServers["cortexdb-group-beta"]);
  assert.equal(joined.theme,"dark");
  assert.equal(joined.mcpServers.other.command,"unrelated");
  const afterJoin=bytes(claudeConfig);
  membership("join","beta","claude-code");
  assert.deepEqual(bytes(claudeConfig),afterJoin,"second join must be idempotent");
  membership("leave","alpha","claude-code",true);
  assert.deepEqual(bytes(claudeConfig),afterJoin,"dry-run leave must not edit profile");
  membership("leave","alpha","claude-code");
  assert.equal(matching("alpha","claude-code"),false);
  assert.ok(matching("alpha","codex")&&matching("beta","claude-code"));
  const left=JSON.parse(readFileSync(claudeConfig,"utf8"));
  assert.ok(left.mcpServers.cortexdb&&left.mcpServers["cortexdb-group-beta"]);
  assert.equal(left.mcpServers["cortexdb-group-alpha"],undefined);
  assert.equal(left.mcpServers.other.command,"unrelated");
  assert.equal(left.theme,"dark");
  const afterLeave=bytes(claudeConfig);
  for(const name of ["../escape","con","nul",""]){
    run(["memory-group","join",name,"--target","claude-code"],false);
    assert.deepEqual(bytes(claudeConfig),afterLeave,"invalid group must not edit profile");
  }
  const dsh=JSON.parse(run(["memory-group","export","beta","--target","deepseek-harness"]));
  assert.ok(JSON.stringify(dsh).includes("cortexdb-group-beta"),"DSH export must name the intended group");
  const hermes=JSON.parse(run(["memory-group","export","beta","--target","hermes"]));
  assert.ok(JSON.stringify(hermes).includes("cortexdb-group-beta"),"Hermes export must name the intended group");
  const matched=status();
  assert.equal(matched.agents.find(a=>a.agent==="codex")?.private,"matching");
  assert.equal(matched.agents.find(a=>a.agent==="claude-code")?.private,"matching");
  assert.ok(!existsSync(join(home,".cortexdb","shared","alpha","memory.db")),"registration must not create DB");
  assert.ok(!existsSync(join(home,".cortexdb","shared","beta","memory.db")),"registration must not create DB");
  console.log(JSON.stringify({platform:process.platform,arch:process.arch,node:process.version,version:manifest.version,
    packageKind:root.split(sep).includes("node_modules")?"installed":"source",
    groupStatus:true,overlappingConfigs:true,dryRun:true,idempotence:true,selectiveLeave:true,
    manualExport:true,privateConfigsKept:true,unrelatedConfigsKept:true,nativeGui:"not tested",modelCalls:0}));
}finally{rmSync(fixture,{recursive:true,force:true});}
