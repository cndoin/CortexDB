/** Exercise a CLI-installed Codex profile using its real App Server, no model turn. */
import assert from "node:assert/strict";
import {spawn,spawnSync} from "node:child_process";
import {once} from "node:events";
import {createServer} from "node:http";
import {createInterface} from "node:readline";
import {existsSync,mkdirSync,mkdtempSync,readFileSync,writeFileSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {fileURLToPath} from "node:url";
const cli=fileURLToPath(new URL("../dist/cli.js",import.meta.url));
assert.ok(existsSync(cli),"Build the CLI before this optional native smoke");
const codex=process.argv[2]||"codex";
const root=mkdtempSync(join(tmpdir(),"cortex-native-codex-memory-"));
const profile=join(root,"profile"), work=join(root,"work"),db=join(root,"memory.db");
mkdirSync(profile);mkdirSync(work);
const configPath=join(profile,"config.toml");
const env=Object.fromEntries(Object.entries(process.env).filter(([key])=>
  /^(PATH|PATHEXT|SYSTEMROOT|COMSPEC|WINDIR|SYSTEMDRIVE|LANG|LC_ALL|TMPDIR|TEMP|TMP)$/i.test(key)));
Object.assign(env,{HOME:root,USERPROFILE:root,CODEX_HOME:profile,APPDATA:root,LOCALAPPDATA:root,
  XDG_RUNTIME_DIR:root,NO_PROXY:"127.0.0.1,localhost",NO_COLOR:"1"});
let providerCalls=0;
// A loopback endpoint guards against any accidental model invocation. No credentials
// are inherited, and the only provider configured in the disposable test is this endpoint.
const endpoint=createServer((req,res)=>{providerCalls++;req.resume();res.writeHead(503);res.end("unexpected model request");});
try {
  endpoint.listen(0,"127.0.0.1");
  await once(endpoint,"listening");
  const base=`http://127.0.0.1:${endpoint.address().port}/v1`;
  const source=[
    'model = "gpt-5.4"', 'model_provider = "fixture"',
    'project_root_markers = [', '  ".git",', ']',
    '[analytics]', 'enabled = false',
    '[model_providers.fixture]', 'name = "Local fixture"', `base_url = ${JSON.stringify(base)}`,
    'wire_api = "responses"','requires_openai_auth = false',
    `[projects.${JSON.stringify(work)}]`, 'trust_level = "untrusted"', '',
  ].join("\n");
  writeFileSync(configPath,source);
  function run(executable,args){const r=spawnSync(executable,args,{cwd:work,env,encoding:"utf8",timeout:20000});
    assert.equal(r.status,0,`Failed: ${args[0]}`);return r.stdout;}
  const version=run(codex,["--version"]).trim();
  run(process.execPath,[cli,"install","--target","codex","--db",db,"--core-tools"]);
  const installed=readFileSync(configPath,"utf8");
  assert.ok(installed.startsWith(source));assert.ok(!existsSync(db));
  const native=JSON.parse(run(codex,["mcp","get","cortexdb","--json"]));
  assert.equal(native.transport.env.CORTEXDB_PATH,db);
  const tools=["memory_write","memory_search","memory_context","memory_history","memory_manage","memory_link","memory_feedback","memory_verify"];
  let invocations=0;
  async function client(job){
    const child=spawn(codex,["app-server","--listen","stdio://"],{cwd:work,env,stdio:["pipe","pipe","pipe"]});
    child.stderr.resume();child.stdin.on("error",()=>{});
    let id=0; const pending=new Map();let failure;
    const exited=once(child,"exit");
    function failAll(error){failure=error;for(const callback of pending.values())callback(error);pending.clear();}
    child.once("error",failAll);child.once("exit",()=>failAll(new Error("native Codex exited")));
    const lines=createInterface({input:child.stdout});
    lines.on("line",line=>{try{const msg=JSON.parse(line);const callback=pending.get(msg.id);
      if(callback&&(msg.result!==undefined||msg.error))callback(msg.error?new Error(`native RPC ${msg.error.code}`):null,msg.result);
    }catch(error){failAll(error);}});
    function rpc(method,params){return new Promise((resolve,reject)=>{
      if(failure){reject(failure);return;}
      const request=++id;const timer=setTimeout(()=>{pending.delete(request);reject(new Error(`Timeout ${method}`));},20000);
      pending.set(request,(error,result)=>{clearTimeout(timer);pending.delete(request);error?reject(error):resolve(result);});
      child.stdin.write(JSON.stringify({id:request,method,params})+"\n");
    });}
    try{
      await rpc("initialize",{clientInfo:{name:"CortexDB fixture",version:"1.0.0"},capabilities:{experimentalApi:true}});
      child.stdin.write(JSON.stringify({method:"initialized"})+"\n");
      // No per-thread MCP overrides: load the file written by CortexDB's installer.
      const start=await rpc("thread/start",{cwd:work,ephemeral:true,environments:[],modelProvider:"fixture",model:"gpt-5.4",sandbox:"read-only",approvalPolicy:"never"});
      const threadId=start.thread.id;
      const listed=await rpc("mcpServerStatus/list",{threadId,serverName:"cortexdb",detail:"toolsAndAuthOnly"});
      const server=listed.data.find(value=>value.name==="cortexdb");
      assert.ok(server);assert.deepEqual(Object.keys(server.tools).sort(),[...tools].sort());
      const call=async(tool,args)=>{invocations++;const response=await rpc("mcpServer/tool/call",{threadId,server:"cortexdb",tool,arguments:args});
        assert.ok(!response.isError,`${tool} failed`);
        return response.structuredContent??JSON.parse(response.content.find(value=>value.type==="text").text);};
      await job(call);
    }finally{
      lines.close();child.stdin.end();
      await Promise.race([exited,new Promise(resolve=>setTimeout(resolve,1200))]);
      if(child.exitCode===null)child.kill();
      await Promise.race([exited,new Promise(resolve=>setTimeout(resolve,1200))]);
    }
  }
  const topic="synthetic-codex-release-validation",query="cobalt fixture export preset";
  const first={content:"Synthetic cobalt fixture export preset Alpha.",topic,valid_from:"2020-01-01T00:00:00Z",request_id:"codex-fixture-alpha"};
  let seed,corrected,correction;
  await client(async call=>{
    seed=await call("memory_write",first);assert.ok(seed.id&&seed.commit);
    correction={content:"Synthetic cobalt fixture export preset Beta.",topic,valid_from:"2021-01-01T00:00:00Z",request_id:"codex-fixture-beta",strict_replaces:true,replaces:[seed.id]};
    corrected=await call("memory_write",correction);assert.ok(corrected.id&&corrected.commit&&seed.id!==corrected.id);
  });
  assert.ok(existsSync(db));
  await client(async call=>{
    assert.deepEqual(await call("memory_write",correction),corrected,"same request must replay original receipt after restart");
    const now=await call("memory_search",{topic,query});
    assert.ok(now.ranked.some(row=>row.id===corrected.id&&row.content===correction.content));
    assert.ok(!now.ranked.some(row=>row.id===seed.id));
    const past=await call("memory_search",{topic,query,as_of:"2020-06-01T00:00:00Z"});
    assert.ok(past.ranked.some(row=>row.id===seed.id&&row.content===first.content));
    assert.ok(!past.ranked.some(row=>row.id===corrected.id));
    const history=await call("memory_history",{id:seed.id,follow_replacements:true});
    const serialized=JSON.stringify(history);assert.ok(serialized.includes(seed.id)&&serialized.includes(corrected.id));
    const ledger=await call("memory_history",{commits:true});assert.equal(ledger.commits.length,2);
  });
  assert.equal(readFileSync(configPath,"utf8"),installed);
  assert.equal(providerCalls,0,"native MCP fixture called the model provider");
  const report=JSON.parse(run(process.execPath,[cli,"db-check","--db",db,"--json"]));
  console.log(JSON.stringify({clientVersion:version,tools:tools.length,invocations,clientProcesses:2,correctionRestart:true,asOf:true,history:true,exactRetry:true,configPreserved:true,providerCalls,integrity:report}));
}finally{
  endpoint.close();endpoint.closeAllConnections();rmSync(root,{recursive:true,force:true});
}
