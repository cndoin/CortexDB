import { test, expect, type Page } from "@playwright/test";
import { readFile } from "node:fs/promises";

async function openPlanner(page:Page, mobile=false){
  await page.goto("/");
  if(mobile)await page.getByTestId("workspace-nav-toggle").click();
  await page.getByTestId("tab-management").click();
  await page.getByTestId("management-memory-scope").click();
  return (await page.locator("html").getAttribute("lang"))==="zh-CN";
}
async function expand(page:Page,panel:"commands"|"snapshot"){
  const details=page.getByTestId("memory-"+panel+"-panel");
  if(await details.getAttribute("open")===null)await details.locator("summary").first().click();
}
function privateMode(page:Page,zh:boolean){return page.getByRole("radio",{name:zh?/独立记忆/:/Private memory/});}
function sharedMode(page:Page,zh:boolean){return page.getByRole("radio",{name:zh?/共享组/:/Shared groups/});}
function action(page:Page,zh:boolean,group:string,agent:string){return page.getByRole("combobox",{name:zh?`${group} ${agent} 操作`:`${group} ${agent} action`,exact:true});}
async function add(page:Page,zh:boolean,name:string) {
  await page.getByTestId("memory-group-name").fill(name);
  await page.getByRole("button",{name:zh?"添加组草稿":"Add group draft",exact:true}).click();
}

test("private is default; manual commands and apply confirmation stay separate",async({page})=>{
  const zh=await openPlanner(page);
  const preview=page.getByTestId("memory-preview"),apply=page.getByTestId("memory-apply");
  await expect(privateMode(page,zh)).toBeChecked();
  await expect(preview).toHaveValue(/--target codex --isolated --dry-run/);
  await expect(preview).not.toHaveValue(/memory-group join|--share-group/);
  await expect(apply).toHaveValue("");
  await page.getByRole("checkbox",{name:"DeepSeek Harness",exact:true}).check();
  await expect(preview).toHaveValue(/mcp-config --target deepseek-harness --isolated/);
  await page.getByRole("checkbox",{name:"Zed",exact:true}).check();
  await expect(preview).toHaveValue(/mcp-config --target zed --isolated/);
  await expect(page.getByTestId("memory-inspect")).toHaveValue(/ui --target zed --isolated/);
  await expand(page,"commands");
  await page.getByTestId("memory-confirm").check();
  await expect(apply).toHaveValue(/install --target codex --isolated/);
  await expect(apply).not.toHaveValue(/deepseek-harness|zed|--dry-run/);
  await page.getByRole("checkbox",{name:"Codex",exact:true}).uncheck();
  await expect(page.getByTestId("memory-confirm")).not.toBeChecked();
  await expect(apply).toHaveValue("");
  await page.getByRole("checkbox",{name:"DeepSeek Harness",exact:true}).uncheck();
  await page.getByRole("checkbox",{name:"Zed",exact:true}).uncheck();
  await expect(preview).toHaveValue("");
});

