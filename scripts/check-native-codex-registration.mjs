/** Verify Codex's real local CLI parses a CortexDB registration in an isolated
 * CODEX_HOME. No login, model call, or modification of personal settings. */
import assert from "node:assert/strict";
import {spawnSync} from "node:child_process";
import {existsSync,mkdtempSync,mkdirSync,readFileSync,writeFileSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {fileURLToPath} from "node:url";
const cli=fileURLToPath(new URL("../dist/cli.js",import.meta.url));
if(!existsSync(cli)) throw new Error("Run npm run build:cli first");
const codex=process.argv[2]||"codex";
const root=mkdtempSync(join(tmpdir(),"cortex-codex-registration-"));
const home=join(root,"default"), alternate=join(root,"alternate"), work=join(root,"work"), db=join(root,"memory.db");
mkdirSync(join(home,".codex"),{recursive:true});mkdirSync(alternate);mkdirSync(work);
const defaultConfig=join(home,".codex","config.toml"),alternateConfig=join(alternate,"config.toml");
const initial = [
  "# alternate sentinel",
  'notify = [',
  '  "synthetic-notify", # retain this comment',
  ']',
  `[projects.${JSON.stringify(join(work,"fixture v2.4 [sample]#1"))}]`,
  'trust_level = "untrusted"',
  '[mcp_servers.other]',
  'command = "synthetic-other"',
  'args = ["literal [mcp_servers.cortexdb]"]',
  '',
].join("\n");
writeFileSync(defaultConfig,"# default sentinel\n");writeFileSync(alternateConfig,initial);
// A configuration parser test does not need model credentials or the user's home.
const env=Object.fromEntries(Object.entries(process.env).filter(([key])=>
  /^(PATH|PATHEXT|SYSTEMROOT|COMSPEC|WINDIR|SYSTEMDRIVE|LANG|LC_ALL|TMPDIR|TEMP|TMP)$/i.test(key)));
Object.assign(env,{HOME:home,USERPROFILE:home,CODEX_HOME:alternate,NO_COLOR:"1"});
function run(command,args){
  const result=spawnSync(command,args,{cwd:work,env,encoding:"utf8",timeout:20000});
  assert.equal(result.status,0,`Command failed: ${args[0]||"version"}`);
  return result.stdout;
}
try {
  const version=run(codex,["--version"]).trim();
  const options=["install","--target","codex","--db",db,"--core-tools"];
  run(process.execPath,[cli,...options,"--dry-run"]);
  assert.equal(readFileSync(alternateConfig,"utf8"),initial);
  run(process.execPath,[cli,...options]);
  const installed=readFileSync(alternateConfig,"utf8");
  assert.ok(installed.startsWith(initial),"unrelated native settings were changed");
  run(process.execPath,[cli,...options]);
  assert.equal(readFileSync(alternateConfig,"utf8"),installed);
  assert.equal(readFileSync(defaultConfig,"utf8"),"# default sentinel\n");
  const native=JSON.parse(run(codex,["mcp","get","cortexdb","--json"]));
  assert.equal(native.name,"cortexdb");
  assert.equal(native.transport.type,"stdio");
  assert.equal(native.transport.env.CORTEXDB_PATH,db);
  assert.equal(native.transport.env.CORTEXDB_TOOL_PROFILE,"core");
  const other=JSON.parse(run(codex,["mcp","get","other","--json"]));
  assert.equal(other.transport.command,"synthetic-other");
  assert.deepEqual(other.transport.args,["literal [mcp_servers.cortexdb]"]);
  console.log(JSON.stringify({clientVersion:version,configured: native.enabled!==false,transport:"stdio",isolatedProfile:true,defaultPreserved:true,unrelatedNativeSettingsPreserved:true,secondInstallIdentical:true,scope:"native config discovery, not agent model tool execution"}));
}finally{rmSync(root,{recursive:true,force:true});}
