// Optional native Gemini CLI config/discovery fixture. No account or model calls.
// Usage: npm run build:cli && node scripts/check-native-gemini-registration.mjs /absolute/path/to/gemini
import assert from "node:assert/strict";
import {spawnSync} from "node:child_process";
import {existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, realpathSync} from "node:fs";
import {tmpdir} from "node:os";
import {join, resolve} from "node:path";
import {fileURLToPath} from "node:url";

const [exe] = process.argv.slice(2);
assert.ok(exe && existsSync(exe), "pass the installed Gemini CLI entry file");
const cli=fileURLToPath(new URL("../dist/cli.js",import.meta.url));
assert.ok(existsSync(cli),"build CLI first");
const root=mkdtempSync(join(tmpdir(),"cortex-gemini-check-"));
const base=Object.fromEntries(Object.entries(process.env).filter(([key])=>/^(PATH|PATHEXT|SYSTEMROOT|COMSPEC|WINDIR|SYSTEMDRIVE|LANG|LC_ALL)$/i.test(key)));
const diagnostics=[];
function run(command,args,cwd,env){
  const r=spawnSync(command,args,{cwd,env,encoding:"utf8",timeout:45_000});
  // The profile is synthetic and contains no user credentials; keep both streams even
  // if native discovery exits zero with a disconnected server.
  diagnostics.push({command,args,status:r.status,signal:r.signal,error:r.error?.message,
    stdout:r.stdout,stderr:r.stderr});
  if(r.error)throw r.error;
  assert.equal(r.status,0,r.stderr+"\n"+r.stdout);
  return r.stdout+"\n"+r.stderr;
}
function hasStatus(output,status){
  // Substring tests such as /Connected/i also match Disconnected.
  return output.split(/\r?\n/).some(line =>
    /^.*\bcortexdb:/.test(line) && line.trimEnd().endsWith(" - "+status));
}
assert.equal(hasStatus("✗ cortexdb: node server.js (stdio) - Disconnected","Connected"),false);
assert.equal(hasStatus("✓ cortexdb: node server.js (stdio) - Connected","Connected"),true);
try {
  const home=join(root,"home"), profile=join(root,"profile"), project=join(root,"project");
  for(const dir of [home,profile,project])mkdirSync(dir);
  const profileDir=join(profile,".gemini"), defaultDir=join(home,".gemini");
  mkdirSync(profileDir);mkdirSync(defaultDir);
  const settings=JSON.stringify({telemetry:{enabled:false},general:{enableAutoUpdate:false,enableAutoUpdateNotification:false},
    privacy:{usageStatisticsEnabled:false},security:{folderTrust:{enabled:true}}});
  const defaultFile=join(defaultDir,"settings.json"),config=join(profileDir,"settings.json"),trustFile=join(profileDir,"trustedFolders.json");
  writeFileSync(defaultFile,settings);writeFileSync(config,settings);
  const env={...base,HOME:home,USERPROFILE:home,APPDATA:join(home,"AppData"),XDG_CONFIG_HOME:join(home,".config"),
    GEMINI_CLI_HOME:profile,GEMINI_CLI_TRUSTED_FOLDERS_PATH:trustFile,CI:"1",NO_COLOR:"1",DO_NOT_TRACK:"1",
    CORTEXDB_NEURAL:"0",HF_HUB_OFFLINE:"1",TRANSFORMERS_OFFLINE:"1"};
  const db=join(root,"synthetic memory.db");
  const options=["install","--target","gemini","--db",db,"--core-tools"];
  run(process.execPath,[cli,...options,"--dry-run"],project,env);
  assert.equal(readFileSync(config,"utf8"),settings);
  run(process.execPath,[cli,...options],project,env);
  const installed=readFileSync(config,"utf8");
  run(process.execPath,[cli,...options],project,env);
  assert.equal(readFileSync(config,"utf8"),installed);
  assert.equal(readFileSync(defaultFile,"utf8"),settings);
  const version=run(process.execPath,[resolve(exe),"--version"],project,env).trim();
  const denied=run(process.execPath,[resolve(exe),"mcp","list"],project,env);
  assert.ok(hasStatus(denied,"Disabled"), "native untrusted status not Disabled");
  assert.ok(!existsSync(db),"untrusted project started MCP");
  // Record trust for exactly our synthetic workspace in this isolated profile.
  // Never set the global bypass flag or touch a user's trust database.
  writeFileSync(trustFile,JSON.stringify({[realpathSync(project)]:"TRUST_FOLDER"}));
  const connected=run(process.execPath,[resolve(exe),"mcp","list"],project,env);
  assert.ok(hasStatus(connected,"Connected"), "native trusted status not Connected");
  assert.ok(existsSync(db),"native connection did not create selected database");
  const integrity=JSON.parse(run(process.execPath,[cli,"db-check","--db",db],project,env).trim());
  assert.equal(integrity.ok,true);
  console.log(JSON.stringify({version,untrusted:"Disabled",untrustedDatabaseCreated:false,trusted:"Connected",
    selectedDatabase:true,databaseIntegrity:true,isolatedProfile:true,defaultPreserved:true,secondInstallIdentical:true,modelCalls:0}));
}catch(error){
  console.error(JSON.stringify({fixture:"Gemini isolated native discovery",diagnostics},null,2));
  throw error;
}finally{rmSync(root,{recursive:true,force:true,maxRetries:10,retryDelay:100});}