test("multiple group drafts overlap; invalid names, explicit leave and opt-in apply",async({page})=>{
  const zh=await openPlanner(page);
  await sharedMode(page,zh).check();
  const preview=page.getByTestId("memory-preview"),apply=page.getByTestId("memory-apply");
  const input=page.getByTestId("memory-group-name");
  await expect(input).toHaveAttribute("maxlength","17");
  const addButton=page.getByRole("button",{name:zh?"添加组草稿":"Add group draft",exact:true});
  await expect(preview).toHaveValue("");
  await expect(addButton).toBeDisabled();
  for(const invalid of ["../private","con","film_group","-bad","Upper"]){
    await input.fill(invalid);await expect(addButton).toBeDisabled();await expect(preview).toHaveValue("");
  }
  await add(page,zh,"studio");
  await action(page,zh,"studio","Codex").selectOption("join");
  await action(page,zh,"studio","Claude Code").selectOption("join");
  await action(page,zh,"studio","DeepSeek Harness").selectOption("join");
  await expect(preview).toHaveValue(/memory-group join studio --target codex --dry-run/);
  await expect(preview).toHaveValue(/memory-group export studio --target deepseek-harness/);
  await expect(page.getByTestId("memory-probe")).toHaveValue(/memory-group probe studio --target codex/);
  await expect(page.getByTestId("memory-probe")).not.toHaveValue(/deepseek-harness/);
  await expect(apply).toHaveValue("");
  await input.fill("studio");await expect(addButton).toBeDisabled();
  await add(page,zh,"review");
  await action(page,zh,"review","Codex").selectOption("join");
  await action(page,zh,"review","Claude Code").selectOption("leave");
  await expect(preview).toHaveValue(/memory-group join review --target codex --dry-run/);
  await expect(preview).toHaveValue(/memory-group join studio --target codex --dry-run/);
  await expect(page.getByTestId("memory-overlap-codex")).toContainText("studio");
  await expect(page.getByTestId("memory-overlap-codex")).toContainText("review");
  await expect(page.getByTestId("memory-planned-overlaps")).toContainText("1");
  await expect(page.getByTestId("memory-overlap-deepseek-harness")).toContainText(zh?"手动未核":"Manual · unverified");
  await expect(preview).toHaveValue(/memory-group leave review --target claude-code --dry-run/);
  await expand(page,"commands");
  await page.getByTestId("memory-confirm").check();
  await expect(apply).toHaveValue(/memory-group leave review --target claude-code/);
  await expect(apply).not.toHaveValue(/--dry-run|memory-group export|--isolated/);
  await expect(page.getByTestId("memory-batch-preview")).toHaveValue(/memory-group batch --plan cortexdb-memory-plan.json --dry-run/);
  await expect(page.getByTestId("memory-batch-apply")).toHaveValue(/--confirm PASTE_RECEIPT_FROM_PREVIEW/);
  const downloadPromise=page.waitForEvent("download");
  await page.getByTestId("memory-download-plan").click();
  const download=await downloadPromise;
  expect(download.suggestedFilename()).toBe("cortexdb-memory-plan.json");
  const plan=JSON.parse(await readFile(await download.path(),"utf8"));
  expect(plan).toEqual({schema_version:1,operations:[
    {action:"join",group:"studio",target:"codex"},{action:"join",group:"studio",target:"claude-code"},
    {action:"join",group:"review",target:"codex"},{action:"leave",group:"review",target:"claude-code"},
  ]});
  await action(page,zh,"review","Claude Code").selectOption("none");
  await expect(page.getByTestId("memory-confirm")).not.toBeChecked();
  await expect(page.getByTestId("memory-batch-apply")).toHaveValue("");
  await expect(preview).not.toHaveValue(/leave review --target claude-code/);
  await action(page,zh,"review","Hermes").selectOption("leave");
  await expect(preview).not.toHaveValue(/leave review --target hermes/);
  await expect(page.getByTestId("memory-inspect")).toHaveValue(/ui --share-group studio[\s\S]*ui --share-group review/);
  await page.getByRole("button",{name:zh?"移除草稿 review":"Remove draft review",exact:true}).click();
  await expect(preview).not.toHaveValue(/review/);
  await expect(preview).toHaveValue(/join studio --target codex/);
});

