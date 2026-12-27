#!/usr/bin/env node
/** Installed full-package Inspector cold/warm startup and real browser smoke.
 * node scripts/smoke-installed-ui-browser.mjs <installed-package> <absolute-chromium> <new-evidence-dir> [--warm-only] [--asia-shanghai]
 * Uses only synthetic SQLite data and an isolated HOME/browser context. A browser
 * driver (Playwright) is a test dependency external to the installed package.
 * Linux/POSIX process-group cleanup; cold mode needs no BUILD_ID, warm-only needs one.
 */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { performance } from "node:perf_hooks";
import { chromium, expect } from "@playwright/test";

const [installed,exe,artifactArg,...flags]=process.argv.slice(2);
const warmOnly=flags.includes("--warm-only"), shanghai=flags.includes("--asia-shanghai");
assert.ok(installed&&exe&&artifactArg&&flags.every(flag=>["--warm-only","--asia-shanghai"].includes(flag))&&new Set(flags).size===flags.length&&existsSync(exe),"pass installed package, Chromium executable, a new evidence directory, and optional --warm-only / --asia-shanghai");
const pkg=resolve(installed), artifact=resolve(artifactArg);
assert.ok(pkg.split(sep).includes("node_modules"),"must be a fresh installed package");
assert.ok(!existsSync(artifact),"evidence directory must not exist");
const manifest=JSON.parse(readFileSync(join(pkg,"package.json"),"utf8"));
assert.equal(manifest.name,"@cndoin/cortexdb");
assert.equal(existsSync(join(pkg,".next","BUILD_ID")),warmOnly,"cold requires no existing build; --warm-only requires the completed build");
const listed=["dist/cli.js","dist/storage/service.js","src/storage/service.ts","app/page.tsx","app/activity-heatmap.tsx","app/activity-distribution-panel.tsx","app/api/activity-heatmap/route.ts","app/api/activity-distribution/route.ts","next.config.mjs","proxy.ts","tsconfig.json"];
if(shanghai) listed.push("app/lib/local-hour-start.ts");
for(const path of listed) assert.ok(existsSync(join(pkg,path)),"packed file missing "+path);
mkdirSync(artifact,{recursive:false});
const cli=join(pkg,manifest.bin.cortexdb),buildId=join(pkg,".next","BUILD_ID");
const root=mkdtempSync(join(tmpdir(),"cortex-installed-ui-browser-"));
const home=join(root,"home"),work=join(root,"workspace"),scratch=join(root,"tmp");
for(const path of [home,work,scratch])mkdirSync(path,{mode:0o700});
const db=join(work,"synthetic ledger 数据.db");
const env=Object.fromEntries(Object.entries(process.env).filter(([key])=>/^(PATH|PATHEXT|SYSTEMROOT|COMSPEC|WINDIR|SYSTEMDRIVE|LANG|LC_ALL)$/i.test(key)));
Object.assign(env,{HOME:home,USERPROFILE:home,APPDATA:join(home,"AppData"),LOCALAPPDATA:join(home,"LocalAppData"),
  XDG_CONFIG_HOME:join(home,".config"),CODEX_HOME:join(home,".codex"),TMPDIR:scratch,TMP:scratch,TEMP:scratch,
  NEXT_TELEMETRY_DISABLED:"1",HF_HUB_OFFLINE:"1",TRANSFORMERS_OFFLINE:"1",CORTEXDB_NEURAL:"0",CORTEXDB_DEMO:"0",
  npm_config_offline:"true",NODE_OPTIONS:"--max-old-space-size=2048",UV_THREADPOOL_SIZE:"2",NO_COLOR:"1"});
