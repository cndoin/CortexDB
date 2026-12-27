#!/usr/bin/env node
/** LOCAL experiment boundary checks; no real user data, models or external requests. */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, dirname } from "node:path";
const [p] = process.argv.slice(2);
const pkg = resolve(p);
const manifest = JSON.parse(readFileSync(join(pkg,"package.json"),"utf8"));
assert.equal(manifest.private,true);
assert.equal(manifest.name,"@cndoin/cortexdb-agent-local-experiment");
assert.deepEqual(manifest.bin,{"cortexdb-agent-local-experiment":"dist/cli.js"});
assert.equal(manifest.cortexdb_experiment.profile,"agent-only");
const modules=dirname(dirname(pkg));
assert.ok(!existsSync(join(modules,"@cndoin","cortexdb")),"full package unexpectedly installed in the isolated experiment consumer");
if(process.platform!=="win32"){
  assert.ok(existsSync(join(modules,".bin","cortexdb-agent-local-experiment")));
  assert.ok(!existsSync(join(modules,".bin","cortexdb")),"experiment exposed full package bin");
}
const absent=["next","react","react-dom","tailwindcss","@huggingface/transformers","onnxruntime-node","onnxruntime-web","mammoth","pdfjs-dist","parse5","@xmldom/xmldom","typescript"];
for (const dep of absent) assert.ok(!existsSync(join(modules,dep)),dep+" is unexpectedly installed");
assert.ok(existsSync(join(modules,"better-sqlite3")));
assert.ok(existsSync(join(modules,"better-sqlite3-multiple-ciphers")));
assert.ok(existsSync(join(modules,"usearch")));
const root=mkdtempSync(join(tmpdir(),"cortex-headless-boundaries-"));
const home=join(root,"home"); mkdirSync(home); const work=join(root,"work"); mkdirSync(work);
const tmp=join(root,"tmp"); mkdirSync(tmp);
const cli=join(pkg,"dist","cli.js"), server=join(pkg,"dist","mcp","server.js");
const env=Object.fromEntries(Object.entries(process.env).filter(([key])=>/^(PATH|PATHEXT|SYSTEMROOT|COMSPEC|WINDIR|SYSTEMDRIVE|LANG|LC_ALL)$/i.test(key)));
Object.assign(env,{HOME:home,USERPROFILE:home,APPDATA:home,LOCALAPPDATA:home,XDG_CONFIG_HOME:home,
  TMPDIR:tmp,TMP:tmp,TEMP:tmp,NO_COLOR:"1",CORTEXDB_NEURAL:"0",HF_HUB_OFFLINE:"1",TRANSFORMERS_OFFLINE:"1"});