test("status import is a sanitized non-live snapshot and only draft choices persist",async({page})=>{
  const zh=await openPlanner(page);
  await expand(page,"snapshot");
  const input=page.getByTestId("memory-status-input");
  const importButton=page.getByRole("button",{name:zh?"导入状态快照":"Import status snapshot",exact:true});
  const snapshot={
    schema_version:1,groups:[{name:"studio",members:[{agent:"codex",state:"matching",path:"DO_NOT_DISPLAY_PRIVATE_PATH"}]}],
    agents:[{agent:"codex",state:"present",private:"matching",secret:"DO_NOT_DISPLAY_SECRET"}],
  };
  await input.fill(JSON.stringify(snapshot));await importButton.click();
  await expect(page.getByTestId("memory-status-snapshot")).toBeVisible();
  await expect(input).toHaveValue("");
  await expect(page.locator("body")).not.toContainText(/DO_NOT_DISPLAY/);
  await input.fill('{"schema_version":2}');await importButton.click();
  await expect(page.getByTestId("memory-status-snapshot")).toBeVisible();
  await expect(page.getByText(zh?/无法识别此状态 JSON/:/Invalid status JSON/)).toBeVisible();
  await page.getByRole("button",{name:zh?"计划此组 studio":"Plan group studio",exact:true}).click();
  await expect(sharedMode(page,zh)).toBeChecked();
  // Imported membership is not an implicit Join or Leave action.
  await expect(action(page,zh,"studio","Codex")).toHaveValue("none");
  await expect(page.getByTestId("memory-preview")).toHaveValue("");
  await action(page,zh,"studio","Codex").selectOption("leave");
  await expand(page,"commands");
  await page.getByTestId("memory-confirm").check();
  await expect.poll(()=>page.evaluate(()=>localStorage.getItem("cortexdb-memory-groups-draft-v1"))).toContain('"leave":["codex"]');
  const saved=await page.evaluate(()=>localStorage.getItem("cortexdb-memory-groups-draft-v1"));
  expect(saved).toContain('"leave":["codex"]');
  expect(saved).not.toMatch(/schema_version|DO_NOT_DISPLAY|matching|confirmed/);
  await openPlanner(page);
  await expect(privateMode(page,zh)).toBeChecked();
  await expect(page.getByTestId("memory-status-snapshot")).toHaveCount(0);
  await expect(page.getByTestId("memory-confirm")).not.toBeChecked();
  await sharedMode(page,zh).check();
  await expect(action(page,zh,"studio","Codex")).toHaveValue("leave");
});

test("mobile keyboard access, compact cards and bilingual state",async({page})=>{
  await page.setViewportSize({width:390,height:844});
  const zh=await openPlanner(page,true);
  await sharedMode(page,zh).focus();
  await page.keyboard.press("Space");
  await expect(sharedMode(page,zh)).toBeChecked();
  const input=page.getByTestId("memory-group-name");
  await input.fill("mobile-work");
  await input.press("Enter");
  const control=action(page,zh,"mobile-work","Codex");
  await control.focus();
  await control.press("End");
  await expect(control).toHaveValue("leave");
  await expect(page.getByTestId("memory-preview")).toHaveValue(/leave mobile-work --target codex --dry-run/);
  await control.press("Home");
  await expect(control).toHaveValue("none");
  await expect(page.getByTestId("memory-preview")).toHaveValue("");
  const filter=page.getByTestId("memory-filter-agents");
  await filter.fill("Codex");
  await expect(action(page,zh,"mobile-work","Claude Code")).toHaveCount(0);
  await control.selectOption("join");
  await page.getByTestId("memory-only-relevant").check();
  await page.getByRole("button",{name:zh?"重置筛选":"Reset filter",exact:true}).click();
  await expect(action(page,zh,"mobile-work","Claude Code")).toBeVisible();
  await page.getByRole("button",{name:zh?"收起成员列表":"Collapse member list",exact:true}).click();
  await expect(control).not.toBeVisible();
  await page.getByRole("button",{name:zh?"展开成员列表":"Expand member list",exact:true}).click();
  await expect(control).toHaveValue("join");
  await control.selectOption("none");
  const dimensions=await page.locator('section[aria-label]').filter({has:page.getByTestId("memory-group-name")}).last().evaluate(element=>({width:element.clientWidth,scroll:element.scrollWidth}));
  expect(dimensions.scroll).toBeLessThanOrEqual(dimensions.width+2);
  await page.getByTestId("locale-toggle").click();
  await expect(action(page,!zh,"mobile-work","Codex")).toHaveValue("none");
});

