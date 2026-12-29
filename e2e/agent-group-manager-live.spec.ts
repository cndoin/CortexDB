import {test,expect,type Page} from "@playwright/test";
import type {ChildProcess} from "node:child_process";
import {createHash} from "node:crypto";
import {project,cli,start,terminate,post} from "./manager-fixture";
import {mkdtemp,mkdir,readFile,readdir,rm,writeFile} from "node:fs/promises";
import {existsSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";

const C0="# synthetic Codex fixture, preserve me\n";
const A0='{"mcpServers":{},"sentinel":"synthetic Claude fixture"}\n';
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
    // The previous batch was verified and cleared. Downgrade only Claude,
    // keep the manual export, then probe the actual initialized MCP server.
    const claudeChoice=page.getByRole("combobox",{name:zh?"browser Claude Code 操作":"browser Claude Code action",exact:true});
    await expect(claudeChoice).toHaveValue("none");
    await claudeChoice.selectOption("reader");
    await expect(page.getByTestId("memory-reader-wait")).toBeVisible();
    await manager.getByTestId("memory-local-preview").click();
    await manager.getByTestId("memory-local-confirm").check();
    await manager.getByTestId("memory-local-apply").click();
    await expect(manager.getByTestId("memory-local-notice")).toContainText("1/1");
    await expect(claudeChoice).toHaveValue("none");
    await expect(page.getByTestId("memory-export-browser-deepseek-harness")).toBeVisible();
    expect(JSON.parse(await readFile(claude,"utf8")).mcpServers["cortexdb-group-browser"].env.CORTEXDB_READ_ONLY).toBe("1");
    expect(existsSync(groupDb)).toBe(false);
    const {MemoryService}=await import("../src/storage/service.js");
    new MemoryService({dbPath:groupDb}).close();
    await manager.getByRole("button",{name:zh?"刷新本机状态":"Refresh local status"}).click();
    await manager.getByTestId("memory-probe-target").selectOption("browser:claude-code");
    await manager.getByTestId("memory-live-probe").click();
    await expect(manager.getByTestId("memory-probe-result")).toContainText(zh?"5 个只读工具":"5 read-only tools");
    await claudeChoice.selectOption("writer");
    await manager.getByTestId("memory-local-preview").click();
    await manager.getByTestId("memory-local-confirm").check();
    await manager.getByTestId("memory-local-apply").click();
    await expect(manager.getByTestId("memory-local-notice")).toContainText("1/1");
    expect(JSON.parse(await readFile(claude,"utf8")).mcpServers["cortexdb-group-browser"].env.CORTEXDB_READ_ONLY).toBeUndefined();
    expect(await page.evaluate(()=>JSON.stringify(localStorage))).not.toContain(token);
    expect(page.url()).not.toContain(token);
  }finally{
    await page.close().catch(()=>{});
    if(child)await terminate(child);
    await rm(root,{recursive:true,force:true,maxRetries:6,retryDelay:100});
  }
});
