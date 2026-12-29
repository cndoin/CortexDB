#!/usr/bin/env node
/** Optional native DSH 0.4.0-rc.1 multi-group acceptance, no models or user credentials.
 * Usage: npm run build:cli; node scripts/check-native-dsh-groups.mjs /absolute/path/to/@deepseek-ai/dsh/lib/bin.js
 * Desktop ASAR: run the installed Electron host with ELECTRON_RUN_AS_NODE=1,
 * passing the ASAR bin path and an absolute external node executable.
 * The caller supplies an existing package installation. This script never downloads it.
 */
import {mkdtempSync,writeFileSync,readFileSync,mkdirSync,rmSync,existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,isAbsolute} from 'node:path';
import {pathToFileURL,fileURLToPath} from 'node:url';
import {createRequire} from 'node:module';
import {spawnSync} from 'node:child_process';
import assert from 'node:assert/strict';
const [bin,nodePath,...extra]=process.argv.slice(2);
const desktop=!!process.versions.electron;
if(desktop&&(!nodePath||!isAbsolute(nodePath)||!existsSync(nodePath)||process.env.ELECTRON_RUN_AS_NODE!=='1'))
  throw Error("The desktop probe requires Electron in Node mode and an external Node.js path.");
if(!desktop&&nodePath)throw Error("Unexpected argument.");
if(!bin||!isAbsolute(bin)||!existsSync(bin)||extra.length) throw new Error('Provide the absolute installed DSH CLI JavaScript entry point.');
const cli=fileURLToPath(new URL('../dist/cli.js',import.meta.url));
assert.ok(existsSync(cli),'Build CortexDB CLI before testing');
const root=mkdtempSync(join(tmpdir(),'cortex-native-dsh-groups-中文 space-'));
const req=createRequire(bin), native=(name)=>import(pathToFileURL(req.resolve(name)).href);
let ctx;
try{
 const dshHome=join(root,'dsh');mkdirSync(dshHome);
 const env=Object.fromEntries(Object.entries(process.env).filter(([k])=>/^(PATH|PATHEXT|SYSTEMROOT|COMSPEC|WINDIR|SYSTEMDRIVE|LANG|LC_ALL)$/i.test(k)));
 Object.assign(env,{HOME:root,USERPROFILE:root,APPDATA:root,LOCALAPPDATA:root,XDG_CONFIG_HOME:root,DSH_HOME:dshHome,TMPDIR:root,TMP:root,TEMP:root,CORTEXDB_NEURAL:'0',HF_HUB_OFFLINE:'1',TRANSFORMERS_OFFLINE:'1',NO_COLOR:'1',DSH_TELEMETRY_DISABLED:'1'});
 const db=(slug)=>join(root,'.cortexdb','shared',slug,'memory.db');
 function runCli(...args){const result=spawnSync(nodePath??process.execPath,[cli,...args],{cwd:root,env,encoding:'utf8',timeout:30000,maxBuffer:4*1024*1024});assert.equal(result.status,0,result.stderr+result.stdout);return result.stdout;}
 const sentinel=join(dshHome,'cordis.patch.yml'), sentinelBytes='# preserve fixture\n[]\n';writeFileSync(sentinel,sentinelBytes);
 const priv=join(root,'private.yml');
 writeFileSync(priv,runCli('mcp-config','--target','dsh','--isolated','--core-tools'));
 const alpha=join(root,'alpha.yml'), beta=join(root,'beta.yml');
 const alphaOutput=runCli('memory-group','export','alpha','--target','dsh');
 writeFileSync(alpha,alphaOutput);writeFileSync(beta,runCli('memory-group','export','beta','--target','dsh'));
 // Re-export replaces the same file, not a second layer.
 writeFileSync(alpha,runCli('memory-group','export','alpha','--target','dsh'));
 assert.equal(readFileSync(alpha,'utf8'),alphaOutput);
 function nativeCli(...args){const result=spawnSync(process.execPath,[bin,...args],{cwd:root,env:desktop?{...env,ELECTRON_RUN_AS_NODE:"1"}:env,encoding:'utf8',timeout:60000,maxBuffer:16*1024*1024});assert.equal(result.status,0,result.stderr+result.stdout);return result.stdout}
 const dump=nativeCli('web','--patch',priv,'--patch',alpha,'--patch',beta,'--dump-config');
 for(const id of ['memory-cortexdb','memory-cortexdb-group-alpha','memory-cortexdb-group-beta']){
   const regex=new RegExp('^\\s*(?:- )?id: '+id+'\\s*$','gm'),matches=dump.match(regex)||[];
   assert.equal(matches.length,1,id+' duplicate or absent');
 }
 assert.equal(readFileSync(sentinel,'utf8'),sentinelBytes);
 assert.ok(!existsSync(db('alpha'))&&!existsSync(db('beta')));
 const version=nativeCli('--version').trim();
 for(const key of Object.keys(process.env)) if(!Object.hasOwn(env,key)) delete process.env[key];
 Object.assign(process.env,env);
 const [{Context}, persisted, projection, systemPrompt, tools, registry, client, {loadOverlayPatches,composeEntries}, {ToolExecutionPipeline}] = await Promise.all([
      native("@deepseek-ai/cordis"),native("@deepseek-ai/dsh-session-data-persisted"),
      native("@deepseek-ai/dsh-session-projection"),native("@deepseek-ai/dsh-system-prompt"),
      native("@deepseek-ai/dsh-tools"),native("@deepseek-ai/dsh-tool-registry-native"),
      native("@deepseek-ai/dsh-mcp-client"),native("@deepseek-ai/dsh-app-boot"),native("@deepseek-ai/dsh-tools/pipeline"),
 ]);
 const rows=composeEntries([priv,alpha,beta].map(file=>loadOverlayPatches('cortex-group-native',file)));
 assert.equal(rows.length,3);
 for(const slug of ['alpha','beta']) {
   const found=rows.find(row=>row.id==='memory-cortexdb-group-'+slug);
   assert.ok(found);assert.equal(found.config.env.CORTEXDB_PATH,db(slug));
   assert.equal(found.config.env.CORTEXDB_AGENT_GROUP,slug);
   assert.equal(found.config.env.CORTEXDB_TOOL_PROFILE,'core');
 }
 ctx=new Context();
 await ctx.plugin(persisted.default);await ctx.plugin(projection.default);await ctx.plugin(systemPrompt.default);await ctx.plugin(tools.default);await ctx.plugin(registry);
 // Explicit fixture override disables neural embedding, not the group route or any tool approvals.
 for(const row of rows) await ctx.plugin(client,client.Config({...row.config,env:{...row.config.env,CORTEXDB_NEURAL:'0'}}));
 const names=['cortexdb','cortexdb-group-alpha','cortexdb-group-beta'];
 const deadline=Date.now()+30000;
 for(;;){
  const all=ctx.tools.getAll().map(tool=>tool.name);
  if(names.every(name=>all.filter(tool=>tool.startsWith('mcp__'+name+'__')).length===8))break;
  assert.ok(Date.now()<deadline,'native group discovery timed out: '+all.join(','));
  await new Promise(resolve=>setTimeout(resolve,50));
 }
 let sequence=0;
 async function call(serverName,name,args) {
    const pipeline=new ToolExecutionPipeline(ctx,{get:(name,scope,step)=>{const tool=ctx.tools.get(name,scope);return tool!==undefined && (step?.declares(tool)??true)?tool:undefined;}});
    const prepared=await pipeline.prepare({name:'mcp__'+serverName+'__'+name,arguments:args,callId:'group-native-'+(++sequence),signal:new AbortController().signal});
    const outcome=prepared.kind==='dispatch'?await pipeline.dispatch(prepared.exec):prepared;
    const result=await pipeline.complete(prepared.exec,outcome);
    assert.equal(result.isError,false,JSON.stringify(result));assert.equal(result.content[0].type,'text');return JSON.parse(result.content[0].text);
 }
 const marker='synthetic unique alpha marker';await call('cortexdb-group-alpha','memory_write',{content:marker,topic:'native-group-fixture'});
 for(const name of names){
   const result=await call(name,'memory_search',{query:'synthetic unique alpha marker',topic:'native-group-fixture'});
   assert.equal(result.ranked.some(row=>row.content===marker),name==='cortexdb-group-alpha',name+' wrong group');
 }
 assert.equal(readFileSync(sentinel,'utf8'),sentinelBytes);
 console.log(JSON.stringify({dshVersion:version,uniqueNativeRows:rows.length,nativeTools:24,distinctPrivateAndGroupNamespaces:true,wroteOnlyAlphaAndIsolatedOtherTwo:true,repeatExportSameFile:true,profileUnchanged:true,modelCalls:0}));
}finally{if(ctx)await ctx.fiber.dispose();rmSync(root,{force:true,recursive:true,maxRetries:6,retryDelay:200})}