test("unsafe imported store blocks apply, and over-limit batches cannot be downloaded",async({page})=>{
  const native=["codex","claude-code","gemini","cursor","claude-desktop","qwen-code","opencode","windsurf","devin","cline","roo-code","copilot","kiro"];
  await page.addInitScript((ids)=>{
    localStorage.setItem("cortexdb-memory-groups-draft-v1",JSON.stringify({
      version:1,private:["codex"],groups:Array.from({length:8},(_,i)=>({name:"group-"+i,join:ids,leave:[]})),
    }));
  },native);
  const zh=await openPlanner(page);
  await sharedMode(page,zh).check();
  await expect(page.getByTestId("memory-download-plan")).toBeDisabled();
  await expect(page.getByTestId("memory-batch-preview")).toHaveValue("");
  await expect(page.getByTestId("memory-preview")).toHaveValue(/join group-0 --target codex/);
  await expand(page,"snapshot");
  const input=page.getByTestId("memory-status-input");
  await input.fill(JSON.stringify({schema_version:1,scope:"resolved_profiles_only",groups:[{name:"group-0",local_store:"unsafe",members:[]}],agents:[]}));
  await page.getByRole("button",{name:zh?"导入状态快照":"Import status snapshot",exact:true}).click();
  await expand(page,"commands");
  await page.getByTestId("memory-confirm").check();
  await expect(page.getByTestId("memory-apply")).toHaveValue("");
  await expect(page.getByTestId("memory-batch-apply")).toHaveValue("");
  await expect(page.getByTestId("memory-status-snapshot")).toContainText(zh?"不安全":"Unsafe");
  await expect(page.getByTestId("memory-inspect")).not.toHaveValue(/--share-group group-0(?:\n|$)/);
  // Remove all unsafe joins from this group, then an explicit Leave is still allowed.
  await page.getByRole("button",{name:zh?"编辑组 group-0":"Edit group group-0",exact:true}).click();
  for(const id of ["Codex","Claude Code","Gemini CLI","Cursor","Claude Desktop","Qwen Code","OpenCode V2","Windsurf","Devin","Cline","Roo Code","Copilot CLI","Kiro"])
    await action(page,zh,"group-0",id).selectOption(id==="Codex"?"leave":"none");
  await expand(page,"commands");
  await page.getByTestId("memory-confirm").check();
  await expect(page.getByTestId("memory-apply")).toHaveValue(/leave group-0 --target codex/);
  await expect(page.getByTestId("memory-inspect")).not.toHaveValue(/--share-group group-0(?:\n|$)/);
});

