import {test} from "node:test";
import assert from "node:assert/strict";
import {existsSync,mkdirSync,mkdtempSync,readFileSync,readdirSync,rmSync,writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {fileURLToPath} from "node:url";
import {handleAgentGroupControl} from "../app/lib/agent-group-control.js";

const TOKEN="ab".repeat(32);
const ORIGIN="http://127.0.0.1:3333";
const cli=fileURLToPath(new URL("../dist/cli.js",import.meta.url));
type Env=Record<string,string|undefined>;
function request(body:unknown,headers:Record<string,string|null>={},url=ORIGIN+"/api/agent-groups",method="POST"){
  const h=new Headers({host:"127.0.0.1:3333",origin:ORIGIN,
    "content-type":"application/json",authorization:"Bearer "+TOKEN,"sec-fetch-site":"same-origin"});
  for(const [key,value] of Object.entries(headers))if(value===null)h.delete(key);else h.set(key,value);
  return new Request(url,{method,headers:h,body:method==="POST"?typeof body==="string"?body:JSON.stringify(body):undefined});
}
function envFor(root:string,exe=cli):Env {
  const env:Env=Object.fromEntries(Object.entries(process.env).filter(([key,value])=>
    value!==undefined&&!key.startsWith("CORTEXDB_")&&!["CLAUDE_CONFIG_DIR","CODEX_HOME","CLINE_MCP_SETTINGS_PATH","COPILOT_HOME","GEMINI_CLI_HOME","QWEN_HOME","KIRO_HOME","XDG_CONFIG_HOME"].includes(key)));
  return {...env,HOME:root,USERPROFILE:root,APPDATA:root,XDG_CONFIG_HOME:join(root,".config"),CLAUDE_CONFIG_DIR:root,
    CODEX_HOME:join(root,".codex"),CORTEXDB_GROUP_MANAGER_TOKEN:TOKEN,
    CORTEXDB_GROUP_MANAGER_CWD:root,CORTEXDB_GROUP_MANAGER_CLI:exe,NO_COLOR:"1"};
}
const plan={schema_version:1,operations:[{action:"join",group:"studio",target:"codex"},{action:"join",group:"studio",target:"claude-code"}]};
async function disposable(fn:(root:string,env:Env)=>Promise<void>){
  const root=mkdtempSync(join(tmpdir(),"cortex-group-api-test-"));
  try{await fn(root,envFor(root));}finally{rmSync(root,{recursive:true,force:true,maxRetries:6,retryDelay:100});}
}
async function response(request:Request,env:Env){
  const result=await handleAgentGroupControl(request,env);
  assert.equal(result.headers.get("cache-control"),"no-store, private");
  const body=await result.json();
  assert.doesNotMatch(JSON.stringify(body),new RegExp(TOKEN));
  return {status:result.status,body};
}
test("default-off, method, bearer, literal same-origin loopback and request type are enforced before any subprocess",async()=>disposable(async(root,env)=>{
  // Existing file gives the capability validator a valid fixed CLI shape,
  // but this sentinel executable must not run on any rejected request.
  const dir=join(root,"dist");mkdirSync(dir);
  const sentinel=join(dir,"cli.js"),ran=join(root,"ran");
  writeFileSync(sentinel,"require('node:fs').writeFileSync("+JSON.stringify(ran)+",'ran')");
  env.CORTEXDB_GROUP_MANAGER_CLI=sentinel;
  for(const [headers,url,method] of [
    [{authorization:null},undefined,undefined],
    [{authorization:null},ORIGIN+"/api/agent-groups?token="+TOKEN,undefined],
    [{},ORIGIN+"/api/agent-groups?token="+TOKEN,undefined],
    [{authorization:"Bearer "+"00".repeat(32)},undefined,undefined],
    [{authorization:"bearer "+TOKEN},undefined,undefined],
    [{origin:null},undefined,undefined], [{origin:"null"},undefined,undefined],
    [{origin:"http://evil.test"},undefined,undefined],
    [{"sec-fetch-site":"cross-site"},undefined,undefined],
    [{"sec-fetch-site":"same-site"},undefined,undefined],
    [{host:"evil.test",origin:"http://evil.test"},"http://evil.test/api/agent-groups",undefined],
    [{host:"localhost:3334",origin:"http://localhost:3334"},undefined,undefined],
    [{host:"localhost:3333",origin:"http://localhost:3333"},"http://evil.test:3333/api/agent-groups",undefined],
    [{host:"evil.test:3333",origin:"http://evil.test:3333","x-forwarded-host":"localhost:3333"},undefined,undefined],
    [{"content-type":"text/plain"},undefined,undefined],
    [{},undefined,"GET"]
  ] as [Record<string,string|null>,string|undefined,string|undefined][]){
    assert.equal((await response(request({action:"status"},headers,url,method),env)).status,403);
  }
  assert.equal((await response(request({action:"status"}),{...env,CORTEXDB_GROUP_MANAGER_TOKEN:undefined})).status,403);
  assert.equal((await response(request({action:"status"}),{...env,CORTEXDB_GROUP_MANAGER_CLI:join(root,"any.js")})).status,403);
  assert.equal(existsSync(ran),false);
}));
test("rejects malformed, duplicate keys, oversized and non-whitelisted plan inputs without writes",async()=>disposable(async(root,env)=>{
  // Use a dummy launcher for invalid-input tests so a subprocess would expose
  // validation regressions without touching any real Agent configuration.
  const dir=join(root,"dist");mkdirSync(dir);const sentinel=join(dir,"cli.js"),ran=join(root,"ran");
  writeFileSync(sentinel,"require('node:fs').writeFileSync("+JSON.stringify(ran)+",'ran')");
  env.CORTEXDB_GROUP_MANAGER_CLI=sentinel;
  const invalid=[
    "{bad json",'{"action":"status","action":"status"}',
    {action:"status",path:"/private"}, {action:"delete"}, {action:"apply",plan,receipt:"short"},
    {action:"preview",plan:{schema_version:1,operations:[]}},
    {action:"preview",plan:{schema_version:1,operations:Array(101).fill(plan.operations[0])}},
    {action:"preview",plan:{schema_version:1,operations:[{action:"join",group:"../other",target:"codex"}]}},
    {action:"preview",plan:{schema_version:1,operations:[{action:"join",group:"studio",target:"codex",command:"oops"}]}},
    {action:"preview",plan:{schema_version:1,operations:[{action:"join",group:"studio",target:"hermes"}]}},
    {action:"preview",plan:{schema_version:1,operations:[plan.operations[0],{...plan.operations[0],action:"leave"}]}},
    {action:"preview",plan:{schema_version:1,operations:[{action:"join",group:"studio",target:"--db"}]}},
  ];
  for(const value of invalid)assert.equal((await response(request(value),env)).status,400);
  assert.equal((await response(request("x".repeat(128*1024+1)),env)).status,413);
  assert.equal((await response(request({action:"status"},{"content-length":String(128*1024+1)}),env)).status,413);
  assert.equal(existsSync(ran),false);
}));
test("direct API controller uses actual compiled CLI in isolated fixture; preview/stale receipt/confirmed apply", {timeout:60000}, async()=>disposable(async(root,env)=>{
  assert.ok(existsSync(cli),"build CLI before integration tests");
  const codexDir=join(root,".codex");mkdirSync(codexDir);
  const codex=join(codexDir,"config.toml"),claude=join(root,".claude.json");
  const c0="# synthetic Codex fixture\n",a0='{"mcpServers":{},"sentinel":"private fixture data"}\n';
  writeFileSync(codex,c0);writeFileSync(claude,a0);
  const status=await response(request({action:"status"}),env);
  assert.equal(status.status,200,JSON.stringify(status.body));
  assert.ok(Array.isArray(status.body.status.groups));
  assert.doesNotMatch(JSON.stringify(status.body),/private fixture data/);
  const pre=await response(request({action:"preview",plan}),env);
  assert.equal(pre.status,200,JSON.stringify(pre.body));
  assert.match(pre.body.receipt,/^[0-9a-f]{64}$/);
  assert.ok(pre.body.output.includes("codex / studio: preview"));
  assert.doesNotMatch(JSON.stringify(pre.body),/config\.toml|\.claude\.json|memory\.db|private fixture data/);
  assert.equal(readFileSync(codex,"utf8"),c0);assert.equal(readFileSync(claude,"utf8"),a0);
  assert.deepEqual(readdirSync(codexDir),["config.toml"]);
  // Editing a single fixture profile invalidates the whole batch receipt.
  writeFileSync(claude,a0+"\n");
  const stale=await response(request({action:"apply",plan,receipt:pre.body.receipt}),env);
  assert.equal(stale.status,409,JSON.stringify(stale.body));
  assert.equal(readFileSync(codex,"utf8"),c0);assert.equal(readFileSync(claude,"utf8"),a0+"\n");
  const second=await response(request({action:"preview",plan}),env);
  assert.equal(second.status,200,JSON.stringify(second.body));
  assert.notEqual(second.body.receipt,pre.body.receipt);
  const apply=await response(request({action:"apply",plan,receipt:second.body.receipt}),env);
  assert.equal(apply.status,200,JSON.stringify(apply.body));
  assert.ok(readFileSync(codex,"utf8").includes("cortexdb-group-studio"));
  assert.ok(readFileSync(claude,"utf8").includes("cortexdb-group-studio"));
  assert.doesNotMatch(JSON.stringify(apply.body),/Backup:|memory\.db|config\.toml|private fixture data/);
  const now=await response(request({action:"status"}),env);
  assert.equal(now.status,200);
  const studio=now.body.status.groups.find((g:{name:string})=>g.name==="studio");
  assert.equal(studio.members.length,2);
  assert.ok(studio.members.every((m:{state:string})=>m.state==="matching"));
}));
test("child process cannot inherit manager capability; status projection strips unknown fields",async()=>disposable(async(root,env)=>{
  const dir=join(root,"dist");mkdirSync(dir);const sentinel=join(dir,"cli.js");
  writeFileSync(sentinel,'if(Object.keys(process.env).some(k=>k.toUpperCase().startsWith("CORTEXDB_GROUP_MANAGER_")))process.exit(2);'+
    'console.log(JSON.stringify({schema_version:1,scope:"resolved_profiles_only",agents:[],groups:[],secret:"discarded"}));');
  env.CORTEXDB_GROUP_MANAGER_CLI=sentinel;
  const result=await response(request({action:"status"}),env);
  assert.equal(result.status,200,JSON.stringify(result.body));
  assert.equal(Object.hasOwn(result.body.status,"secret"),false);
  // Next canonical URL can retain bind IP while browser uses localhost.
  const alias=await response(request({action:"status"},{host:"localhost:3333",origin:"http://localhost:3333"}),env);
  assert.equal(alias.status,200);
}));

test("failing child stdout/stderr and raw paths never appear in API output",async()=>disposable(async(root,env)=>{
  const dir=join(root,"dist");mkdirSync(dir);const sentinel=join(dir,"cli.js");
  writeFileSync(sentinel,"console.error('private-file:/secret/path');console.log('raw config sentinel');process.exitCode=1");
  env.CORTEXDB_GROUP_MANAGER_CLI=sentinel;
  for(const body of [{action:"status"},{action:"preview",plan},{action:"apply",plan,receipt:"00".repeat(32)}]){
    const result=await response(request(body),env);
    assert.notEqual(result.status,200);
    assert.doesNotMatch(JSON.stringify(result.body),/secret\/path|raw config sentinel|private-file/);
  }
}));

test("per-process apply guard prevents duplicate concurrent CLI invocation and releases on success", {timeout:10000},async()=>disposable(async(root,env)=>{
  const dir=join(root,"dist");mkdirSync(dir);const sentinel=join(dir,"cli.js"),marker=join(root,"applied");
  writeFileSync(sentinel,`
    const fs=require("node:fs");
    if(process.argv.includes("--confirm")){
      fs.appendFileSync(${JSON.stringify(marker)},"apply\\n");
      setTimeout(()=>{
        console.log("codex / studio: updated");
        console.log("claude-code / studio: updated");
        console.log("Batch completed 2/2; restart changed Agents, then check status.");
      },450);
    }else if(process.argv.includes("--dry-run")){
      console.log("codex / studio: preview updated");
      console.log("claude-code / studio: preview updated");
      console.log("Preview receipt: "+"00".repeat(32));
    }else console.log(JSON.stringify({schema_version:1,scope:"resolved_profiles_only",agents:[],groups:[]}));
  `);
  env.CORTEXDB_GROUP_MANAGER_CLI=sentinel;
  const body={action:"apply",plan,receipt:"00".repeat(32)};
  assert.equal((await response(request({action:"preview",plan}),env)).status,200);
  const first=handleAgentGroupControl(request(body),env);
  const until=Date.now()+3000;
  while(!existsSync(marker)&&Date.now()<until)await new Promise(resolve=>setTimeout(resolve,10));
  assert.ok(existsSync(marker),"first subprocess started");
  for(const attempt of [body,{action:"status"},{action:"preview",plan},{action:"export",group:"studio",target:"hermes"}]){
    const blocked=await response(request(attempt),env);
    assert.equal(blocked.status,409);
    assert.match(blocked.body.error,/already running/);
  }
  const finished=await first;
  assert.equal(finished.status,200,await finished.text());
  assert.equal(readFileSync(marker,"utf8"),"apply\n");
  assert.equal((await response(request(body),env)).status,409);
  assert.equal(readFileSync(marker,"utf8"),"apply\n");
  assert.equal((await response(request({action:"status"}),env)).status,200);
}));
test("apply guard releases after CLI failure and actual child process timeout", {timeout:10000},async()=>disposable(async(root,env)=>{
  const dir=join(root,"dist");mkdirSync(dir);const sentinel=join(dir,"cli.js");
  const body={action:"apply",plan,receipt:"00".repeat(32)};
  env.CORTEXDB_GROUP_MANAGER_CLI=sentinel;
  const status='console.log(JSON.stringify({schema_version:1,scope:"resolved_profiles_only",agents:[],groups:[]}));';
  const preview='else if(process.argv.includes("--dry-run")){console.log("codex / studio: preview updated");console.log("claude-code / studio: preview updated");console.log("Preview receipt: "+"00".repeat(32));}';
  writeFileSync(sentinel,'if(process.argv.includes("--confirm"))process.exitCode=1;'+preview+'else '+status);
  assert.equal((await response(request({action:"preview",plan}),env)).status,200);
  const failed=await handleAgentGroupControl(request(body),env);
  assert.equal(failed.status,409);
  assert.equal((await response(request({action:"status"}),env)).status,200);
  assert.equal((await response(request(body),env)).status,409);
  writeFileSync(sentinel,'if(process.argv.includes("--confirm"))setTimeout(()=>{},10000);'+preview+'else '+status);
  assert.equal((await response(request({action:"preview",plan}),env)).status,200);
  // The controller's optional internal test timeout is never exposed in the
  // route or request; use a real killed child to exercise its timeout cleanup.
  const timed=await handleAgentGroupControl(request(body),env,200);
  assert.equal(timed.status,504);
  assert.equal((await response(request(body),env)).status,409);
  assert.equal((await response(request({action:"status"}),env)).status,200);
}));

test("session preview ledger rejects missing, cross-token, changed-plan, expired and replayed receipts", {timeout:10000},async()=>disposable(async(root,env)=>{
  const dir=join(root,"dist");mkdirSync(dir);const sentinel=join(dir,"cli.js"),marker=join(root,"invocations");
  const receipt="cd".repeat(32),otherToken="ef".repeat(32);
  writeFileSync(sentinel,`
    if(process.argv.includes("--confirm")){
      require("node:fs").appendFileSync(${JSON.stringify(marker)},"apply\\n");
      console.log("codex / studio: updated");console.log("claude-code / studio: updated");
      console.log("Batch completed 2/2; restart changed Agents, then check status.");
    }else{
      console.log("codex / studio: preview updated");console.log("claude-code / studio: preview updated");
      console.log("Preview receipt: ${receipt}");
    }
  `);
  env.CORTEXDB_GROUP_MANAGER_CLI=sentinel;
  let clock=1000;
  const run=async(body:unknown,useEnv=env,token=TOKEN)=>{
    const result=await handleAgentGroupControl(request(body,{authorization:"Bearer "+token}),useEnv,30000,()=>clock);
    return {code:result.status,body:await result.json()};
  };
  const apply={action:"apply",plan,receipt};
  assert.equal((await run(apply)).code,409);
  assert.equal((await run({action:"preview",plan})).code,200);
  assert.equal((await run(apply,{...env,CORTEXDB_GROUP_MANAGER_TOKEN:otherToken},otherToken)).code,409);
  assert.equal((await run({...apply,plan:{...plan,operations:[...plan.operations].reverse()}})).code,409);
  assert.equal(existsSync(marker),false);
  clock+=10*60*1000; // expires at the exact ten minute boundary
  assert.equal((await run(apply)).code,409);
  assert.equal(existsSync(marker),false);
  assert.equal((await run({action:"preview",plan})).code,200);
  assert.equal((await run(apply)).code,200);
  assert.equal((await run(apply)).code,409);
  assert.equal(readFileSync(marker,"utf8"),"apply\n");
}));

test("preview crossing an apply cannot reinsert the consumed receipt", {timeout:10000},async()=>disposable(async(root,env)=>{
  const dir=join(root,"dist");mkdirSync(dir);const sentinel=join(dir,"cli.js"),marker=join(root,"preview-marker");
  const receipt="ef".repeat(32);
  writeFileSync(sentinel,`
    const fs=require("node:fs");
    if(process.argv.includes("--confirm")){
      console.log("codex / studio: updated");console.log("claude-code / studio: updated");
      console.log("Batch completed 2/2; restart changed Agents, then check status.");
    }else{
      const again=fs.existsSync(${JSON.stringify(marker)});
      fs.appendFileSync(${JSON.stringify(marker)},"preview\\n");
      setTimeout(()=>{
        console.log("codex / studio: preview updated");console.log("claude-code / studio: preview updated");
        console.log("Preview receipt: ${receipt}");
      },again?750:0);
    }
  `);
  env.CORTEXDB_GROUP_MANAGER_CLI=sentinel;
  assert.equal((await response(request({action:"preview",plan}),env)).status,200);
  const crossing=handleAgentGroupControl(request({action:"preview",plan}),env);
  const until=Date.now()+3000;
  while(readFileSync(marker,"utf8")!=="preview\npreview\n"&&Date.now()<until)await new Promise(resolve=>setTimeout(resolve,10));
  assert.equal(readFileSync(marker,"utf8"),"preview\npreview\n");
  assert.equal((await response(request({action:"apply",plan,receipt}),env)).status,200);
  assert.equal((await crossing).status,409);
  assert.equal((await response(request({action:"apply",plan,receipt}),env)).status,409);
}));
test("preview ledger has a bounded capacity and evicts the oldest receipt", {timeout:30000},async()=>disposable(async(root,env)=>{
  const dir=join(root,"dist");mkdirSync(dir);const sentinel=join(dir,"cli.js");
  const token="98".repeat(32);
  env={...env,CORTEXDB_GROUP_MANAGER_TOKEN:token,CORTEXDB_GROUP_MANAGER_CLI:sentinel};
  writeFileSync(sentinel,`
    const fs=require("node:fs"), crypto=require("node:crypto");
    const plan=JSON.parse(fs.readFileSync(process.argv[process.argv.indexOf("--plan")+1],"utf8"));
    const group=plan.operations[0].group;
    if(process.argv.includes("--confirm")){
      console.log("codex / "+group+": updated");console.log("Batch completed 1/1; restart changed Agents, then check status.");
    }else{
      console.log("codex / "+group+": preview updated");
      console.log("Preview receipt: "+crypto.createHash("sha256").update(group).digest("hex"));
    }
  `);
  const plans=Array.from({length:65},(_,i)=>({schema_version:1,operations:[{action:"join",group:"bounded-"+i,target:"codex"}]}));
  let firstReceipt="",lastReceipt="";
  for(let i=0;i<plans.length;i++){
    const p=await response(request({action:"preview",plan:plans[i]},{authorization:"Bearer "+token}),env);
    assert.equal(p.status,200);
    if(i===0)firstReceipt=p.body.receipt;
    if(i===64)lastReceipt=p.body.receipt;
  }
  const first=await response(request({action:"apply",plan:plans[0],receipt:firstReceipt},{authorization:"Bearer "+token}),env);
  assert.equal(first.status,409);
  const last=await response(request({action:"apply",plan:plans[64],receipt:lastReceipt},{authorization:"Bearer "+token}),env);
  assert.equal(last.status,200);
}));

test("authenticated manual exports are generated by compiled CLI without reading or writing native config", {timeout:10000},async()=>disposable(async(root,env)=>{
  assert.ok(existsSync(cli),"build CLI before integration tests");
  // Distinct synthetic private native data must never appear in the generated fragments.
  const hermesDir=join(root,".hermes");mkdirSync(hermesDir);
  const hermes=join(hermesDir,"config.yaml"),dsh=join(root,"dsh.yml");
  const secret="synthetic-private-config-secret";
  const originalHermes="private-config: "+secret+"\n",originalDsh="private-overlay: "+secret+"\n";
  writeFileSync(hermes,originalHermes);writeFileSync(dsh,originalDsh);
  for(const target of ["deepseek-harness","hermes"]){
    const body={action:"export",group:"studio",target};
    assert.equal((await response(request(body,{authorization:null}),env)).status,403);
    const result=await response(request(body),env);
    assert.equal(result.status,200,JSON.stringify(result.body));
    assert.equal(result.body.filename,"cortexdb-group-studio"+(target==="deepseek-harness"?".cordis.yml":"-"+target+".json"));
    assert.doesNotMatch(result.body.content,/synthetic-private-config-secret/);
    const parsed=JSON.parse(result.body.content);
    const entry=target==="deepseek-harness"?parsed[0].insert[0].config:parsed.mcp_servers["cortexdb-group-studio"];
    assert.deepEqual(Object.keys(entry.env).sort(),["CORTEXDB_AGENT_GROUP","CORTEXDB_PATH","CORTEXDB_TOOL_PROFILE"]);
    assert.equal(entry.env.CORTEXDB_PATH,join(root,".cortexdb","shared","studio","memory.db"));
    assert.equal(entry.env.CORTEXDB_AGENT_GROUP,"studio");
    assert.equal(entry.env.CORTEXDB_TOOL_PROFILE,"core");
    assert.equal(readFileSync(hermes,"utf8"),originalHermes);assert.equal(readFileSync(dsh,"utf8"),originalDsh);
    assert.deepEqual(readdirSync(hermesDir),["config.yaml"]);
    assert.equal(existsSync(join(root,".cortexdb")),false);
  }
  for(const bad of [
    {action:"export",group:"studio",target:"codex"},
    {action:"export",group:"../private",target:"hermes"},
    {action:"export",group:"studio",target:"dsh"},
    {action:"export",group:"studio",target:"hermes",path:hermes},
  ])assert.equal((await response(request(bad),env)).status,400);
}));
test("manual export rejects unexpected successful CLI output, invalid JSON, extra secrets and oversized data",async()=>disposable(async(root,env)=>{
  const dir=join(root,"dist");mkdirSync(dir);const sentinel=join(dir,"cli.js");
  env.CORTEXDB_GROUP_MANAGER_CLI=sentinel;
  const body={action:"export",group:"studio",target:"hermes"};
  for(const source of [
    "console.log('unstructured output')",
    "console.log(JSON.stringify({mcp_servers:{'cortexdb-group-studio':{command:'unexpected',env:{SECRET:'raw-secret'}}}}))",
    "console.log('x'.repeat(65537))",
  ]){
    writeFileSync(sentinel,source);
    const result=await response(request(body),env);
    assert.notEqual(result.status,200);
    assert.doesNotMatch(JSON.stringify(result.body),/raw-secret|unstructured output|unexpected/);
  }
}));

test("manual API supports every currently whitelisted canonical export target", {timeout:15000},async()=>disposable(async(root,env)=>{
  const {memoryManual}=await import("../app/memory-group-model.js");
  for(const target of memoryManual){
    const result=await response(request({action:"export",group:"studio",target}),env);
    assert.equal(result.status,200,target+": "+JSON.stringify(result.body));
    assert.equal(result.body.filename,"cortexdb-group-studio"+(target==="deepseek-harness"?".cordis.yml":"-"+target+".json"));
    assert.ok(JSON.parse(result.body.content));
    assert.equal(existsSync(join(root,".cortexdb")),false);
  }
  assert.deepEqual(readdirSync(root),[]);
}));

test("reader previews bind access, export preserves the role, and probing requires an existing exact store", {skip:!existsSync(cli)}, async()=>disposable(async(root,env)=>{
  mkdirSync(join(root,".codex"));
  writeFileSync(join(root,".codex","config.toml"),"# existing\n");
  const target="codex",group="audit";
  const reader={schema_version:1,operations:[{action:"join",target,group,access:"read-only"}]};
  const check=(body:unknown)=>response(request(body),env);
  for(const op of [{action:"leave",access:"read-only"},{action:"join",access:"owner"},{action:"join",access:null}]){
    assert.equal((await check({action:"preview",plan:{schema_version:1,operations:[{...op,target,group}]}})).status,400);
  }
  const preview=await check({action:"preview",plan:reader});
  assert.equal(preview.status,200);
  const receipt=preview.body.receipt;
  const writer={schema_version:1,operations:[{action:"join",target,group,access:"read-write"}]};
  assert.equal((await check({action:"apply",plan:writer,receipt})).status,409);
  assert.equal((await check({action:"apply",plan:reader,receipt})).status,200);
  const status=await check({action:"status"});
  assert.deepEqual(status.body.status.groups[0].members,[{agent:target,state:"matching",access:"read-only"}]);
  const exported=await check({action:"export",group,target:"deepseek-harness",access:"read-only"});
  assert.equal(exported.status,200);
  assert.equal(JSON.parse(exported.body.content)[0].insert[0].config.env.CORTEXDB_READ_ONLY,"1");
  const probe={action:"probe",target,group};
  assert.equal((await check({...probe,target:"hermes"})).status,400);
  assert.equal((await check({...probe,path:"."})).status,400);
  assert.equal((await check(probe)).status,409);
  const dbPath=join(root,".cortexdb","shared",group,"memory.db");
  assert.ok(!existsSync(dbPath));
  const {MemoryService}=await import("../src/storage/service.js");
  new MemoryService({dbPath}).close();
  const before=readFileSync(dbPath);
  assert.deepEqual((await check(probe)).body,{ok:true,tools:5});
  assert.deepEqual(readFileSync(dbPath),before);
}));
