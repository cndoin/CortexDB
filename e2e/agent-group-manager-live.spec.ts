import {test,expect,type Page} from "@playwright/test";
import {spawn,type ChildProcess,type SpawnOptions} from "node:child_process";
import {once} from "node:events";
import {createServer,request as httpRequest} from "node:http";
import {createHash,randomBytes} from "node:crypto";
import {mkdtemp,mkdir,readFile,readdir,rm,writeFile} from "node:fs/promises";
import {existsSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {fileURLToPath} from "node:url";

const project=fileURLToPath(new URL("..",import.meta.url));
const cli=join(project,"dist","cli.js");
const nextBin=join(project,"node_modules","next","dist","bin","next");
const pause=(ms:number)=>new Promise(resolve=>setTimeout(resolve,ms));
const C0="# synthetic Codex fixture, preserve me\n";
const A0='{"mcpServers":{},"sentinel":"synthetic Claude fixture"}\n';
async function freePort(){
  const socket=createServer();
  socket.listen(0,"127.0.0.1");
  await once(socket,"listening");
  const address=socket.address();
  if(!address||typeof address==="string"){socket.close();throw new Error("Unable to allocate fixture port");}
  const port=address.port;
  socket.close();
  await once(socket,"close");
  return port;
}
async function terminate(child:ChildProcess){
  if(child.exitCode!==null||child.signalCode!==null)return;
  const exited=once(child,"exit").catch(()=>undefined);
  child.kill("SIGTERM");
  await Promise.race([exited,pause(2000)]);
  if(child.exitCode===null&&child.signalCode===null){child.kill("SIGKILL");await Promise.race([exited,pause(2000)]);}
}
type Reply={status:number;body:Record<string,any>};
async function post(port:number,token:string,body:unknown,hostname="127.0.0.1",override:Record<string,string>={}):Promise<Reply>{
  return new Promise((resolve,reject)=>{
    const payload=JSON.stringify(body);
    const req=httpRequest({hostname:"127.0.0.1",port,path:"/api/agent-groups",method:"POST",headers:{
      Host:`${hostname}:${port}`,Origin:`http://${hostname}:${port}`,Authorization:`Bearer ${token}`,
      "Content-Type":"application/json","Content-Length":Buffer.byteLength(payload),"Sec-Fetch-Site":"same-origin",...override,
    }},response=>{
      let raw="";
      response.setEncoding("utf8");
      response.on("data",part=>raw+=part);
      response.on("end",()=>{try{resolve({status:response.statusCode??0,body:JSON.parse(raw)});}catch{reject(new Error("Expected JSON response from production manager"));}});
      response.on("error",reject);
    });
    req.setTimeout(15_000,()=>req.destroy(new Error("Manager request timed out")));
    req.on("error",reject);
    req.end(payload);
  });
}
async function start(root:string,enabled:boolean){
  const port=await freePort(),token=randomBytes(32).toString("hex");
  // Never inherit a real user's profile, memory store, API capability or
  // alternate Node hook into this independent production-server fixture.
  const env=Object.fromEntries(Object.entries(process.env).filter(([key,value])=>
    value!==undefined&&!key.toUpperCase().startsWith("CORTEXDB_")&&
    !["NODE_OPTIONS","NODE_PATH","HOME","USERPROFILE","APPDATA","LOCALAPPDATA","XDG_CONFIG_HOME","CLAUDE_CONFIG_DIR","CODEX_HOME","CLINE_MCP_SETTINGS_PATH","CLINE_DIR","COPILOT_HOME","GEMINI_CLI_HOME","QWEN_HOME","KIRO_HOME","DSH_HOME","DSH_CONFIG_PATH","HERMES_HOME","HERMES_CONFIG_PATH"].includes(key.toUpperCase()))) as NodeJS.ProcessEnv;
  Object.assign(env,{HOME:root,USERPROFILE:root,APPDATA:root,LOCALAPPDATA:root,XDG_CONFIG_HOME:join(root,".config"),
    CLAUDE_CONFIG_DIR:root,CODEX_HOME:join(root,".codex"),CORTEXDB_PATH:join(root,"inspector.db"),
    CORTEXDB_NEURAL:"0",NEXT_TELEMETRY_DISABLED:"1",NO_COLOR:"1",NODE_ENV:"production"});
  if(enabled)Object.assign(env,{CORTEXDB_GROUP_MANAGER_TOKEN:token,CORTEXDB_GROUP_MANAGER_CWD:root,CORTEXDB_GROUP_MANAGER_CLI:cli});
  const child:ChildProcess=spawn(process.execPath,[nextBin,"start","-H","127.0.0.1","-p",String(port)],{cwd:project,env,stdio:["ignore","pipe","pipe"]} as SpawnOptions);
  let logs="";
  for(const stream of [child.stdout,child.stderr])stream?.on("data",(part:Buffer|string)=>{logs=(logs+part.toString()).slice(-8000);});
  let ready=false;
  try{
    for(let i=0;i<100;i++){
      if(child.exitCode!==null||child.signalCode!==null)throw new Error("Production server exited before readiness");
      try{const response=await post(port,token,{action:"status"});if(response.status===(enabled?200:403)){ready=true;break;}}
      catch{/* startup connection refusal is expected */}
      await pause(150);
    }
    if(!ready)throw new Error("Production manager did not become ready");
  }catch(e){await terminate(child);throw new Error(String(e)+"; "+logs.replaceAll(token,"[redacted]"));}
  return {port,token,child};
}
async function fixtureFingerprint(root:string,relative=""):Promise<string[]>{
  const entries=await readdir(join(root,relative),{withFileTypes:true});
  const result:string[]=[];
  for(const entry of entries.sort((a,b)=>a.name.localeCompare(b.name))){
    const path=join(relative,entry.name);
    if(entry.isDirectory()){
      result.push(path+"/",...await fixtureFingerprint(root,path));
    }else if(entry.isFile()){
      result.push(path+":"+createHash("sha256").update(await readFile(join(root,path))).digest("hex"));
    }else throw new Error("Unexpected non-regular fixture entry: "+path);
  }
  return result;
}
function expectedLauncher(root:string,group:string){
  return {command:process.execPath,args:[join(project,"dist","mcp","server.js")],env:{
    CORTEXDB_PATH:join(root,".cortexdb","shared",group,"memory.db"),
    CORTEXDB_TOOL_PROFILE:"core",CORTEXDB_AGENT_GROUP:group,
  }};
}
function checkExport(fragment:string,root:string,group:string,target:"deepseek-harness"|"hermes",token:string){
  const name="cortexdb-group-"+group,launcher=expectedLauncher(root,group);
  expect(fragment).not.toContain(token);
  expect(fragment).not.toContain("CORTEXDB_GROUP_MANAGER");
  if(target==="deepseek-harness"){
    expect(JSON.parse(fragment)).toEqual([{insert:[{
      id:"memory-"+name,name:"@deepseek-ai/dsh-mcp-client",
      config:{serverName:name,transport:"stdio",...launcher,cwd:join(project,"dist","mcp"),expandTemplates:false},
    }]}]);
  }else expect(JSON.parse(fragment)).toEqual({mcp_servers:{[name]:launcher}});
}
async function openPlanner(page:Page,port:number){
  await page.goto(`http://127.0.0.1:${port}/`);
  await page.getByTestId("tab-management").click();
  await page.getByTestId("management-memory-scope").click();
  return (await page.locator("html").getAttribute("lang"))==="zh-CN";
}
test("production Agent group management rejects other origins, requires session preview, and applies native config from real browser",async({page})=>{
  test.setTimeout(120_000);
  expect(existsSync(cli),"build compiled CLI before live manager E2E").toBe(true);
  expect(existsSync(join(project,".next","BUILD_ID")),"build production Inspector before E2E").toBe(true);
  const root=await mkdtemp(join(tmpdir(),"cortex-live-manager-e2e-"));
  const codex=join(root,".codex","config.toml"),claude=join(root,".claude.json");
  await mkdir(join(root,".codex"));await writeFile(codex,C0);await writeFile(claude,A0);
  let child:ChildProcess|undefined;
  try{
    const disabled=await start(root,false);child=disabled.child;
    const denied=await post(disabled.port,disabled.token,{action:"status"});
    expect(denied.status).toBe(403);
    expect(denied.body.ok).toBe(false);
    expect(denied.body.error).toMatch(/not enabled/);
    expect(await readFile(codex,"utf8")).toBe(C0);
    await terminate(disabled.child);child=undefined;
    const {port,token,child:running}=await start(root,true);child=running;
    for(const hostname of ["localhost","127.0.0.1"]){
      const valid=await post(port,token,{action:"status"},hostname);
      expect(valid.status,hostname).toBe(200);
      expect(valid.body.ok).toBe(true);
      expect(valid.body.status.scope).toBe("resolved_profiles_only");
      expect(JSON.stringify(valid.body)).not.toContain(token);
      expect(JSON.stringify(valid.body)).not.toContain(root);
    }
    for(const invalid of [
      await post(port,"00".repeat(32),{action:"status"}),
      await post(port,token,{action:"status"},"evil.test"),
      await post(port,token,{action:"status"},"127.0.0.1",{Origin:"https://evil.test"}),
      await post(port,token,{action:"status"},"127.0.0.1",{"Sec-Fetch-Site":"cross-site"}),
    ])expect(invalid.status).toBe(403);
    // Manual exports must never modify an existing host configuration or create
    // any database. Snapshot the entire disposable home before and after.
    const dsh=join(root,".dsh"),hermes=join(root,".hermes");
    await mkdir(dsh);await mkdir(hermes);
    await writeFile(join(dsh,"config.yml"),"# standalone synthetic DSH fixture\n");
    await writeFile(join(hermes,"config.yaml"),"# standalone synthetic Hermes fixture\n");
    const beforeExport=await fixtureFingerprint(root);
    for(const target of ["deepseek-harness","hermes"] as const){
      const fragment=await post(port,token,{action:"export",group:"exportonly",target});
      expect(fragment.status,target).toBe(200);
      expect(fragment.body.ok).toBe(true);
      expect(fragment.body.filename).toBe(target==="deepseek-harness"
        ?"cortexdb-group-exportonly.cordis.yml":"cortexdb-group-exportonly-hermes.json");
      expect(typeof fragment.body.content).toBe("string");
      checkExport(fragment.body.content,root,"exportonly",target,token);
    }
    expect((await post(port,"00".repeat(32),{action:"export",group:"exportonly",target:"hermes"})).status).toBe(403);
    expect(await fixtureFingerprint(root)).toEqual(beforeExport);
    expect(existsSync(join(root,".cortexdb","shared","exportonly"))).toBe(false);
    const plan={schema_version:1,operations:[{action:"join",group:"httpfixture",target:"codex"}]};
    const pre=await post(port,token,{action:"preview",plan});
    expect(pre.status).toBe(200);expect(pre.body.receipt).toMatch(/^[0-9a-f]{64}$/);
    expect(await readFile(codex,"utf8")).toBe(C0);
    expect(await readFile(claude,"utf8")).toBe(A0);
    expect(await readdir(join(root,".codex"))).toEqual(["config.toml"]);
    const wrongPlan={schema_version:1,operations:[{action:"join",group:"wrong",target:"codex"}]};
    expect((await post(port,token,{action:"apply",plan:wrongPlan,receipt:pre.body.receipt})).status).toBe(409);
    const competing=await Promise.all([
      post(port,token,{action:"apply",plan,receipt:pre.body.receipt}),
      post(port,token,{action:"apply",plan,receipt:pre.body.receipt}),
    ]);
    expect(competing.map(result=>result.status).sort()).toEqual([200,409]);
    expect(await readFile(codex,"utf8")).toContain("cortexdb-group-httpfixture");
    const state=await post(port,token,{action:"status"});
    expect(state.body.status.groups.find((g:any)=>g.name==="httpfixture")?.members).toEqual([{agent:"codex",state:"matching"}]);
    const replay=await post(port,token,{action:"apply",plan,receipt:pre.body.receipt});
    expect(replay.status).toBe(409);
    // Even when a batch is a true no-op (config fingerprint unchanged),
    // a consumed browser preview must not authorize another apply.
    const noopPreview=await post(port,token,{action:"preview",plan});
    expect(noopPreview.status).toBe(200);
    expect(noopPreview.body.output).toContain("unchanged");
    expect((await post(port,token,{action:"apply",plan,receipt:noopPreview.body.receipt})).status).toBe(200);
    expect((await post(port,token,{action:"apply",plan,receipt:noopPreview.body.receipt})).status).toBe(409);
    const stalePlan={schema_version:1,operations:[{action:"join",group:"stale",target:"claude-code"}]};
    const stalePreview=await post(port,token,{action:"preview",plan:stalePlan});
    expect(stalePreview.status).toBe(200);
    await writeFile(claude,A0+"\n");
    expect((await post(port,token,{action:"apply",plan:stalePlan,receipt:stalePreview.body.receipt})).status).toBe(409);
    expect(await readFile(claude,"utf8")).toBe(A0+"\n");
    // No page.route mock: actual Chromium fetch hits the separate live Next process
    // and native CLI. Existing HTTP fixture is independent from this new group.
    const zh=await openPlanner(page,port);
    await page.getByRole("radio",{name:zh?/共享组/:/Shared groups/}).check();
    await page.getByTestId("memory-group-name").fill("browser");
    await page.getByRole("button",{name:zh?"添加组草稿":"Add group draft",exact:true}).click();
    await page.getByRole("combobox",{name:zh?"browser Codex 操作":"browser Codex action",exact:true}).selectOption("join");
    await page.getByRole("combobox",{name:zh?"browser Claude Code 操作":"browser Claude Code action",exact:true}).selectOption("join");
    const manager=page.getByTestId("memory-local-manager");
    await manager.getByTestId("memory-local-token").fill(token);
    await manager.getByRole("button",{name:zh?"连接并读取状态":"Connect and read status",exact:true}).click();
    await expect(manager.getByTestId("memory-local-connected")).toBeVisible();
    await expect(manager.getByTestId("memory-local-apply")).toBeDisabled();
    await manager.getByTestId("memory-local-preview").click();
    await expect(manager.getByTestId("memory-local-confirm")).toBeVisible();
    expect(await readFile(claude,"utf8")).toBe(A0+"\n");
    await manager.getByTestId("memory-local-confirm").check();
    await manager.getByTestId("memory-local-apply").click();
    await expect(manager.getByTestId("memory-local-notice")).toContainText(zh?"应用已完成":"Apply completed");
    expect(await readFile(codex,"utf8")).toContain("cortexdb-group-browser");
    expect(await readFile(claude,"utf8")).toContain("cortexdb-group-browser");
    const refreshed=await post(port,token,{action:"status"});
    expect(refreshed.body.status.groups.find((g:any)=>g.name==="browser")?.members).toEqual([
      {agent:"claude-code",state:"matching"},{agent:"codex",state:"matching"},
    ]);
    // Real browser download exercises the integration with the actual API,
    // independent from native apply. Validate the bytes of the browser artifact.
    await page.getByRole("combobox",{name:zh?"browser DeepSeek Harness 操作":"browser DeepSeek Harness action",exact:true}).selectOption("join");
    const groupDb=join(root,".cortexdb","shared","browser","memory.db");
    const beforeDownload=await fixtureFingerprint(root);
    const downloadPromise=page.waitForEvent("download");
    await page.getByTestId("memory-export-browser-deepseek-harness").click();
    const downloaded=await downloadPromise;
    expect(downloaded.suggestedFilename()).toBe("cortexdb-group-browser.cordis.yml");
    const artifact=await downloaded.path();
    expect(artifact).not.toBeNull();
    checkExport(await readFile(artifact!,"utf8"),root,"browser","deepseek-harness",token);
    await expect(manager.getByTestId("memory-local-notice")).toContainText(zh?"尚未写入宿主配置":"Host configuration is unchanged");
    expect(await fixtureFingerprint(root)).toEqual(beforeDownload);
    expect(existsSync(groupDb)).toBe(false);
    expect(await page.evaluate(()=>JSON.stringify(localStorage))).not.toContain(token);
    expect(page.url()).not.toContain(token);
  }finally{
    await page.close().catch(()=>{});
    if(child)await terminate(child);
    await rm(root,{recursive:true,force:true,maxRetries:6,retryDelay:100});
  }
});