test("optional local management sends nothing until explicit token connection and requires fresh confirmed preview",async({page})=>{
  const token="a".repeat(64), calls:{auth?:string;body:any}[]=[];
  let previewCount=0, applyCount=0;
  const snapshot={schema_version:1,scope:"resolved_profiles_only",groups:[{name:"studio",local_store:"absent",members:[]}],agents:[{agent:"codex",state:"present",private:"matching"}]};
  await page.route("**/api/agent-groups",async route=>{
    const request=route.request();const body=request.postDataJSON();
    calls.push({auth:request.headers()["authorization"],body});
    if(body.action==="status")await route.fulfill({json:{ok:true,status:snapshot}});
    else if(body.action==="preview"){
      previewCount++;
      await route.fulfill({json:{ok:true,output:"Preview matching profile",receipt:String(previewCount).repeat(64)}});
    }else if(body.action==="apply"){
      applyCount++;
      if(applyCount===1)await route.fulfill({status:409,json:{ok:false,error:"Partial result: inspect current configuration"}});
      else await route.fulfill({json:{ok:true,output:"Configuration saved; restart required"}});
    }else await route.fulfill({status:400,json:{ok:false,error:"Unexpected action"}});
  });
  const zh=await openPlanner(page),manager=page.getByTestId("memory-local-manager");
  expect(calls).toHaveLength(0);
  await sharedMode(page,zh).check();await add(page,zh,"studio");
  await action(page,zh,"studio","Codex").selectOption("join");
  expect(calls).toHaveLength(0);
  const connect=manager.getByRole("button",{name:zh?"连接并读取状态":"Connect and read status",exact:true});
  await expect(connect).toBeDisabled();
  await page.getByTestId("memory-local-token").fill(token);
  await connect.click();
  await expect(page.getByTestId("memory-local-connected")).toBeVisible();
  await expect(page.getByTestId("memory-local-token")).toHaveCount(0);
  expect(calls).toHaveLength(1);
  expect(calls[0]).toEqual({auth:`Bearer ${token}`,body:{action:"status"}});
  const preview=page.getByTestId("memory-local-preview"), apply=page.getByTestId("memory-local-apply");
  await expect(apply).toBeDisabled();
  await preview.click();await expect(page.getByTestId("memory-local-confirm")).toBeVisible();
  expect(calls[1].body).toEqual({action:"preview",plan:{schema_version:1,operations:[{action:"join",group:"studio",target:"codex"}]}});
  await page.getByTestId("memory-local-confirm").check();
  await expect(apply).toBeEnabled();
  // Changing the exact plan invalidates the receipt even before another network request.
  await action(page,zh,"studio","Codex").selectOption("leave");
  await expect(apply).toBeDisabled();
  await expect(page.getByTestId("memory-local-confirm")).toHaveCount(0);
  await preview.click();await page.getByTestId("memory-local-confirm").check();
  await apply.click();
  await expect(page.getByTestId("memory-local-notice")).toContainText(zh?"应用未全部成功":"Apply was not fully successful");
  await expect(apply).toBeDisabled();
  expect(calls.map(call=>call.body.action)).toEqual(["status","preview","preview","apply","status"]);
  expect(calls[3].body).toEqual({action:"apply",plan:{schema_version:1,operations:[{action:"leave",group:"studio",target:"codex"}]},receipt:"2".repeat(64)});
  // No automatic retry; fresh preview and confirmation are necessary after any failure.
  await preview.click();await page.getByTestId("memory-local-confirm").check();await apply.click();
  await expect(page.getByTestId("memory-local-notice")).toContainText(zh?"应用已完成":"Apply completed");
  expect(calls.map(call=>call.body.action)).toEqual(["status","preview","preview","apply","status","preview","apply","status"]);
  expect(calls[6].body.receipt).toBe("3".repeat(64));
  await manager.getByRole("button",{name:zh?"断开并忘记 token":"Disconnect and forget token",exact:true}).click();
  await expect(page.getByTestId("memory-local-token")).toHaveValue("");
  await expect(page.getByTestId("memory-local-connected")).toHaveCount(0);
  const storage=await page.evaluate(()=>JSON.stringify(localStorage));
  expect(storage).not.toContain(token);
  expect(storage).not.toContain("3".repeat(64));
  await openPlanner(page);
  expect(calls).toHaveLength(8);
  await expect(page.getByTestId("memory-local-token")).toHaveValue("");
});

test("local preview response cannot authorize a draft changed while previewing",async({page})=>{
  let release:(()=>void)|undefined;
  const token="d".repeat(64), sent:string[]=[];
  await page.route("**/api/agent-groups",async route=>{
    const body=route.request().postDataJSON();sent.push(body.action);
    if(body.action==="status")await route.fulfill({json:{ok:true,status:{schema_version:1,groups:[],agents:[]}}});
    else if(body.action==="preview"){
      await new Promise<void>(resolve=>{release=resolve;});
      await route.fulfill({json:{ok:true,output:"Preview result",receipt:"e".repeat(64)}});
    }else await route.fulfill({status:400,json:{ok:false,error:"Unexpected apply"}});
  });
  const zh=await openPlanner(page);
  await sharedMode(page,zh).check();await add(page,zh,"studio");
  await action(page,zh,"studio","Codex").selectOption("join");
  await page.getByTestId("memory-local-token").fill(token);
  await page.getByRole("button",{name:zh?"连接并读取状态":"Connect and read status",exact:true}).click();
  await expect(page.getByTestId("memory-local-connected")).toBeVisible();
  await page.getByTestId("memory-local-preview").click();
  await expect.poll(()=>!!release).toBe(true);
  await expect(page.getByTestId("memory-local-preview")).toBeDisabled();
  await action(page,zh,"studio","Codex").selectOption("leave");
  await action(page,zh,"studio","Codex").selectOption("join");
  release!();
  await expect(page.getByTestId("memory-local-notice")).toContainText(zh?"草稿发生变化":"Draft changed");
  await expect(page.getByTestId("memory-local-confirm")).toHaveCount(0);
  await expect(page.getByTestId("memory-local-apply")).toBeDisabled();
  expect(sent).toEqual(["status","preview"]);
});

