#!/usr/bin/env node
// Project MCP lifecycle using an installed MiniMax Code CLI without any
// sign-in or model. Tool calls below use a separate MCP SDK client.
// node scripts/check-native-minimax-groups.mjs /.../@minimax-ai/code/cli.js
import {spawnSync} from "node:child_process";
import {join,isAbsolute} from "node:path";
import {fileURLToPath} from "node:url";
import {mkdtempSync,mkdirSync,readFileSync,writeFileSync,existsSync} from "node:fs";
import {rm} from "node:fs/promises";
import {randomUUID} from "node:crypto";
import {tmpdir} from "node:os";
import assert from "node:assert/strict";
import {Client} from "@modelcontextprotocol/sdk/client/index.js";
import {StdioClientTransport} from "@modelcontextprotocol/sdk/client/stdio.js";
const bin=process.argv[2];
assert.ok(bin&&isAbsolute(bin)&&existsSync(bin),"Provide an installed MiniMax Code CLI entry file");
const cli=fileURLToPath(new URL("../dist/cli.js",import.meta.url));
const server=fileURLToPath(new URL("../dist/mcp/server.js",import.meta.url));
const home=mkdtempSync(join(tmpdir(),"cortex-mcode-")),cwd=join(home,"workspace"),data=join(home,"profile"),scratch=join(home,"tmp");
for(const dir of [cwd,data,scratch])mkdirSync(dir);
const env=Object.fromEntries(Object.entries(process.env).filter(([key])=>/^(PATH|PATHEXT|SYSTEMROOT|COMSPEC|WINDIR|SYSTEMDRIVE|LANG|LC_ALL)$/i.test(key)));
Object.assign(env,{TMP:scratch,TEMP:scratch,TMPDIR:scratch,USERPROFILE:home,HOME:home,APPDATA:home,LOCALAPPDATA:home,
  MINIMAX_DATA_DIR:data,CORTEXDB_NEURAL:"0",HF_HUB_OFFLINE:"1",CI:"1",NO_COLOR:"1",HTTP_PROXY:"http://127.0.0.1:1",
  HTTPS_PROXY:"http://127.0.0.1:1",NO_PROXY:"127.0.0.1,localhost",DO_NOT_TRACK:"1"});
const marker="Cortex Studio "+randomUUID(),topic="fixture";
const name="cortexdb-group-atelier";
const run=(entry,...args)=>{
  const r=spawnSync(process.execPath,[entry,...args],{cwd,env,encoding:"utf8",timeout:40000,windowsHide:true});
  assert.equal(r.status,0,(r.stderr+r.stdout).slice(-900));return r.stdout.trim();
};
async function exercise(entry,write){
  assert.equal(entry.command,process.execPath);assert.deepEqual(entry.args,[server]);
  assert.deepEqual(entry.env,{CORTEXDB_TOOL_PROFILE:"core",CORTEXDB_AGENT_GROUP:"atelier",
    CORTEXDB_PATH:join(home,".cortexdb","shared","atelier","memory.db")});
  const client=new Client({name:"fixture",version:"1"});
  try{
    await client.connect(new StdioClientTransport({...entry,cwd,env:{...env,...entry.env},stderr:"ignore"}),{timeout:15000});
    assert.equal(client.getServerVersion()?.name,name);
    if(write){
      const result=await client.callTool({name:"memory_write",arguments:{content:marker,topic,request_id:"test-minimax"}});
      assert.ok(!result.isError);
    }
    const result=await client.callTool({name:"memory_search",arguments:{query:"Cortex Studio",topic,top_k:5}});
    assert.ok(!result.isError);
    assert.deepEqual(JSON.parse(result.content[0].text).ranked.map(r=>r.content),[marker]);
  }finally{await client.close();}
}
try{
  writeFileSync(join(data,"config.yaml"),"dataContribution:\n  enabled: false\nmemory:\n  enabled: false\n");
  const version=run(bin,"--version"),project=join(cwd,".mcp.json");
  const config=run(cli,"memory-group","export","atelier","--target","minimax-code");
  writeFileSync(project,config);
  assert.match(run(bin,"mcp","list"),/pending_approval/);
  assert.match(run(bin,"mcp","approve",name,"--yes"),/approved/i);
  assert.match(run(bin,"mcp","list"),/\b(?:configured|approved)\b/);
  const entry=JSON.parse(config).mcpServers[name];
  await exercise(entry,true);await exercise(entry,false);
  run(bin,"mcp","revoke",name);
  assert.match(run(bin,"mcp","list"),/revoked|denied|pending_approval/);
  assert.equal(readFileSync(project,"utf8"),config);
  console.log(JSON.stringify({version,approved:true,launcherReadbackAfterRestart:true,revoked:true,nativeToolCalls:0,modelCalls:0}));
}finally{await rm(home,{recursive:true,force:true,maxRetries:10,retryDelay:250});}
