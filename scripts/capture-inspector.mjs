// Capture the release UI from a fresh, isolated, synthetic Inspector database.
// After npm run build, use node scripts/capture-inspector.mjs. Pass --preview
// to keep review captures in out/ instead of replacing the docs gallery.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as pause } from "node:timers/promises";
import { chromium } from "playwright";
import { writeGallery } from "./gallery-manifest.mjs";

const root = fileURLToPath(new URL("../",import.meta.url));
const preview = process.argv.includes("--preview");
const output = join(root,preview ? "out/inspector" : "docs/images/inspector");
mkdirSync(output,{recursive:true});
const scratch=mkdtempSync(join(tmpdir(),"cortexdb-shots-"));
const env=Object.fromEntries(Object.entries(process.env).filter(([k])=>!/^CORTEXDB_/i.test(k)));
Object.assign(env,{HOME:scratch,USERPROFILE:scratch,APPDATA:scratch,LOCALAPPDATA:scratch,
  CORTEXDB_DEMO:"1", CORTEXDB_DEMO_PATH:join(scratch,"demo.db"),CORTEXDB_NEURAL:"0",
  NODE_ENV:"production",NEXT_TELEMETRY_DISABLED:"1"});
const server=createServer().listen(0,"127.0.0.1");
await once(server,"listening");
const {port}=server.address();
server.close();
await once(server,"close");
const child=spawn(process.execPath,[join(root,"node_modules/next/dist/bin/next"),"start","-H","127.0.0.1","-p",String(port)],
  {cwd:root,env,stdio:"ignore",windowsHide:true});
const url="http://127.0.0.1:"+port;
let browser;
try {
  for(let i=0;i<100;i++){
    assert.equal(child.exitCode,null,"isolated server exited");
    try{if((await fetch(url)).ok)break;}catch{}
    await pause(120);
  }
  assert.equal((await (await fetch(url+"/api/graph?focus=mem_timeout_4")).json()).center.id,"mem_timeout_4");
  browser=await chromium.launch({headless:true});
  const errors=[];
  const page=await browser.newPage({viewport:{width:1440,height:960},locale:"en-US",colorScheme:"light",reducedMotion:"reduce"});
  page.setDefaultTimeout(12000);
  page.on("pageerror",e=>errors.push(e.message.slice(0,120)));
  page.on("console",m=>{if(m.type()==="error")errors.push(m.text().slice(0,120))});
  const byId=id=>page.getByTestId(id);
  const tab=async id=>byId("tab-"+id).click();
  async function shot(name,top=true){
    if(top)await page.locator("main").evaluate(el=>el.scrollTop=0);
    await page.mouse.move(0,0);
    await page.waitForLoadState("networkidle");
    await page.evaluate(()=>document.fonts.ready);
    await pause(150);
    const overflow=await page.evaluate(()=>[document.documentElement,document.querySelector("main")].some(el=>el.scrollWidth>el.clientWidth+1));
    assert(!overflow,"Horizontal overflow on "+name);
    await page.screenshot({path:join(output,name+".png"),animations:"disabled"});
    console.log(name);
  }
  await page.goto(url);
  await page.getByText("TC-SynPPR · "+JSON.parse(readFileSync(join(root,"package.json"))).version,{exact:true}).waitFor();
  await page.locator("canvas").waitFor();
  await shot("graph-en");
  await byId("locale-toggle").click();
  await page.locator('html[lang="zh-CN"]').waitFor();
  await shot("graph-zh");
  await byId("theme-toggle").click();
  await page.locator('html[data-theme="dark"]').waitFor();
  await shot("graph-dark");
  await page.setViewportSize({width:390,height:844});
  await shot("graph-mobile");
  await page.setViewportSize({width:1440,height:960});
  await byId("theme-toggle").click();
  await page.locator('html[data-theme="light"]').waitFor();
  await byId("query-input").fill("billing timeout");
  await byId("run-retrieve").click();
  await byId("ranked-list").waitFor();
  await page.locator("#memory-search").evaluate(el=>el.scrollIntoView({block:"start"}));
  await shot("retrieval-zh",false);
  await tab("overview");
  await byId("heatmap-grid").waitFor();
  await shot("overview-zh");
  await tab("context");
  await byId("compile-query").fill("billing timeout");
  await byId("run-compile").click();
  await byId("compiled-text").waitFor();
  await shot("context-zh");
  await tab("comparison");
  await page.getByRole("textbox",{name:"查询内容"}).fill("billing timeout");
  await page.getByRole("button",{name:"开始对比"}).click();
  await byId("retrieval-comparison-result").waitFor();
  await shot("comparison-zh");
  for(const [key,ready] of [["timeline","live-list"],["commits","commit-list"],["diff","diff-result"],
    ["conflicts","conflict-scan-status"],["verify","verify-verdict"],["benchmark","benchmark-table"]]){
    await tab(key);
    if(key==="diff") await byId("diff-run").click();
    if(key==="verify"){
      await byId("verify-input").fill("psql -c 'DROP TABLE customers;'");
      await byId("verify-run").click();
    }
    await byId(ready).waitFor();
    await shot(key+"-zh");
  }
  await tab("management");
  for(const [key,ready] of [["portability","portability-panel"],["policies","policy-panel"],["candidates",null],
    ["models","model-status"],["tokens","token-usage-panel"],["database","project-activity"],["memory-scope","memory-preview"]]){
    await byId("management-"+key).click();
    if(ready) await byId(ready).waitFor();
    else await page.getByRole("heading",{name:"候选记忆审批"}).waitFor();
    await shot((key==="memory-scope"?"sharing":key)+"-zh");
  }
  await page.getByRole("radio",{name:/共享组/}).check();
  for(const [space,members] of [["design",["MiniMax Code","DeepSeek Harness"]],["build",["Codex","DeepSeek Harness"]]]){
    await byId("memory-group-name").fill(space);
    await page.getByRole("button",{name:"添加组草稿",exact:true}).click();
    for(const member of members)await page.getByRole("combobox",{name:space+" "+member+" 操作",exact:true}).selectOption("join");
  }
  await byId("memory-overlap-deepseek-harness").waitFor({state:"attached"});
  await shot("matrix-zh");
  assert.deepEqual(errors,[]);
  if(!preview)writeGallery(output);
} finally {
  await browser?.close();
  if(child.exitCode===null && !child.signalCode){
    const finished=once(child,"exit");
    child.kill();
    await finished;
  }
  rmSync(scratch,{recursive:true,force:true,maxRetries:3});
}