test("incompatible legacy draft is preserved until explicit local reset",async({page})=>{
  const old=JSON.stringify({version:1,groups:[{name:"old-group-name-123456789",join:["codex"],leave:[]}],private:["codex"]});
  await page.addInitScript(raw=>localStorage.setItem("cortexdb-memory-groups-draft-v1",raw),old);
  const zh=await openPlanner(page);
  await expect(page.getByText(zh?/检测到格式或组名不兼容的旧草稿/:/An incompatible old draft was found/)).toBeVisible();
  await sharedMode(page,zh).check();
  await expect(page.getByTestId("memory-preview")).toHaveValue("");
  await add(page,zh,"new-group");
  await action(page,zh,"new-group","Codex").selectOption("join");
  expect(await page.evaluate(()=>localStorage.getItem("cortexdb-memory-groups-draft-v1"))).toBe(old);
  await page.getByRole("button",{name:zh?"重置旧草稿（不改实际配置）":"Reset stored draft (no config change)",exact:true}).click();
  await expect.poll(()=>page.evaluate(()=>localStorage.getItem("cortexdb-memory-groups-draft-v1"))).toBe(JSON.stringify({version:1,groups:[],private:["codex"]}));
  await expect(page.getByTestId("memory-preview")).toHaveValue("");
});

test("connected manual export downloads stable group fragment without applying configurations or caching content",async({page})=>{
  const token="c".repeat(64), sent:any[]=[];
  let exports=0, release:(()=>void)|undefined;
  const fixtureContent='{"fictional":"synthetic group config"}';
  await page.route("**/api/agent-groups",async route=>{
    const body=route.request().postDataJSON();sent.push(body);
    if(body.action==="status")await route.fulfill({json:{ok:true,status:{schema_version:1,groups:[],agents:[]}}});
    else if(body.action==="export"){
      exports++;
      if(exports===2)await route.fulfill({json:{ok:true,filename:"../../malicious.cordis.yml",content:fixtureContent}});
      else {
        if(exports===3)await new Promise<void>(resolve=>{release=resolve;});
        await route.fulfill({json:{ok:true,filename:"cortexdb-group-studio.cordis.yml",content:fixtureContent}});
      }
    }
    else await route.fulfill({status:400,json:{ok:false,error:"Unexpected mutation"}});
  });
  const zh=await openPlanner(page);
  await sharedMode(page,zh).check();await add(page,zh,"studio");
  await action(page,zh,"studio","DeepSeek Harness").selectOption("join");
  await expect(page.getByTestId("memory-local-manual-downloads")).toHaveCount(0);
  await page.getByTestId("memory-local-token").fill(token);
  await page.getByRole("button",{name:zh?"连接并读取状态":"Connect and read status",exact:true}).click();
  await expect(page.getByTestId("memory-local-connected")).toBeVisible();
  await expect(page.getByTestId("memory-local-preview")).toBeDisabled();
  const pending=page.waitForEvent("download");
  await page.getByTestId("memory-export-studio-deepseek-harness").click();
  const download=await pending;
  expect(download.suggestedFilename()).toBe("cortexdb-group-studio.cordis.yml");
  expect(await readFile(await download.path(),"utf8")).toBe(fixtureContent);
  expect(sent).toEqual([{action:"status"},{action:"export",group:"studio",target:"deepseek-harness"}]);
  await expect(page.getByTestId("memory-local-output")).toHaveCount(0);
  expect(await page.evaluate(()=>JSON.stringify(localStorage))).not.toContain(fixtureContent);
  expect(await page.evaluate(()=>JSON.stringify(localStorage))).not.toContain(token);
  let unexpectedDownloads=0;
  page.on("download",()=>unexpectedDownloads++);
  await page.getByTestId("memory-export-studio-deepseek-harness").click();
  await expect(page.getByTestId("memory-local-notice")).toContainText(zh?"未取得有效配置片段":"No valid configuration fragment");
  await page.getByTestId("memory-export-studio-deepseek-harness").click();
  await expect.poll(()=>!!release).toBe(true);
  await action(page,zh,"studio","DeepSeek Harness").selectOption("none");
  release!();
  await expect(page.getByTestId("memory-local-notice")).toContainText(zh?"草稿发生变化":"Draft changed");
  await expect(page.getByTestId("memory-export-studio-deepseek-harness")).toHaveCount(0);
  expect(unexpectedDownloads).toBe(0);
  expect(sent.map(body=>body.action)).toEqual(["status","export","export","export"]);
});