const browserEnv={...env,LD_LIBRARY_PATH:dirname(resolve(exe))};
let running,browser;
function checkedRun(args){
  const result=spawnSync(process.execPath,[cli,...args],{cwd:work,env,encoding:"utf8",timeout:20_000});
  if(result.error)throw result.error;
  return result;
}
async function closeServer(){
  const current=running;
  if(!current)return;
  running=undefined;
  try{process.kill(-current.child.pid,"SIGTERM");}catch(e){if(e.code!=="ESRCH")throw e;}
  await Promise.race([current.closed,delay(3000)]);
  try{process.kill(-current.child.pid,"SIGKILL");}catch(e){if(e.code!=="ESRCH")throw e;}
  await Promise.race([current.closed,delay(2000)]);
  writeFileSync(join(artifact,current.label+"-server.log"),current.stdout+"\n--- stderr ---\n"+current.stderr);
}
let cleaning;
async function clean(){
  if(cleaning)return cleaning;
  cleaning=(async()=>{try{if(browser)await browser.close();await closeServer();}finally{rmSync(root,{recursive:true,force:true,maxRetries:10,retryDelay:200});}})();
  return cleaning;
}
for(const [signal,code] of [["SIGINT",130],["SIGTERM",143]]) process.once(signal,async()=>{try{await clean();}finally{process.exit(code);}});
async function startServer(port,label){
  const url="http://127.0.0.1:"+port;
  const start=performance.now();
  assert.ok(!running);
  const child=spawn(process.execPath,[cli,"ui","--db",db,"--port",String(port)],{cwd:work,env,stdio:["ignore","pipe","pipe"],detached:true});
  const state={child,label,stdout:"",stderr:"",exit:null};
  state.closed=new Promise(ok=>child.once("close",(code,signal)=>{state.exit={code,signal};ok(state.exit);}));
  child.once("error",error=>{state.exit={error:String(error)};});
  child.stdout.on("data",c=>{state.stdout+=c;});
  child.stderr.on("data",c=>{state.stderr+=c;});
  running=state;
  const deadline=Date.now()+420000;
  let page;
  while(Date.now()<deadline){
    if(state.exit)throw new Error("Inspector exited before ready: "+JSON.stringify(state.exit)+"\n"+state.stderr.slice(-3000)+"\n"+state.stdout.slice(-3000));
    try{page=await fetch(url,{signal:AbortSignal.timeout(4000)});}catch{await delay(500);continue;}
    break;
  }
  assert.equal(page?.status,200,"actual root HTTP startup failed");
  assert.ok((await page.text()).length>100);
  const timeMs=Math.round(performance.now()-start);
  return {url,timeMs,buildInvoked:/no \.next build found|Creating an optimized production build/.test(state.stdout+state.stderr)};
}
async function getJson(url,path,status=200){
  const response=await fetch(url+path,{signal:AbortSignal.timeout(15000)});
  assert.equal(response.status,status,path);
  return response.json();
}
function sum(data){return data.cells.reduce((v,c)=>({commits:v.commits+(c?.commits??0),operations:v.operations+(c?.operations??0)}),{commits:0,operations:0});}
async function assertApi(url,seed){
  const health=await getJson(url,"/api/database-status");
  assert.equal(health.counts.nodes,seed.operations);
  assert.equal(health.counts.commits,seed.commits);
  const snapshots={};
  for(const days of [7,30]){
    const heatmap=await getJson(url,"/api/activity-heatmap?days="+days);
    const distribution=await getJson(url,"/api/activity-distribution?days="+days);
    assert.equal(heatmap.cells.length,days*24);
    assert.equal(distribution.columns.length,days);
    assert.equal(distribution.rows.length,7);
    const expected=seed.records.filter(r=>r.at>=Date.parse(heatmap.start)&&r.at<=Date.parse(heatmap.asOf));
    const totals={commits:expected.length,operations:expected.reduce((n,r)=>n+r.size,0)};
    assert.deepEqual(sum(heatmap),totals);
    assert.equal(distribution.totals.commits,totals.commits);
    assert.equal(distribution.totals.operations,totals.operations);
    snapshots[days]={heatmap,distribution,totals};
  }
  for(const route of ["activity-heatmap","activity-distribution"]){
    assert.deepEqual(await getJson(url,"/api/"+route+"?days=8",400),{error:"days must be 7 or 30"});
  }
  return snapshots;
}
async function pageOverview(context,url){
  const page=await context.newPage();
  const errors=[];
  page.on("pageerror",e=>errors.push(String(e)));
  const start=performance.now();
  await page.goto(url,{waitUntil:"domcontentloaded",timeout:60000});
  await page.getByTestId("workspace-brand").click();
  await expect(page.getByTestId("heatmap-grid").locator("tbody td")).toHaveCount(168,{timeout:60000});
  await expect(page.getByTestId("activity-distribution-grid").locator("tbody button")).toHaveCount(49,{timeout:60000});
  return {page,errors,browserReadyMs:Math.round(performance.now()-start)};
}
try {
  // Malformed launch input must fail before producing a DB or Next build.
  const invalidDb=join(work,"never-create","invalid.db");
  const invalid=checkedRun(["ui","--port","0","--db",invalidDb]);
  assert.equal(invalid.status,1);
  assert.match(invalid.stderr,/invalid --port/);
  assert.ok(!existsSync(join(work,"never-create")));
  assert.equal(existsSync(buildId),warmOnly);
  const missing=checkedRun(["ui","--port","3333","--db"]);
  assert.equal(missing.status,1);assert.match(missing.stderr,/--db requires a path/);
  assert.equal(existsSync(buildId),warmOnly);
  // Use the actual installed service, real bulkLoad commits, and a clock
  // overridden ONLY in the isolated producer. The UI itself uses real time.
  const seedSource=`
    const {MemoryService}=await import(process.argv[1]);
    const service=new MemoryService({dbPath:process.argv[2]});
    const RealDate=Date, anchor=RealDate.now(), DAY=86400000, HOUR=3600000;
    const start=Math.floor(anchor/DAY)*DAY-29*DAY;
    let clock=anchor,operations=0;const records=[];
    const simulated=new Proxy(RealDate,{construct(target,args,newTarget){return Reflect.construct(target,args.length?args:[clock],newTarget)},get(target,prop,receiver){return prop==='now'?()=>clock:Reflect.get(target,prop,receiver)}});
    try {
      globalThis.Date=simulated;
      const sizes=[1,2,4,6,8,9,12,24,48];
      for(let day=0;day<30;day++) {
        for(let j=0;j<1+(day%4);j++) {
          clock=start+day*DAY+(2+((day*7+j*3)%16))*HOUR+j*60000;
          if(clock>anchor)continue;
          const size=sizes[(day+j)%sizes.length];
          service.bulkLoad(Array.from({length:size},()=>({id:'synthetic-ui-'+(++operations),content:'SYNTHETIC INSTALLED UI FIXTURE '+operations+'. This is simulated activity, not a user record.',source:'AI_INFERRED',topic:'synthetic installed UI'})));
          records.push({at:clock,size});
        }
      }
      const actualCommits=service.store.db.prepare('SELECT COUNT(*) FROM memory_commits').pluck().get();
      const actualOperations=service.store.db.prepare('SELECT COUNT(*) FROM commit_ops').pluck().get();
      if(actualCommits!==records.length||actualOperations!==operations||service.store.db.pragma('quick_check',{simple:true})!=='ok')throw new Error('seed verification failed');
      console.log(JSON.stringify({commits:records.length,operations,records,integrity:true,synthetic:true}));
    }finally{globalThis.Date=RealDate;service.close();}
  `;
  const seeded=spawnSync(process.execPath,["--input-type=module","-e",seedSource,pathToFileURL(join(pkg,"dist","storage","service.js")).href,db],{cwd:work,env,encoding:"utf8",timeout:30000});
  if(seeded.error)throw seeded.error;assert.equal(seeded.status,0,seeded.stderr);
  const seed=JSON.parse(seeded.stdout);assert.ok(seed.commits>30&&seed.operations>100);
  writeFileSync(join(artifact,"synthetic-ledger.json"),JSON.stringify(seed,null,2)+"\n");
  const port=await new Promise((ok,fail)=>{const s=createServer();s.once("error",fail);s.listen(0,"127.0.0.1",()=>{const port=s.address().port;s.close(e=>e?fail(e):ok(port));});});
  const cold=await startServer(port,warmOnly?"warm-first":"cold");
  assert.equal(cold.buildInvoked,!warmOnly);assert.ok(existsSync(buildId));
  const initialBuild=readFileSync(buildId,"utf8");
  const snapshots=await assertApi(cold.url,seed);
  writeFileSync(join(artifact,warmOnly?"warm-http-checkpoint.json":"cold-http-checkpoint.json"),JSON.stringify({
    firstHttpMs:cold.timeMs,startType:warmOnly?"warm":"cold",buildInvoked:cold.buildInvoked,seed:{commits:seed.commits,operations:seed.operations},
    ranges:{7:snapshots[7].totals,30:snapshots[30].totals},invalidRangeRejected:true,
  },null,2)+"\n");
  browser=await chromium.launch({executablePath:exe,headless:true,args:["--no-sandbox","--disable-dev-shm-usage"],env:browserEnv});
  const context=await browser.newContext({viewport:{width:1600,height:1200},colorScheme:"light",locale:"en-US",...(shanghai?{timezoneId:"Asia/Shanghai"}:{})});
  const external=[];
  await context.route("**/*",route=>{
    const url=new URL(route.request().url());
    if(url.origin!==cold.url&&!["data:","blob:"].includes(url.protocol)){external.push(url.origin);return route.abort();}
    return route.continue();
  });
  const {page,errors,browserReadyMs}=await pageOverview(context,cold.url);
  await expect(page.locator("html")).toHaveAttribute("data-theme","light");
  await expect(page.getByTestId("heatmap-stat-0")).toHaveText(snapshots[7].totals.commits.toLocaleString("en-US"));
  await page.screenshot({path:join(artifact,"installed-light-7d.png"),fullPage:true});
  const bodyPalette=()=>page.evaluate(()=>({background:getComputedStyle(document.body).backgroundColor,foreground:getComputedStyle(document.body).color}));
  function ratio(foreground,background) {
    function lum(rgb) {
      const parts=rgb.match(/\d+(?:\.\d+)?/g)?.slice(0,3).map(Number);
      assert.equal(parts?.length,3,"expected computed RGB");
      const c=parts.map(n=>{const v=n/255;return v<=0.04045?v/12.92:((v+0.055)/1.055)**2.4;});
      return .2126*c[0]+.7152*c[1]+.0722*c[2];
    }
    const a=lum(foreground),b=lum(background);
    return (Math.max(a,b)+.05)/(Math.min(a,b)+.05);
  }
  const light=await bodyPalette();
  await page.getByTestId("theme-toggle").click();
  await expect(page.locator("html")).toHaveAttribute("data-theme","dark");
  await expect.poll(async()=> (await bodyPalette()).background).not.toBe(light.background);
  await page.waitForTimeout(200);
  const dark=await bodyPalette();
  assert.notEqual(light.background,dark.background);
  assert.notEqual(light.foreground,dark.foreground);
  assert.ok(ratio(light.foreground,light.background)>=4.5);
  assert.ok(ratio(dark.foreground,dark.background)>=4.5);
  await page.screenshot({path:join(artifact,"installed-dark-7d.png"),fullPage:true});
  await page.reload({waitUntil:"domcontentloaded"});
  await expect(page.locator("html")).toHaveAttribute("data-theme","dark");
  await page.getByTestId("workspace-brand").click();
  await expect(page.getByTestId("heatmap-grid").locator("tbody td")).toHaveCount(168);
  await page.getByTestId("heatmap-range").selectOption("30");
  await expect(page.getByTestId("heatmap-grid").locator("tbody td")).toHaveCount(720);
  await expect(page.getByTestId("activity-distribution-grid").locator("tbody button")).toHaveCount(210);
  await page.getByTestId("heatmap-metric").selectOption("operations");
  await expect(page.getByTestId("heatmap-stat-0")).toHaveText(snapshots[30].totals.operations.toLocaleString("en-US"));
  await page.screenshot({path:join(artifact,"installed-dark-30d.png"),fullPage:true});
  let timezone=null;
  if(shanghai){
    // Select an existing real ledger hour late enough to cross Shanghai's
    // midnight. Expected display is independently calculated as UTC+8.
    const selected=snapshots[30].heatmap.cells.findIndex((cell,i)=>i%24>=16&&cell?.commits>0&&cell.operations>0);
    assert.ok(selected>=0,"fixture lacks a nonzero late UTC hour");
    const at=Date.parse(snapshots[30].heatmap.start)+selected*3_600_000;
    const expectedUTC=new Date(at).toISOString().slice(0,16).replace("T"," ")+" UTC";
    const expectedLocal=new Date(at+8*3_600_000).toISOString().slice(0,16).replace("T"," ")+" UTC+08:00";
    assert.notEqual(expectedUTC.slice(0,10),expectedLocal.slice(0,10),"selected hour must cross midnight");
    const expected=snapshots[30].heatmap.cells[selected];
    const selection=page.getByTestId(`hour-cell-${Math.floor(selected/24)}-${selected%24}`);
    await selection.click();
    await expect(selection).toHaveAttribute("aria-pressed","true");
    await expect(page.getByTestId("hour-detail-utc")).toHaveText(expectedUTC);
    await expect(page.getByTestId("hour-detail-local")).toContainText(expectedLocal);
    const detail=page.getByTestId("hour-detail");
    await expect(detail.locator(".tabular-nums").nth(0)).toHaveText(expected.commits.toLocaleString("en-US"));
    await expect(detail.locator(".tabular-nums").nth(1)).toHaveText(expected.operations.toLocaleString("en-US"));
    assert.equal(await selection.getAttribute("aria-label"),expectedUTC+" · "+expected.commits+" commits, "+expected.operations+" ledger operations");
    const refreshed=await assertApi(cold.url,seed);
    assert.deepEqual(refreshed[30].totals,snapshots[30].totals,"local display must not re-bucket UTC ledger");
    assert.deepEqual(refreshed[30].heatmap.cells[selected],expected);
    await expect(page.getByTestId("heatmap-stat-0")).toHaveText(snapshots[30].totals.operations.toLocaleString("en-US"));
    timezone={id:"Asia/Shanghai",selectedCell:await selection.getAttribute("data-testid"),utc:expectedUTC,local:expectedLocal,cell:expected,utcTotalsUnchanged:true,dateRollover:true};
    await detail.screenshot({path:join(artifact,"installed-shanghai-selected-hour.png")});
  }

  // Nonzero spectral colors are deliberately shared across themes. Verify
  // a real nonzero cell keeps color and exact information, while the zero
  // cell and page surface truly repaint; measure computed contrast in both.
  const activeTile=page.getByTestId("heatmap-grid").locator('tbody button[data-level]:not([data-level="0"]):not([data-level="future"])').first();
  const zeroTile=page.getByTestId("heatmap-grid").locator('tbody button[data-level="0"]').first();
  await expect(activeTile).toBeVisible();await expect(zeroTile).toBeVisible();
  const tileId=await activeTile.getAttribute("data-testid"),zeroId=await zeroTile.getAttribute("data-testid");
  assert.ok(tileId&&zeroId);
  const tile=page.getByTestId(tileId),zero=page.getByTestId(zeroId);
  const palette=el=>el.evaluate(node=>({background:getComputedStyle(node).backgroundColor,foreground:getComputedStyle(node).color}));
  const darkTile=await palette(tile),darkZero=await palette(zero);
  const exactText=await tile.textContent(),exactName=await tile.getAttribute("aria-label");
  await page.getByTestId("theme-toggle").click();
  await expect(page.locator("html")).toHaveAttribute("data-theme","light");
  await expect.poll(async()=> (await palette(zero)).background).not.toBe(darkZero.background);
  await page.waitForTimeout(200);
  const lightTile=await palette(tile),lightZero=await palette(zero);
  assert.deepEqual(lightTile,darkTile,"shared nonzero palette should retain semantic color");
  assert.notEqual(lightZero.background,darkZero.background,"empty cell did not repaint for theme");
  for(const colors of [lightTile,darkTile,lightZero,darkZero]) assert.ok(ratio(colors.foreground,colors.background)>=4.5,"computed cell contrast must meet AA");
  assert.equal(await tile.textContent(),exactText,"theme changed the exact cell value");
  assert.equal(await tile.getAttribute("aria-label"),exactName,"theme changed the exact cell accessible name");
  // Simulated browser incident: only this request is fault-injected; all prior
  // and recovered ledger data came from the actual installed API and SQLite.
  await page.route("**/api/activity-heatmap?*",route=>route.fulfill({status:503,body:"synthetic failure"}));
  await page.getByTestId("heatmap-refresh").click();
  await expect(page.getByTestId("heatmap-error")).toBeVisible();
  await expect(page.getByTestId("heatmap-grid")).toHaveCount(0);
  await page.unroute("**/api/activity-heatmap?*");
  await page.getByTestId("heatmap-refresh").click();
  await expect(page.getByTestId("heatmap-grid").locator("tbody td")).toHaveCount(720);
  await page.setViewportSize({width:390,height:844});
  assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1));
  await expect(page.getByTestId("activity-distribution-grid")).toBeVisible();
  await page.screenshot({path:join(artifact,"installed-mobile-30d.png"),fullPage:true});
  assert.deepEqual(errors,[],"browser page errors");
  assert.deepEqual(external,[],"unexpected remote browser requests");
  await context.close();await browser.close();browser=undefined;
  await closeServer();
  const warm=await startServer(port,warmOnly?"warm-second":"warm");
  assert.equal(warm.buildInvoked,false,"second start unexpectedly rebuilt");
  assert.equal(readFileSync(buildId,"utf8"),initialBuild,"second start changed BUILD_ID");
  const warmSnapshots=await assertApi(warm.url,seed);
  assert.deepEqual(warmSnapshots[30].totals,snapshots[30].totals);
  browser=await chromium.launch({executablePath:exe,headless:true,args:["--no-sandbox","--disable-dev-shm-usage"],env:browserEnv});
  const secondContext=await browser.newContext({viewport:{width:1600,height:1200},colorScheme:"light",locale:"en-US",...(shanghai?{timezoneId:"Asia/Shanghai"}:{})});
  await secondContext.route("**/*",route=>new URL(route.request().url()).origin===warm.url?route.continue():route.abort());
  const second=await pageOverview(secondContext,warm.url);
  await expect(second.page.getByTestId("heatmap-stat-0")).toHaveText(snapshots[7].totals.commits.toLocaleString("en-US"));
  assert.deepEqual(second.errors,[]);
  await secondContext.close();await browser.close();browser=undefined;
  await closeServer();
  const integrity=checkedRun(["db-check","--db",db]);
  assert.equal(integrity.status,0,integrity.stderr+integrity.stdout);
  assert.equal(JSON.parse(integrity.stdout).ok,true);
  const result={packageVersion:manifest.version,synthetic:true,packageFilesChecked:listed.length,seed:{commits:seed.commits,operations:seed.operations},
    mode:warmOnly?"warm-only":"cold-and-warm",
    coldFirstHttpMs:warmOnly?null:cold.timeMs,coldFirstBrowserOverviewMs:warmOnly?null:browserReadyMs,
    warmFirstHttpMs:warmOnly?cold.timeMs:warm.timeMs,warmBrowserOverviewMs:warmOnly?browserReadyMs:second.browserReadyMs,
    warmSecondHttpMs:warmOnly?warm.timeMs:null,warmSecondBrowserOverviewMs:warmOnly?second.browserReadyMs:null,
    coldBuildInvoked:warmOnly?null:cold.buildInvoked,warmBuildInvoked:warm.buildInvoked,buildIdUnchanged:true,
    ranges:{7:snapshots[7].totals,30:snapshots[30].totals},heatmapCells:{7:168,30:720},distributionCells:{7:49,30:210},
    theme:{light,dark,bodyContrast:{light:ratio(light.foreground,light.background),dark:ratio(dark.foreground,dark.background)},lightTile,darkTile,lightZero,darkZero,cellContrast:{active:ratio(lightTile.foreground,lightTile.background),lightZero:ratio(lightZero.foreground,lightZero.background),darkZero:ratio(darkZero.foreground,darkZero.background)},observedTile:tileId,sharedActiveHue:true,emptyCellRepainted:true,exactValueUnchanged:true,persistedAfterReload:true},invalidCliArgumentsRejected:true,invalidRangeRejected:true,syntheticHttp503Recovery:true,
    mobileContained:true,browserErrors:0,remoteBrowserRequests:0,dbIntegrity:true,modelCalls:0,...(timezone?{timezone}: {})};
  writeFileSync(join(artifact,"result.json"),JSON.stringify(result,null,2)+"\n");
  console.log(JSON.stringify(result));
}finally{await clean();}
