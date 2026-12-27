#!/usr/bin/env node
/** Build CLI first. Cross-transport machine error contract against actual
 * compiled stdio SDK, REST CLI/Python SDK and MCP HTTP SDK, one disposable DB.
 * No real user store/config, external service, or model.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { once } from "node:events";
import { createLocalClient } from "../dist/sdk/stdio.js";
import { CortexClient, ToolError } from "../dist/sdk/client.js";

const root=mkdtempSync(join(tmpdir(),"cortex-error-wire-"));
const database=join(root,"synthetic.db");
const repo=fileURLToPath(new URL("../",import.meta.url));
const legacyRoot=process.argv[2]?resolve(process.argv[2]):undefined;
assert.ok(process.argv.length<=3,"optional argument: separately built previous SDK checkout");
const env={
  ...Object.fromEntries(Object.entries(process.env).filter(([key])=>/^(PATH|PATHEXT|SYSTEMROOT|COMSPEC|WINDIR|LANG|LC_ALL)$/i.test(key))),
  HOME:root, USERPROFILE:root, XDG_CONFIG_HOME:root, CODEX_HOME:root, TMPDIR:root,TMP:root,TEMP:root,
  CORTEXDB_PATH:database, CORTEXDB_NEURAL:"0", CORTEXDB_DEMO:"0", HF_HUB_OFFLINE:"1", TRANSFORMERS_OFFLINE:"1",
};
const oldEnv=Object.fromEntries(["HOME","USERPROFILE","XDG_CONFIG_HOME","CODEX_HOME","TMPDIR","TMP","TEMP"].map(k=>[k,process.env[k]]));
for(const key of Object.keys(oldEnv)) process.env[key]=env[key];
let local,remote,legacy,child,closed;
async function stop(){
  if(!child)return;
  if(child.exitCode===null)child.kill("SIGTERM");
  await Promise.race([closed,delay(4000)]);
  if(child.exitCode===null)child.kill("SIGKILL");
  await closed;
  child=undefined;
}
async function start(args, extra={}){
  assert.ok(!child);
  child=spawn(process.execPath,args,{env:{...env,...extra},cwd:root,stdio:["ignore","pipe","pipe"]});
  closed=once(child,"exit");
  let stdout="",stderr="";
  child.stdout.on("data",c=>stdout+=c);
  child.stderr.on("data",c=>stderr+=c);
  const deadline=Date.now()+20000;
  for(;;){
    const match=/http:\/\/127\.0\.0\.1:\d+(?:\/mcp)?/.exec(stdout+"\n"+stderr);
    if(match)return match[0];
    if(child.exitCode!==null||Date.now()>=deadline)throw new Error("service not ready: "+stdout+" "+stderr);
    await delay(40);
  }
}
const rejected=(code,recovery)=>error=>{
  assert.ok(error instanceof ToolError);
  assert.equal(error.code,code);
  assert.equal(error.outcome,"rejected");
  assert.equal(error.recovery,recovery);
  assert.ok(error.message);
  return true;
};
const unknown=error=>{
  assert.ok(error instanceof ToolError);
  assert.equal(error.outcome,"unknown");
  assert.equal(error.recovery,"verify_outcome");
  assert.equal(error.code,undefined);
  return true;
};
try{
  local=createLocalClient({database,readOnly:false,timeoutMs:10000});
  const seed=await local.write({content:"Synthetic quartz observatory old fact",requestId:"old",topic:"wire"});
  await delay(20);
  const correction={content:"Synthetic quartz observatory corrected fact",requestId:"winner",replaces:[seed.id],strict_replaces:true,topic:"wire"};
  const winner=await local.write(correction);
  const before=await local.manage("stats");
  await assert.rejects(local.write({...correction,requestId:"loser",content:"Synthetic stale correction"}),rejected("strict_replacement_conflict","refresh_state"));
  await assert.rejects(local.write({...correction,content:"Synthetic different correction"}),rejected("write_request_key_conflict","inspect_request_key"));
  await assert.rejects(local.write({content:"Synthetic invalid key",requestId:"has space"}),rejected("invalid_write_request_id","correct_input"));
  await assert.rejects(local.write({content:""}),unknown);
  assert.deepEqual(await local.manage("stats"),before);
  await local.close(); local=undefined;
  const base=await start([join(repo,"dist","cli.js"),"serve","--host","127.0.0.1","--port","0","--db",database]);
  const pythonCode=`
import json,sys,uuid
from cortexdb import Client,CortexDBError
v=json.load(sys.stdin)
client=Client(sys.argv[1],timeout=10)
fields={"request_id":"winner", "replaces":[v["seed"]], "strict_replaces":True, "topic":"wire"}
assert client.stats()==v["stats"]
assert client.write("Synthetic quartz observatory corrected fact",**fields)==v["winner"]
def refused(code, status, recovery, call):
    try: call()
    except CortexDBError as exc:
        assert (exc.code,exc.status,exc.outcome,exc.recovery)==(code,status,"rejected",recovery), vars(exc)
    else: raise AssertionError("mutation unexpectedly succeeded")
refused("strict_replacement_conflict",409,"refresh_state",lambda:client.write("Synthetic stale correction",**{**fields,"request_id":"loser"}))
refused("write_request_key_conflict",400,"inspect_request_key",lambda:client.write("Synthetic different correction",**fields))
candidate=client.submit_candidate("Synthetic candidate",str(uuid.uuid4()))
assert client.review_candidate(candidate["id"],"reject")["state"]=="rejected"
refused("candidate_decision_conflict",409,"refresh_state",lambda:client.review_candidate(candidate["id"],"approve"))
assert client.stats()==v["stats"]
print(json.dumps({"candidate":candidate["id"],"replay":True}))
`;
  const python=spawnSync(process.env.PYTHON||"python",["-c",pythonCode,base],{
    cwd:join(repo,"sdk","python"),env:{...env,PYTHONDONTWRITEBYTECODE:"1"},encoding:"utf8",
    input:JSON.stringify({seed:seed.id,winner,stats:before}),timeout:30000,
  });
  if(python.error)throw python.error;
  assert.equal(python.status,0,python.stdout+"\n"+python.stderr);
  const proof=JSON.parse(python.stdout);
  if(legacyRoot){
    const code=`
import json,sys
from cortexdb import Client,CortexDBError
v=json.load(sys.stdin)
client=Client(sys.argv[1],timeout=10)
assert client.write("Synthetic quartz observatory corrected fact",request_id="winner",replaces=[v["seed"]],strict_replaces=True,topic="wire")==v["winner"]
try:
    client.write("Synthetic old Python loser",request_id="old-python-loser",replaces=[v["seed"]],strict_replaces=True,topic="wire")
except CortexDBError as exc:
    assert exc.status==409 and "predecessor already invalidated" in exc.message
else: raise AssertionError("previous Python SDK lost refusal semantics")
assert client.stats()==v["stats"]
`;
    const oldPython=spawnSync(process.env.PYTHON||"python",["-c",code,base],{
      cwd:join(legacyRoot,"sdk","python"),env:{...env,PYTHONDONTWRITEBYTECODE:"1"},encoding:"utf8",
      input:JSON.stringify({seed:seed.id,winner,stats:before}),timeout:30000,
    });
    assert.equal(oldPython.status,0,oldPython.stdout+"\n"+oldPython.stderr);
  }
  await stop();
  const endpoint=await start([join(repo,"dist","mcp","server.js")],{CORTEXDB_HTTP_PORT:"0",CORTEXDB_HTTP_HOST:"127.0.0.1"});
  remote=new CortexClient({url:endpoint,timeoutMs:10000});
  assert.deepEqual(await remote.write(correction),winner);
  await assert.rejects(remote.write({...correction,requestId:"http-loser",content:"Synthetic HTTP stale correction"}),rejected("strict_replacement_conflict","refresh_state"));
  await assert.rejects(remote.reviewCandidate(proof.candidate,"approve"),rejected("candidate_decision_conflict","refresh_state"));
  assert.equal((await remote.reviewCandidate(proof.candidate,"reject")).state,"rejected");
  assert.deepEqual(await remote.manage("stats"),before);
  // Actual stateless MCP revision uses the same handler and rejection envelope.
  const revision="2026-07-28";
  const modern=await fetch(endpoint,{
    method:"POST",
    headers:{"Content-Type":"application/json",Accept:"application/json, text/event-stream",
      "Mcp-Protocol-Version":revision,"Mcp-Method":"tools/call","Mcp-Name":"memory_write"},
    body:JSON.stringify({jsonrpc:"2.0",id:7,method:"tools/call",params:{name:"memory_write",
      arguments:{...correction,requestId:undefined,request_id:"modern-loser",content:"Synthetic modern stale correction"},
      _meta:{"io.modelcontextprotocol/protocolVersion":revision,"io.modelcontextprotocol/clientCapabilities":{},
        "io.modelcontextprotocol/clientInfo":{name:"structured-wire-fixture",version:"1"}}}}),
  });
  assert.equal(modern.status,200);
  const modernWire=await modern.json();
  assert.equal(modernWire.id,7);assert.equal(modernWire.result.isError,true);
  const modernBody=JSON.parse(modernWire.result.content[0].text);
  assert.equal(modernBody.error_info.code,"strict_replacement_conflict");
  assert.deepEqual(modernWire.result.structuredContent,modernBody);
  assert.deepEqual(await remote.manage("stats"),before);
  if(legacyRoot){
    const oldSdk=await import(pathToFileURL(join(legacyRoot,"dist","sdk","client.js")).href);
    legacy=new oldSdk.CortexClient({url:endpoint,timeoutMs:10000});
    assert.deepEqual(await legacy.write(correction),winner);
    await assert.rejects(legacy.write({...correction,requestId:"old-sdk-loser",content:"Synthetic old TS stale correction"}),
      error=>error instanceof oldSdk.ToolError&&/predecessor already invalidated/.test(error.message));
    assert.deepEqual(await legacy.manage("stats"),before);
    await legacy.close();legacy=undefined;
  }
  const found=await remote.search("quartz observatory",{topic:"wire"});
  assert.deepEqual(found.ranked.map(hit=>hit.id),[winner.id]);
  await remote.close(); remote=undefined;
  await stop();
  const integrity=spawnSync(process.execPath,[join(repo,"dist","cli.js"),"db-check","--db",database],{env,cwd:root,encoding:"utf8",timeout:15000});
  assert.equal(integrity.status,0,integrity.stdout+"\n"+integrity.stderr);
  assert.equal(JSON.parse(integrity.stdout).ok,true);
  console.log(JSON.stringify({synthetic:true,compiled:true,transports:["typescript-stdio","python-rest","typescript-mcp-http","stateless-mcp-http-wire"],keyedReplayAfterEachRestart:true,strictConflict:true,keyMismatch:true,invalidKey:true,candidateDecision:true,legacyUnknown:true,newCommitCount:before.commits,dbIntegrity:true,modelCalls:0,previousSdkCompatibilityChecked:!!legacyRoot}));
}finally{
  await legacy?.close().catch(()=>undefined);
  await remote?.close().catch(()=>undefined);
  await local?.close().catch(()=>undefined);
  await stop();
  for(const [key,value] of Object.entries(oldEnv))if(value===undefined)delete process.env[key];else process.env[key]=value;
  rmSync(root,{recursive:true,force:true,maxRetries:5,retryDelay:100});
}