test("deep link opens a keyboard-editable matrix, reader exports stay separate and cross-group access is direct only",async({page})=>{
  await page.goto("/#agent-memory");
  await expect(page.getByTestId("memory-group-name")).toBeVisible();
  const zh=await page.locator("html").getAttribute("lang")==="zh-CN";
  await add(page,zh,"lab");
  await add(page,zh,"studio");
  await action(page,zh,"lab","Codex").selectOption("join");
  await action(page,zh,"lab","Claude Code").selectOption("reader");
  await action(page,zh,"studio","Claude Code").selectOption("join");
  await action(page,zh,"studio","DeepSeek Harness").selectOption("reader");
  await expect(page.getByTestId("memory-pair-result")).toContainText(zh?"只读":"Read only");
  await expect(page.getByTestId("memory-pair-result")).not.toContainText("studio");
  await page.getByRole("combobox",{name:zh?"第二个 Agent":"Second Agent"}).selectOption("deepseek-harness");
  await expect(page.getByTestId("memory-pair-result")).toContainText(zh?"没有共同组":"No shared group");
  await expect(page.getByTestId("memory-preview")).toHaveValue(/join lab --target claude-code --access read-only --dry-run/);
  await expect(page.getByTestId("memory-preview")).toHaveValue(/export studio --target deepseek-harness --access read-only/);
  await page.getByRole("button",{name:zh?"撤销":"Undo",exact:true}).click();
  await expect(action(page,zh,"studio","DeepSeek Harness")).toHaveValue("none");
  await page.reload();
  await expect(action(page,zh,"lab","Claude Code")).toHaveValue("reader");
  await expand(page,"commands");
  const download=page.waitForEvent("download");
  await page.getByTestId("memory-download-plan").click();
  const operations=JSON.parse(await readFile(await (await download).path(),"utf8")).operations;
  expect(operations).toEqual([{action:"join",group:"lab",target:"codex"},
    {action:"join",group:"lab",target:"claude-code",access:"read-only"},
    {action:"join",group:"studio",target:"claude-code"}]);
  for(const width of [320,390,768,1024,1440]){
    await page.setViewportSize({width,height:850});
    const dim=await page.locator(".mg-workspace").evaluate(el=>[el.scrollWidth,el.clientWidth]);
    expect(dim[0],"planner width "+width).toBeLessThanOrEqual(dim[1]+1);
  }
});

