// Optional real Qwen CLI discovery. Never uses personal settings, model calls,
// or bypasses project trust. Pass the absolute installed qwen CLI executable.
import assert from "node:assert/strict";
import {spawnSync} from "node:child_process";
import {existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync, readFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join, resolve} from "node:path";
import {fileURLToPath} from "node:url";
const [exe] = process.argv.slice(2);
assert.ok(exe && existsSync(exe), "pass the installed Qwen Code CLI entry file");
const cli=fileURLToPath(new URL("../dist/cli.js",import.meta.url));
assert.ok(existsSync(cli),"build CLI first");
const root=mkdtempSync(join(tmpdir(),"cortex-qwen-check-"));
const base=Object.fromEntries(Object.entries(process.env).filter(([key])=>/^(PATH|PATHEXT|SYSTEMROOT|COMSPEC|WINDIR|SYSTEMDRIVE|LANG|LC_ALL)$/i.test(key)));
function run(command,args,cwd,env){
  const r=spawnSync(command,args,{cwd,env,encoding:"utf8",timeout:30_000});
  if(r.error)throw r.error;
  assert.equal(r.status,0,r.stderr+"\n"+r.stdout);
  return r.stdout;
}
try {
  const home=join(root,"home"), profile=join(root,"profile"), project=join(root,"project"), projectProfile=join(root,"project-profile");
  for(const dir of [home,profile,project,projectProfile])mkdirSync(dir);
  const settings=JSON.stringify({telemetry:{enabled:false},usageStatisticsEnabled:false});
  for(const dir of [profile,projectProfile])writeFileSync(join(dir,"settings.json"),settings);
  const env={...base,HOME:home,USERPROFILE:home,QWEN_HOME:profile,APPDATA:join(home,"AppData"),
    XDG_CONFIG_HOME:join(home,".config"),CI:"1",NO_COLOR:"1",DO_NOT_TRACK:"1",
    QWEN_TELEMETRY_ENABLED:"false",CORTEXDB_NEURAL:"0",HF_HUB_OFFLINE:"1",TRANSFORMERS_OFFLINE:"1"};
  const db=join(root,"synthetic memory.db");
  run(process.execPath,[cli,"install","--target","qwen-code","--create","--db",db,"--core-tools"],root,env);
  const version=run(process.execPath,[resolve(exe),"--version"],root,env).trim();
  const global=run(process.execPath,[resolve(exe),"mcp","list"],root,env);
  assert.match(global,/cortexdb/i);assert.match(global,/connected/i);assert.ok(existsSync(db));
  const projectDb=join(project,"project.db"),globalSentinel=readFileSync(join(projectProfile,"settings.json"),"utf8");
  const isolated={...env,QWEN_HOME:projectProfile};
  run(process.execPath,[cli,"install","--target","qwen-code","--project-only","--create","--db",projectDb,"--core-tools"],project,isolated);
  const pending=run(process.execPath,[resolve(exe),"mcp","list"],project,isolated);
  assert.match(pending,/cortexdb/i);assert.match(pending,/pending approval/i);
  assert.ok(!existsSync(projectDb),"project trust was bypassed");
  const other=JSON.parse(readFileSync(join(projectProfile,"settings.json"),"utf8"));
  assert.equal(other.mcpServers?.cortexdb,undefined,"project install changed global registration");
  assert.equal(JSON.parse(globalSentinel).mcpServers?.cortexdb,undefined);
  console.log(JSON.stringify({version,global:"Connected",project:"Pending approval",projectDatabaseCreated:false,modelCalls:0}));
} finally {rmSync(root,{recursive:true,force:true,maxRetries:10,retryDelay:100});}
