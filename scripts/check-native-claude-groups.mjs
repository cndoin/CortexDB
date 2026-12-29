#!/usr/bin/env node
/** Optional native Claude Code multi-group registration acceptance, using only
 * disposable profile/trusted test directories and a loopback provider guard.
 * Usage: npm run build:cli; node scripts/check-native-claude-groups.mjs /absolute/path/to/claude
 * Requires a separately installed, trusted CLI. Does not download or invoke models.
 */
import assert from "node:assert/strict";
import {spawnSync} from "node:child_process";
import {createServer} from "node:http";
import {once} from "node:events";
import {existsSync,mkdirSync,mkdtempSync,readFileSync,realpathSync,rmSync,writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join,isAbsolute} from "node:path";
import {fileURLToPath} from "node:url";
const [exe,...extra]=process.argv.slice(2),cli=fileURLToPath(new URL('../dist/cli.js',import.meta.url));
assert.ok(exe && isAbsolute(exe) && existsSync(exe) && !extra.length, 'Provide the absolute native Claude Code executable');
assert.ok(existsSync(cli),'Build CortexDB CLI before testing');
const root=mkdtempSync(join(tmpdir(),"cortex-native-claude-groups-中文-"));
const home=join(root,'home'),profile=join(root,'profile with spaces'),workspace=join(root,'workspace'),other=join(root,'other workspace'),temp=join(root,'tmp');for(const dir of [home,profile,workspace,other,temp])mkdirSync(dir);
let providerCalls=0;
const endpoint=createServer((req,res)=>{providerCalls++;req.resume();res.writeHead(503);res.end("unexpected provider request")});
try{
 endpoint.listen(0,'127.0.0.1');await once(endpoint,'listening');
 const env=Object.fromEntries(Object.entries(process.env).filter(([key])=>/^(PATH|PATHEXT|SYSTEMROOT|COMSPEC|WINDIR|SYSTEMDRIVE|LANG|LC_ALL)$/i.test(key)));
 Object.assign(env,{HOME:home,USERPROFILE:home,APPDATA:home,LOCALAPPDATA:home,XDG_CONFIG_HOME:join(home,'.config'),CLAUDE_CONFIG_DIR:profile,TMPDIR:temp,TMP:temp,TEMP:temp,NO_COLOR:'1',CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC:'1',DISABLE_TELEMETRY:'1',DO_NOT_TRACK:'1',ANTHROPIC_API_KEY:'synthetic-not-a-real-key',ANTHROPIC_BASE_URL:'http://127.0.0.1:'+endpoint.address().port,CORTEXDB_NEURAL:'0',HF_HUB_OFFLINE:'1',TRANSFORMERS_OFFLINE:'1'});
 const config=join(profile,'.claude.json'),defaultConfig=join(home,'.claude.json'),sentinel='{"mcpServers":{"never-called":{"command":"never-called"}}}\n';writeFileSync(defaultConfig,sentinel);writeFileSync(config,JSON.stringify({theme:'dark',mcpServers:{},projects:{}}));
 function run(executable,args,cwd=workspace){const r=spawnSync(executable,args,{cwd,env,encoding:'utf8',timeout:45000});assert.equal(r.status,0,(r.stderr||'')+(r.stdout||''));return r.stdout+'\n'+r.stderr}
 const version=run(exe,['--version']).trim();
 run(process.execPath,[cli,'install','--target','claude-code','--isolated','--core-tools']);
 for(const slug of ['alpha','beta'])run(process.execPath,[cli,'memory-group','join',slug,'--target','claude-code']);
 const initial=JSON.parse(readFileSync(config,'utf8')),files=[join(home,'.cortexdb','agents','claude-code','memory.db'),join(home,'.cortexdb','shared','alpha','memory.db'),join(home,'.cortexdb','shared','beta','memory.db')],names=['cortexdb','cortexdb-group-alpha','cortexdb-group-beta'];
 assert.deepEqual(Object.keys(initial.mcpServers).sort(),names);
 for(let i=0;i<3;i++){const display=run(exe,['mcp','get',names[i]]);assert.match(display,/Scope: User config/);assert.ok(display.includes('CORTEXDB_PATH='+files[i]));assert.ok(display.includes('CORTEXDB_TOOL_PROFILE=core'));}
 const untrusted=run(exe,['mcp','list']);
 for(const name of names){const line=untrusted.split(/\r?\n/).find(row=>row.trimStart().startsWith(name+':'));assert.ok(line&&line.includes('Not checked (folder not trusted;'),name+' '+line)}
 for(const file of files)assert.equal(existsSync(file),false);
 // Only trust the two synthetic fixture folders in this disposable profile.
 const settings=JSON.parse(readFileSync(config,'utf8'));
 for(const dir of [workspace,other])settings.projects[realpathSync(dir)]={hasTrustDialogAccepted:true};
 writeFileSync(config,JSON.stringify(settings));
 for(const cwd of [workspace,other]){
   const listed=run(exe,['mcp','list'],cwd);
   for(const name of names){const line=listed.split(/\r?\n/).find(row=>row.trimStart().startsWith(name+':'));assert.ok(line&&/ - (?:✔ |✓ |✅ )?Connected\s*$/.test(line),name+' '+line)}
 }
 for(const file of files)assert.ok(existsSync(file));
 const actual=JSON.parse(readFileSync(config,'utf8'));assert.deepEqual(actual.mcpServers,initial.mcpServers);assert.equal(readFileSync(defaultConfig,'utf8'),sentinel);assert.equal(providerCalls,0);
 for(const file of files){const result=JSON.parse(run(process.execPath,[cli,'db-check','--db',file]));assert.equal(result.ok,true)}
 console.log(JSON.stringify({version,nativeUserScope:true,threeRegistrations:3,privateAndTwoGroupsConnected:true,untrustedDatabasesNotCreated:true,trustedWorkspaceRuns:2,defaultProfileUnchanged:true,registrationsPreserved:true,integrityPassed:3,providerCalls,nativeToolCalls:'not exercised by registration fixture'}));
}finally{endpoint.close();endpoint.closeAllConnections();rmSync(root,{force:true,recursive:true,maxRetries:10,retryDelay:100})}