test("interactive example explains both directions without changing profiles or the saved draft",async({page})=>{
  let calls=0;
  page.on("request",request=>{if(request.url().endsWith("/api/agent-groups"))calls++;});
  const zh=await openPlanner(page);
  await sharedMode(page,zh).check();
  await add(page,zh,"work");
  await action(page,zh,"work","Codex").selectOption("reader");
  const saved=()=>page.evaluate(()=>localStorage.getItem("cortexdb-memory-groups-draft-v1"));
  await expect.poll(saved).toContain("readers");
  const before=await saved();
  const trigger=page.getByTestId("memory-example-open");
  await trigger.click();
  const dialog=page.getByRole("dialog",{name:zh?"交叉记忆示例":"Sharing example"});
  await expect(dialog).toBeVisible();
  const flow=dialog.getByTestId("memory-pair-flow");
  await expect(flow).toContainText(zh?"Codex 写入 → Claude Code 可读":"Codex writes → Claude Code can read");
  const access=(agent:string)=>dialog.getByRole("combobox",{name:"modeling "+agent,exact:true});
  await access("Claude Code").selectOption("join");
  await expect(flow).toContainText(zh?"双方均可读写":"Both can read and write");
  await access("Codex").selectOption("reader");
  await expect(flow).toContainText(zh?"Claude Code 写入 → Codex 可读":"Claude Code writes → Codex can read");
  await access("Claude Code").selectOption("reader");
  await expect(flow).toContainText(zh?"双方只能读取":"Both can only read");
  await dialog.getByRole("combobox",{name:zh?"第二个 Agent":"Second Agent"}).selectOption("deepseek-harness");
  await expect(dialog.getByTestId("memory-pair-result")).toContainText(zh?"没有共同组":"No shared group");
  for(const width of [320,390,768,1440]){
    await page.setViewportSize({width,height:800});
    expect(await dialog.evaluate(el=>el.scrollWidth<=el.clientWidth+1)).toBe(true);
  }
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(trigger).toBeFocused();
  await trigger.click();
  await expect(access("Codex")).toHaveValue("join");
  await dialog.getByRole("button",{name:zh?"关闭示例":"Close example"}).click();
  await expect(action(page,zh,"work","Codex")).toHaveValue("reader");
  expect(await saved()).toBe(before);
  expect(calls).toBe(0);
});

test("failed readback preserves access, disables stale receipts and requires a manual refresh",async({page})=>{
  const calls:string[]=[];
  let reads=0;
  await page.route("**/api/agent-groups",async route=>{
    const {action}=route.request().postDataJSON();
    calls.push(action);
    if(action==="status"){
      if(++reads===2)return route.fulfill({status:503,json:{ok:false}});
      return route.fulfill({json:{ok:true,status:{schema_version:1,scope:"resolved_profiles_only",groups:[],
        agents:[{agent:"codex",state:"present",private:"matching"}]}}});
    }
    if(action==="preview")return route.fulfill({json:{ok:true,receipt:"b".repeat(64)}});
    await route.fulfill({json:{ok:action==="apply"}});
  });
  const zh=await openPlanner(page),manager=page.getByTestId("memory-local-manager");
  await sharedMode(page,zh).check();await add(page,zh,"studio");
  const role=action(page,zh,"studio","Codex");
  await role.selectOption("reader");
  await page.getByTestId("memory-local-token").fill("a".repeat(64));
  await manager.getByRole("button",{name:zh?"连接并读取状态":"Connect and read status",exact:true}).click();
  const preview=page.getByTestId("memory-local-preview"), apply=page.getByTestId("memory-local-apply");
  await preview.click();
  await page.getByTestId("memory-local-confirm").check();
  await apply.click();
  await expect(page.getByTestId("memory-local-notice")).toContainText(zh?"回读失败":"Readback failed");
  await expect(role).toHaveValue("reader");
  await expect(preview).toBeDisabled();
  await expect(apply).toBeDisabled();
  await manager.getByRole("button",{name:zh?"刷新本机状态":"Refresh local status",exact:true}).click();
  await expect(preview).toBeEnabled();
  await expect(apply).toBeDisabled();
  expect(calls).toEqual(["status","preview","apply","status","status"]);
});