function run(file,args=[],more={}){
  const result=spawnSync(process.execPath,[file,...args],{cwd:work,env:{...env,...more},encoding:"utf8",timeout:15_000});
  if(result.error)throw result.error;
  return result;
}
function refused(file,args,more={}){
  const result=run(file,args,more);
  assert.notEqual(result.status,0,"excluded operation succeeded");
  assert.match(result.stderr,/LOCAL AGENT-ONLY EXPERIMENT/);
  assert.equal(result.stdout,"","excluded command must not return a success payload");
}
let child;
let closed;
try{
  const help=run(cli,["help"]);
  assert.equal(help.status,0);
  assert.match(help.stdout,/LOCAL AGENT-ONLY EXPERIMENT/);
  assert.match(help.stdout,/Inspector, neural embeddings, model tokenizer, rich document capture/);
  const privateDb=join(work,"unexpected.db");
  const doc=join(work,"synthetic.pdf");writeFileSync(doc,"%PDF-synthetic-not-a-real-document\n");
  const modelDir=join(work,"unexpected-model");
  for(const args of [["ui","--db",privateDb],["model-install",modelDir],["capture-file",doc,"--db",privateDb],["capture-ocr",doc,"--db",privateDb],["capture-local-model",doc,"--db",privateDb]]){
    refused(cli,args);
  }
  assert.ok(!existsSync(privateDb)&&!existsSync(modelDir));
  for(const advanced of [{CORTEXDB_NEURAL:"1"},{CORTEXDB_TOKENIZER_PATH:join(work,"missing-model")}]) {
    refused(cli,["mcp","--db",privateDb],advanced);
    refused(cli,["serve","--port","0","--db",privateDb],advanced);
    refused(server,[],{...advanced,CORTEXDB_PATH:privateDb});
    assert.ok(!existsSync(privateDb),"unsupported model feature opened a database");
  }

  // REST smoke uses a genuine installed headless command, only loopback.
  const db=join(work,"rest.db");
  child=spawn(process.execPath,[cli,"serve","--host","127.0.0.1","--port","0","--db",db],{
    cwd:work,env,stdio:["ignore","pipe","pipe"],
  });
  closed=new Promise(resolve=>child.once("close",(code,signal)=>resolve({code,signal})));
  let stdout="",stderr="";
  child.stderr.on("data",c=>{stderr+=c;});
  const base=await new Promise((resolveBase,reject)=>{
    const timer=setTimeout(()=>reject(new Error("REST startup timeout "+stderr)),15_000);
    child.once("error",e=>{clearTimeout(timer);reject(e);});
    child.once("exit",code=>{clearTimeout(timer);reject(new Error("REST exit "+code+" "+stderr));});
    child.stdout.on("data",chunk=>{
      stdout+=chunk;
      const match=stdout.match(/http:\/\/127\.0\.0\.1:\d+/);
      if(match){clearTimeout(timer);resolveBase(match[0]);}
    });
  });
  async function call(route,payload){
    const response=await fetch(base+route,{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify(payload),signal:AbortSignal.timeout(10_000)});
    return {status:response.status,body:await response.json()};
  }
  assert.equal((await fetch(base+"/health",{signal:AbortSignal.timeout(5_000)})).status,200);
  const written=await call("/v1/write",{content:"Synthetic headless memory, region Osaka.",request_id:"headless-once"});
  assert.equal(written.status,200,JSON.stringify(written));
  const current=await call("/v1/search",{query:"synthetic headless memory"});
  assert.equal(current.status,200);
  assert.ok(current.body.result.ranked.some(row=>row.id===written.body.result.id));
  const before=await call("/v1/manage",{op:"stats"});
  const text=join(work,"notes.md");writeFileSync(text,"We decided to use SQLite for the synthetic local fixture.\n");
  const imported=await call("/v1/manage",{op:"import-docs",paths:[text,doc]});
  assert.equal(imported.status,200,JSON.stringify(imported));
  assert.equal(imported.body.result.read,1);
  assert.ok(imported.body.result.skipped.some(row=>row.path.endsWith("synthetic.pdf")&&/not a text format/.test(row.reason)));
  assert.deepEqual(await call("/v1/manage",{op:"stats"}),before,"plain text import must not promote memories");
  child.kill("SIGTERM");
  const exit=await closed;
  child=undefined;
  assert.equal(exit.code,0,"REST server did not close normally");
  assert.equal(run(cli,["db-check","--db",db]).status,0,"headless REST database integrity check failed");

  // A custom profile path must launch the experimental package and exact DB,
  // while machine readiness clearly describes the restricted capability set.
  const custom=join(work,"custom 设置.json");
  writeFileSync(custom,'{"mcpServers":{}}');
  const configArgs=["--target","claude-code","--config",custom,"--db",db,"--core-tools"];
  const installed=run(cli,["install",...configArgs]);
  assert.equal(installed.status,0,installed.stderr);
  assert.match(installed.stdout,/LOCAL AGENT-ONLY EXPERIMENT/);
  const originalConfig=readFileSync(custom,"utf8");
  const entry=JSON.parse(originalConfig).mcpServers.cortexdb;
  assert.equal(entry.command,process.execPath);
  assert.equal(entry.args[0],server);
  assert.equal(entry.env.CORTEXDB_PATH,db);
  assert.ok(!existsSync(join(home,".claude.json")));
  const priorDb=readFileSync(db);
  const expectedFeatures={core_mcp:true,core_rest:true,inspector_ui:false,neural_embeddings:false,model_tokenizer:false,rich_document_capture:false};
  function machine(flags,expected,exit,more={}){
    const result=run(cli,["doctor",...configArgs,...flags,"--json"],more);
    assert.equal(result.status,exit,result.stderr+result.stdout);
    assert.equal(result.stdout.trim().split(/\r?\n/).length,1);
    const report=JSON.parse(result.stdout);
    assert.equal(report.schema_version,1);
    assert.equal(report.status,expected);
    assert.equal(report.exit_code,exit);
    assert.equal(report.scope,"custom");
    assert.equal(report.package_profile,"agent-only-local-experiment");
    assert.deepEqual(report.included_features,expectedFeatures);
    assert.ok(!result.stdout.includes(root),"JSON disclosed custom profile/DB path");
    return report;
  }
  const readyProfile=machine([],"ready",0);
  const discovered=machine(["--probe"],"ready",0);
  assert.deepEqual(discovered.checks.find(row=>row.id==="mcp_probe"),{id:"mcp_probe",status:"ready",reason:"probe_discovered",tool_count:5});
  for(const env of [{CORTEXDB_NEURAL:"1"},{CORTEXDB_TOKENIZER_PATH:join(work,"missing-tokenizer")}]){
    const blocked=machine(["--probe"],"not_ready",1,env);
    assert.deepEqual(blocked.checks.find(row=>row.id==="headless_profile"),{id:"headless_profile",status:"not_ready",reason:"headless_feature_unavailable"});
    assert.deepEqual(blocked.checks.find(row=>row.id==="mcp_probe"),{id:"mcp_probe",status:"not_ready",reason:"probe_prerequisites_not_ready"});
  }
  assert.match(run(cli,["doctor",...configArgs]).stdout,/LOCAL AGENT-ONLY EXPERIMENT/);
  assert.deepEqual(readFileSync(db),priorDb);
  assert.equal(readFileSync(custom,"utf8"),originalConfig);
  console.log(JSON.stringify({experimentPrivate:true,independentPackageAndBin:true,omittedDependencies:absent.length,retainedNativeOptionalPackages:true,
    excludedCliCommands:5,unsupportedNeuralTokenizerPaths:6,noUnexpectedDbOrModel:true,
    restHealth:true,restWriteSearch:true,textImportRead:1,richPdfSkipped:true,importDidNotPromote:true,dbIntegrity:true,customConfigProfile:true,doctorCapabilitiesExplicit:true,doctorProfile:{package_profile:readyProfile.package_profile,included_features:readyProfile.included_features,status:readyProfile.status},doctorUnsupportedModesRefused:true,probeBytesUnchanged:true}));
}finally{
  if(child){child.kill("SIGTERM");await Promise.race([closed,new Promise(r=>setTimeout(r,1000))]);child.kill("SIGKILL");}
  rmSync(root,{recursive:true,force:true,maxRetries:10,retryDelay:200});
}
