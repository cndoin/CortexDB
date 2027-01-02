import {test,expect,type Page} from "@playwright/test";
import {mkdtemp,mkdir,rm,readFile,writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {randomUUID} from "node:crypto";
import {readLaunchProfiles} from "../src/cli/studio-profiles";
import {start,terminate} from "./manager-fixture";

async function studio(page:Page,run:(root:string,token:string)=>Promise<void>){
  const root=await mkdtemp(join(tmpdir(),"cortex-studio-"));
  const errors:string[]=[];
  page.on("pageerror",e=>errors.push(e.message));
  let server:Awaited<ReturnType<typeof start>>|undefined;
  try{
    await mkdir(join(root,".codex"));
    await writeFile(join(root,".codex","config.toml"),"# synthetic fixture\n");
    await writeFile(join(root,".claude.json"),'{"mcpServers":{},"keep":true}\n');
    server=await start(root,true);
    const {port,token}=server;
    await page.goto("http://127.0.0.1:"+port+"/studio#network");
    await page.locator(".st-connection").click();
    await page.locator('dialog input[type="password"]').fill(token);
    await page.locator("dialog .st-primary").click();
    await expect(page.locator("dialog")).toHaveCount(0);
    await run(root,token);
    expect(await page.evaluate(()=>JSON.stringify([localStorage,sessionStorage]))).not.toContain(token);
    expect(page.url()).not.toContain(token);
    expect(errors).toEqual([]);
  }finally{
    await page.close().catch(()=>{});
    if(server)await terminate(server.child);
    await rm(root,{recursive:true,force:true,maxRetries:6,retryDelay:100});
  }
}

async function createSpace(page:Page,name:string,people:Record<string,"read-write"|"read-only">){
  await page.locator(".st-title .st-primary").click();
  const dialog=page.getByRole("dialog");
  await dialog.locator(".st-fields input").first().fill(name);
  for(const [agent,access] of Object.entries(people))
    await dialog.getByLabel(agent,{exact:true}).selectOption(access);
  await dialog.locator(".st-primary").click();
  await expect(page.locator(".st-sheet h2")).toHaveText(name);
}

async function overrideMode(page:Page,mode:{portable?:boolean;readOnly?:boolean}){
  await page.route("**/api/studio",async route=>{
    if(route.request().postDataJSON()?.action!=="mode")return route.continue();
    const response=await route.fetch();
    await route.fulfill({response,json:{...await response.json(),...mode}});
  });
}

test("Studio maps overlapping spaces, previews roles, applies to real fixture profiles and keeps manual targets separate",async({page})=>{
  await studio(page,async root=>{
    await page.locator(".st-title .st-primary").click();
    await page.getByTestId("studio-pair-preset").click();
    await expect(page.getByRole("combobox",{name:"Codex",exact:true})).toHaveValue("read-write");
    await expect(page.getByRole("combobox",{name:"Claude Code",exact:true})).toHaveValue("read-only");
    await page.keyboard.press("Escape");
    await expect(page.locator(".st-node-agent")).toHaveCount(0);
    await createSpace(page,"Atelier",{"MiniMax Code":"read-write","DeepSeek Harness":"read-write"});
    await createSpace(page,"Build",{"DeepSeek Harness":"read-write",Codex:"read-write","Claude Code":"read-only",Pi:"read-only"});
    await expect(page.locator(".st-roster .st-person")).toHaveCount(4);
    await page.getByTestId("open-links").click();
    await page.getByRole("button",{name:"Run checks"}).click();
    const proof=page.getByTestId("link-results");
    await expect(proof).toContainText("Isolated test passed");
    await expect(proof).toContainText("DeepSeek Harness → Codex");
    await expect(proof).toContainText("Codex → DeepSeek Harness");
    await expect(proof).toContainText("Read-only enforced");
    await expect(proof).toContainText("Control library stayed separate");
    await expect(proof).toContainText("Local registration unverified");
    await page.keyboard.press("Escape");
    await page.locator(".st-layers button").last().click();
    await expect(page.locator(".st-node-agent")).toHaveCount(0);
    await page.locator(".st-layers button").first().click();
    await expect(page.getByTestId("studio-pair")).toContainText("Atelier");
    await page.locator(".st-pair select").last().selectOption("codex");
    await expect(page.getByTestId("studio-pair")).toContainText("· 0");
    await page.locator(".st-pair select").first().selectOption("deepseek-harness");
    await expect(page.getByTestId("studio-pair")).toContainText("Build");
    await page.locator(".st-node-agent").filter({hasText:"DeepSeek Harness"}).click();
    await expect(page.locator(".st-focus")).toContainText("Atelier");
    await expect(page.locator(".st-focus")).toContainText("Build");
    await page.locator(".st-tabs button").filter({hasText:"Atelier"}).click();
    await expect(page.locator(".st-focus")).toHaveCount(0);
    await page.locator(".st-tabs button").filter({hasText:"Build"}).click();
    await page.locator(".st-sheet-actions .st-primary").click();
    const dialog=page.getByRole("dialog");
    await dialog.locator(".st-primary").click();
    await expect(dialog.getByRole("checkbox")).toBeVisible();
    const claude=async()=>JSON.parse(await readFile(join(root,".claude.json"),"utf8"));
    expect((await claude()).mcpServers).toEqual({});
    await dialog.getByRole("checkbox").check();
    await dialog.locator(".st-primary").click();
    await expect(dialog).toHaveCount(0);
    const result=await claude();
    expect(result.keep).toBe(true);
    expect(result.mcpServers["cortexdb-group-build"].env.CORTEXDB_READ_ONLY).toBe("1");
    expect(await readFile(join(root,".codex","config.toml"),"utf8")).toContain("cortexdb-group-build");
    await page.locator(".st-roster .st-person").filter({hasText:"Pi"}).click();
    await expect(dialog).toContainText("pi-mcp-adapter");
    expect((await dialog.locator("code").textContent())?.trim()).toContain("--access read-only");
  });
});

test("Studio conversation edits, import review, selective forwarding, export and recovery work against isolated SQLite files",async({page})=>{
  await studio(page,async()=>{
    await createSpace(page,"Atelier",{"MiniMax Code":"read-write","DeepSeek Harness":"read-write"});
    await createSpace(page,"Build",{Codex:"read-write","DeepSeek Harness":"read-write"});
    const nav=(title:string)=>page.locator('.st-nav[title="'+title+'"]').click();
    const dialog=page.getByRole("dialog");
    const save=()=>dialog.locator(".st-primary").click();
    const menu=async(label:string)=>{
      await page.getByRole("button",{name:"More actions"}).click();
      await page.locator(".st-pop").getByRole("button",{name:label,exact:true}).click();
    };
    await nav("Atelier");
    await page.locator(".st-new").click();
    await dialog.getByRole("textbox").fill("Draft");
    await save();
    await expect(page.locator(".st-head-name h2")).toHaveText("Draft");
    const textarea=page.locator(".st-composer textarea");
    await textarea.fill("A local draft");
    await textarea.press("Enter");
    await expect(page.locator(".st-bubble")).toHaveText("A local draft");
    await menu("Rename");
    await dialog.getByRole("textbox").fill("Decisions");
    await save();
    await expect(page.locator(".st-thread b")).toHaveText("Decisions");
    await menu("Pin");
    await expect(page.locator(".st-thread b svg")).toBeVisible();
    await menu("Archive");
    await save();
    await expect(page.locator(".st-thread")).toHaveCount(0);
    await nav("Archived");
    await expect(page.locator(".st-thread")).toHaveCount(1);
    await menu("Move to trash");
    await save();
    await expect(page.locator(".st-thread")).toHaveCount(0);
    await nav("Trash");
    await page.locator(".st-composer-area button").click();
    await expect(page.locator(".st-thread")).toHaveCount(0);
    await nav("Pinned");
    await expect(page.locator(".st-thread b")).toHaveText("Decisions");
    await nav("Atelier");
    await page.locator(".st-list-head").getByRole("button",{name:"Import conversation"}).click();
    const lines=[{role:"user",content:"Keep in Atelier"},{role:"system",content:"Exclude system"},
      {role:"assistant",content:"Share just this"},{role:"user",content:"Do not import"}];
    await dialog.locator("input[type=file]").setInputFiles({name:"handover.jsonl",mimeType:"application/json",
      buffer:Buffer.from(lines.map(x=>JSON.stringify(x)).join("\n"))});
    await expect(dialog.getByRole("checkbox")).toHaveCount(3);
    await dialog.getByRole("checkbox").last().uncheck();
    await save();
    await expect(page.locator(".st-bubble")).toHaveText(["Keep in Atelier","Share just this"]);
    await page.getByRole("button",{name:"Select messages",exact:true}).click();
    await page.locator(".st-message input").last().check();
    await page.locator(".st-selection .st-primary").click();
    await dialog.locator("select").selectOption("build");
    await expect(dialog.getByRole("checkbox")).toHaveCount(1);
    await save();
    await expect(page.locator(".st-list h1")).toHaveText("Build");
    await expect(page.locator(".st-bubble")).toHaveText("Share just this");
    const download=page.waitForEvent("download");
    await menu("Export conversation");
    await expect(dialog).toContainText("unencrypted");
    await save();
    const file=await (await download).path();
    const data=JSON.parse(await readFile(file!,"utf8"));
    expect(data.messages.map((m:{content:string})=>m.content)).toEqual(["Share just this"]);
    await nav("Atelier");
    await page.locator(".st-thread").filter({hasText:"handover"}).click();
    await expect(page.locator(".st-bubble")).toHaveCount(2);
    await page.getByRole("button",{name:"Correct this memory"}).last().click();
    await dialog.locator("textarea").fill("Updated after explicit review");
    await save();await expect(page.locator(".st-bubble").last()).toHaveText("Updated after explicit review");
    await nav("Build");
    await expect(page.locator(".st-bubble")).toHaveText("Share just this");
    await page.locator(".st-revised").filter({hasText:"Check source version"}).click();
    await expect(dialog).not.toContainText("Updated after explicit review");
    await dialog.getByRole("button",{name:"Compare locally"}).click();
    await expect(dialog.locator(".st-compare article p")).toHaveText(["Share just this","Updated after explicit review"]);
    await expect(page.locator(".st-bubble")).toHaveText("Share just this");
    await save();await expect(page.locator(".st-bubble")).toHaveText("Updated after explicit review");
    await nav("Atelier");
    await page.locator(".st-thread").filter({hasText:"handover"}).click();
    await page.setViewportSize({width:390,height:844});
    await page.locator(".st-return").click();
    await expect(page.locator(".st-list")).toBeVisible();
    await page.locator(".st-thread").first().click();
    await expect(page.locator(".st-detail")).toBeVisible();
    await page.reload();
    await expect(page.locator(".st-thread")).toHaveCount(0);
    await expect(page.locator(".st-loading")).toHaveCount(0);
    await expect(page.locator(".st-list")).toBeVisible();
  });
});

test("Studio catalog, all locales, persisted appearance and narrow navigation",async({page})=>{
  await page.goto("/studio#agents");
  const language=page.locator(".st-language select");
  await expect(page.locator(".st-agent-card")).toHaveCount(33);
  await page.locator(".st-catalog-tools input").fill("workbard");
  await expect(page.locator(".st-agent-card")).toHaveCount(1);
  await expect(page.locator(".st-agent-card")).toContainText("WorkBuddy");
  for(const code of ["zh-CN","en","ja","ko","de","fr","es","pt-BR"]){
    await language.selectOption(code);
    await expect(page.locator("html")).toHaveAttribute("lang",code);
    await expect(page.locator(".st-title h1")).not.toBeEmpty();
  }
  await language.selectOption("en");
  await page.getByRole("button",{name:"Dark mode"}).click();
  await page.reload();
  await expect(page.locator(".studio")).toHaveAttribute("data-night","true");
  for(const width of [1440,1024,768,390,320]){
    await page.setViewportSize({width,height:820});
    expect(await page.evaluate(()=>document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    expect(await page.locator(".st-page").evaluate(el=>el.scrollWidth-el.clientWidth)).toBeLessThanOrEqual(1);
  }
  await page.locator(".st-mobile-bar button").first().click();
  await page.locator('.st-nav[title="Memory network"]').click();
  await expect(page.locator(".st-title h1")).toHaveText("Memory network");
  await page.locator(".st-mobile-bar button").first().click();
  await expect(page.locator(".st-main")).toHaveAttribute("inert","");
  await page.setViewportSize({width:1280,height:850});
  await expect(page.locator(".st-main")).not.toHaveAttribute("inert","");
  await expect(page.getByRole("button",{name:"Device migration"})).toBeVisible();
});

test("Studio keeps reviewed messages, title and destination through a source change and local connection",async({page})=>{
  await studio(page,async(_root,token)=>{
    await createSpace(page,"Lab",{Codex:"read-write"});
    await page.reload(); // Opening a new session forgets the manager token.
    await page.locator('.st-nav[title="Conversations"]').click();
    await page.locator(".st-list-head").getByRole("button",{name:"Import conversation"}).click();
    const form=page.locator("dialog:has(.st-upload)");
    const file=form.locator("input[type=file]");
    await file.setInputFiles({name:"invalid.txt",mimeType:"text/plain",buffer:Buffer.from([0x80,0xff])});
    await expect(form.getByRole("alert")).toBeVisible();
    await expect(form.locator(".st-primary")).toBeDisabled();
    await file.setInputFiles({name:"cortexdb-export.json",mimeType:"application/json",buffer:Buffer.from(JSON.stringify({
      title:"Original title",messages:[{role:"user",content:"Excluded from Lab"},{role:"assistant",content:"Share in Lab"}]
    }))});
    await expect(form.getByRole("textbox")).toHaveValue("Original title");
    await form.getByRole("checkbox").first().uncheck();
    await form.locator("select").first().selectOption("kimi-code");
    await expect(form.getByRole("checkbox").first()).not.toBeChecked();
    await form.locator("select").last().selectOption("lab");
    await form.locator(".st-link").click();
    const connect=page.locator('dialog:has(input[type=password])');
    await connect.locator("input").fill(token);
    await connect.locator(".st-primary").click();
    await expect(connect).toHaveCount(0);
    await expect(form.locator("select").last()).toHaveValue("lab");
    await expect(form.getByRole("checkbox").first()).not.toBeChecked();
    await form.locator(".st-primary").click();
    await expect(page.locator(".st-head-name h2")).toHaveText("Original title");
    await expect(page.locator(".st-bubble")).toHaveText(["Share in Lab"]);
    await expect(page.locator(".st-by b")).toHaveText("Kimi Code");
    await page.reload();
    await page.locator('.st-nav[title="Lab"]').click();
    await connect.locator("input").fill(token);
    await connect.locator(".st-primary").click();
    await expect(page.locator(".st-list h1")).toHaveText("Lab");
    await expect(page.locator(".st-bubble")).toHaveText(["Share in Lab"]);
  });
});

test("Studio keeps unsent text on its conversation during sorting and navigation, pages and exports a long thread",async({page})=>{
  await studio(page,async()=>{
    const base=new URL(page.url()).origin;
    const write=async(input:object)=>{
      const response=await page.request.post(base+"/api/studio",{headers:{Origin:base},data:{group:"",request:randomUUID(),...input}});
      expect(response.ok()).toBeTruthy();
    };
    await write({action:"start",id:randomUUID(),title:"Older",lines:[]});
    const id=randomUUID();
    await write({action:"start",id,title:"Long",lines:Array.from({length:250},(_,i)=>({author:"me",text:"Message "+i}))});
    await write({action:"append",id,lines:[{author:"me",text:"Message 250"}]});
    await page.locator('.st-nav[title="Conversations"]').click();
    await expect(page.locator(".st-head-name h2")).toHaveText("Long");
    const input=page.locator(".st-composer textarea");
    await input.fill("Still editing");
    await page.locator(".st-list-head").getByRole("button",{name:/Sort/}).click();
    await expect(page.locator(".st-thread b").first()).toHaveText("Older");
    await expect(page.locator(".st-head-name h2")).toHaveText("Long");
    await expect(input).toHaveValue("Still editing");
    await page.locator('.st-nav[title="Connect agents"]').click();
    await page.locator('.st-nav[title="Conversations"]').click();
    await expect(input).toHaveValue("Still editing");
    await page.locator(".st-feed").getByRole("button",{name:"Load more"}).click();
    await page.getByRole("button",{name:"Earlier messages"}).click();
    await expect(page.locator(".st-bubble")).toHaveText(["Message 0"]);
    await page.getByRole("button",{name:"Newer messages"}).click();
    await expect(page.locator(".st-bubble").last()).toHaveText("Message 250");
    await expect(input).toHaveValue("Still editing");
    await page.getByRole("button",{name:"More actions"}).click();
    const file=page.waitForEvent("download");
    await page.getByRole("button",{name:"Export conversation"}).click();
    await page.getByRole("dialog").locator(".st-primary").click();
    const path=await (await file).path();
    const data=JSON.parse(await readFile(path!,"utf8"));
    expect(data.messages.map((m:{content:string})=>m.content)).toEqual(Array.from({length:251},(_,i)=>"Message "+i));
  });
});

test("Studio reports a failed browser draft write and keeps the form open",async({page})=>{
  await page.addInitScript(()=>{
    const save=Storage.prototype.setItem;
    Storage.prototype.setItem=function(key:string,value:string){
      if(key==="cortex.studio.spaces.v1")throw new DOMException("Storage full","QuotaExceededError");
      save.call(this,key,value);
    };
  });
  await page.goto("/studio#network");
  await page.locator(".st-title .st-primary").click();
  const form=page.getByRole("dialog");
  await form.locator(".st-fields input").first().fill("Unsaved");
  await form.locator(".st-primary").click();
  await expect(form.getByRole("alert")).toContainText("Draft not saved");
  await expect(form.locator(".st-fields input").first()).toHaveValue("Unsaved");
  await expect(page.locator('.st-nav[title="Unsaved"]')).toHaveCount(0);
});

test("Studio generates a group ID for a Chinese name and guides portable users through a missing profile",async({page})=>{
  await overrideMode(page,{portable:true});
  await studio(page,async()=>{
    await createSpace(page,"新产品设计",{WorkBuddy:"read-only"});
    await expect(page.locator(".st-sheet .st-tip").first()).toContainText(/#space-[a-f0-9]{8}/);
    await page.locator(".st-sheet-actions .st-primary").click();
    const dialog=page.getByRole("dialog");
    await expect(dialog.locator(".st-warning")).toContainText("--create");
    await dialog.locator(".st-person").filter({hasText:"WorkBuddy"}).click();
    await expect(dialog).toContainText("runtime");
    await expect(dialog.locator("code")).toHaveText(/^npm run --silent cli -- memory-group join space-[a-f0-9]{8} --target workbuddy --access read-only --create --dry-run$/);
  });
});

test("Studio with a read-only library keeps search available and hides write actions",async({page})=>{
  await overrideMode(page,{readOnly:true});
  await page.goto("/studio");
  await expect(page.locator(".st-new")).toBeDisabled();
  await expect(page.locator(".st-migration")).toBeDisabled();
  await expect(page.locator(".st-list-head input")).toBeEditable();
  await expect(page.locator(".st-list-foot,.st-composer")).toHaveCount(0);
  await expect(page.getByRole("button",{name:"Import conversation"})).toHaveCount(0);
});

test("Studio returns to the device transfer on a narrow screen after connecting",async({page})=>{
  await studio(page,async(_root,token)=>{
    // Keep this navigation test independent of transfer data and file selection.
    await page.route("**/studio/transfer",route=>route.fulfill({json:{libraries:[]}}));
    await page.setViewportSize({width:320,height:568});
    await page.reload();
    await page.locator(".st-mobile-bar button").first().click();
    await page.locator(".st-migration").click();
    const dialog=page.getByRole("dialog",{name:"Device migration"});
    await expect(dialog).toBeVisible();
    await dialog.locator(".st-link").click();
    await page.locator('dialog input[type="password"]').fill(token);
    await page.locator("dialog .st-primary").click();
    await expect(dialog).toBeVisible();
    await expect(dialog.locator(".st-link")).toHaveCount(0);
    expect(await dialog.evaluate(el=>el.scrollWidth-el.clientWidth)).toBeLessThanOrEqual(1);
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    await expect(page.locator(".st-main")).not.toHaveAttribute("inert","");
  });
});

test("a private draft survives Studio → Inspector → back, a group correction, suspension and permanent disposal",async({page})=>{
  await studio(page,async(_root,token)=>{
    await createSpace(page,"Product",{Codex:"read-write","DeepSeek Harness":"read-write"});
    const dialog=page.getByRole("dialog"),input=page.locator(".st-composer textarea");
    const save=()=>dialog.locator(".st-primary").click();
    const menu=async(name:string)=>{
      await page.getByRole("button",{name:"More actions"}).click();
      await page.locator(".st-pop").getByRole("button",{name,exact:true}).click();
    };
    await page.locator('.st-nav[title="Product"]').click();
    await page.locator(".st-new").click();
    await dialog.getByRole("textbox").fill("Release notes");
    await save();
    const original="订单服务的请求超时是30秒。",changed="更正：订单服务的请求超时改为90秒。";
    await input.fill(original);await input.press("Enter");
    await page.getByRole("button",{name:"Bookmark memory"}).click();
    await expect(page.getByRole("button",{name:"Remove bookmark"})).toHaveCount(1);
    const draft="UNSENT-"+randomUUID();
    await input.fill(draft);
    await page.locator('a.st-nav[href="/"]').click();
    await expect(page.getByTestId("workspace-current")).toBeVisible();
    expect(page.url()).not.toContain(draft);
    expect(await page.evaluate(()=>JSON.stringify([localStorage,sessionStorage]))).not.toContain(draft);
    await page.locator("a.studio-entry").click();
    await expect(input).toHaveValue(draft);
    await expect(page.locator(".st-list h1")).toHaveText("Product");
    await expect(page.locator(".st-head-name h2")).toHaveText("Release notes");
    await input.fill(changed);await input.press("Enter");
    await expect(dialog).toContainText(original);
    await expect(dialog.locator("textarea")).toHaveValue(changed);
    await save();
    await expect(page.locator(".st-bubble")).toHaveText([changed]);
    await page.locator(".st-by .st-revised").click();
    await expect(dialog.locator("article p")).toHaveText([changed,original]);
    await page.keyboard.press("Escape");
    await menu("Pause agent retrieval");await save();
    await expect(page.locator(".st-pause-notice")).toContainText("Retrieval paused");
    await expect(page.locator(".st-bubble")).toHaveText([changed]);
    await page.locator(".st-pause-notice button").click();await save();
    await expect(page.locator(".st-pause-notice")).toHaveCount(0);
    await input.fill(draft);
    await menu("Keep draft in this tab");await save();
    await page.reload();
    await expect(dialog.locator('input[type="password"]')).toBeVisible();
    await expect(page.locator(".st-bubble")).toHaveCount(0);
    await dialog.locator('input[type="password"]').fill(token);await save();
    await expect(input).toHaveValue(draft);
    await input.fill("");
    expect(await page.evaluate(()=>JSON.stringify(sessionStorage))).not.toContain(draft);
    await menu("Move to trash");await save();
    await page.locator('.st-nav[title="Trash"]').click();
    await menu("Permanently delete conversation");
    await expect(dialog.locator(".st-primary")).toBeDisabled();
    const phrase=await dialog.locator("code").innerText();
    await dialog.getByRole("textbox").fill(phrase);await save();
    await expect(page.locator(".st-thread")).toHaveCount(0);
  });
});

test("full search jumps past the latest 80 and a 251-message JSON round trip is resumable and preserves the first bookmark",async({page})=>{
  await studio(page,async()=>{
    await page.locator('.st-nav[title="Conversations"]').click();
    const dialog=page.getByRole("dialog");
    const save=()=>dialog.locator(".st-primary").click();
    const lines=Array.from({length:251},(_,i)=>({role:"assistant",author:"codex",at:new Date(Date.UTC(2025,10,1,0,0,i)).toISOString(),
      content:i?"Long thread #"+i:"雪豹设计说明 · Review.pdf",saved:i===0}));
    const raw=JSON.stringify({format:"cortexdb.conversation",version:1,title:"Brief",messages:lines});
    await page.locator(".st-list-head").getByRole("button",{name:"Import conversation"}).click();
    await dialog.locator('input[type="file"]').setInputFiles({name:"Brief.json",mimeType:"application/json",buffer:Buffer.from(raw)});
    await expect(dialog.getByRole("checkbox")).toHaveCount(40);
    let interrupted=false;
    await page.route("**/api/studio",async route=>{
      const b=route.request().postDataJSON();
      if(!interrupted&&b.action==="import"&&b.part===1){
        interrupted=true;
        await route.fetch();await route.abort();return;
      }
      await route.continue();
    });
    await save();
    await expect(dialog.getByRole("alert")).toBeVisible();
    await save();
    await expect(page.locator(".st-bubble")).toHaveCount(80);
    await page.keyboard.press("Control+k");
    await dialog.getByRole("searchbox").fill("雪豹");
    await expect(dialog.locator(".st-hit")).toHaveCount(1);
    await dialog.locator(".st-hit").click();
    await expect(page.locator('.st-message[data-located="true"] .st-bubble')).toContainText("Review.pdf");
    await page.getByRole("button",{name:"More actions"}).click();
    await page.getByRole("button",{name:"Export conversation"}).click();
    const download=page.waitForEvent("download");await save();
    const path=await (await download).path();
    const result=JSON.parse(await readFile(path!,"utf8"));
    expect(result.messages).toEqual(lines);
  });
});

test("Studio and Inspector resolve a corrected memory back to its original private conversation",async({page})=>{
  await studio(page,async()=>{
    await page.locator('.st-nav[title="Conversations"]').click();
    const dialog=page.getByRole("dialog");
    await page.locator(".st-new").click();
    await dialog.getByRole("textbox").fill("Store origin");
    await dialog.locator(".st-primary").click();
    const field=page.locator(".st-composer textarea");
    await field.fill("Edition one");await field.press("Enter");
    await expect(page.locator(".st-bubble")).toHaveText("Edition one");
    await page.locator('a.st-nav[href="/"]').click();
    await page.getByTestId("tab-timeline").click();
    await page.getByRole("button",{name:"Correct",exact:true}).click();
    await page.getByLabel("Corrected memory").fill("Edition two");
    await page.getByRole("button",{name:"Save correction"}).click();
    await page.getByRole("button",{name:"Inspect memory source"}).first().click();
    await expect(page.getByTestId("graph-evidence")).toContainText("Correction");
    await page.getByRole("button",{name:"Previous version",exact:true}).click();
    await expect(page.getByTestId("graph-detail").getByRole("heading")).toHaveText("Edition one");
    await page.getByRole("button",{name:"Open in conversation"}).click();
    await expect(page.locator(".st-head-name h2")).toHaveText("Store origin");
    await expect(page.locator(".st-bubble")).toHaveText("Edition two");
    await expect(page.locator(".st-toast")).toContainText("current revision");
    expect(page.url()).not.toContain("Edition");
  });
});

test("Switching client profiles scopes plan receipts and leaves the other Codex file untouched",async({page})=>{
  const home=await mkdtemp(join(tmpdir(),"cortex-profiles-"));
  let server:Awaited<ReturnType<typeof start>>|undefined;
  const file=join(home,"profiles.json"),profile=(name:string)=>join(home,name),original="# managed fixture\n";
  try{
    for(const name of ["work","personal"]){
      await mkdir(profile(name));await writeFile(join(profile(name),"config.toml"),original);
    }
    await writeFile(file,JSON.stringify({work:{codex:profile("work")},personal:{codex:profile("personal")}}));
    server=await start(home,true,JSON.stringify(readLaunchProfiles(file)));
    const {token,port}=server;
    await page.goto("http://127.0.0.1:"+port+"/studio#network");
    await page.locator(".st-connection").click();
    await page.locator('dialog input[type="password"]').fill(token);
    await page.locator("dialog .st-primary").click();
    const select=page.locator(".st-profile select");
    await select.selectOption("work");
    await expect(select).toHaveValue("work");
    await createSpace(page,"Design",{Codex:"read-write"});
    const dialog=page.getByRole("dialog");
    await page.locator(".st-roster button").first().click();
    await expect(dialog).toContainText("Preview and apply shared access");
    await expect(dialog).not.toContainText("cortexdb memory-group");
    await page.keyboard.press("Escape");
    await page.locator(".st-layers button").nth(1).click();
    await expect(page.locator(".st-roster .st-person")).toHaveCount(0);
    await page.locator(".st-sheet-actions .st-primary").click();
    await dialog.locator(".st-primary").click();
    await dialog.getByRole("checkbox").check();
    await dialog.locator(".st-primary").click();await expect(dialog).toHaveCount(0);
    expect(await readFile(join(profile("work"),"config.toml"),"utf8")).toContain("cortexdb-group-design");
    expect(await readFile(join(profile("personal"),"config.toml"),"utf8")).toBe(original);
    await select.selectOption("personal");
    await expect(select).toHaveValue("personal");await expect(page.locator(".st-node-agent")).toHaveCount(0);
    await select.selectOption("work");
    await expect(page.locator(".st-node-agent")).toHaveCount(1);
    await page.locator(".st-layers button").nth(1).click();
    await expect(page.locator(".st-node-agent")).toHaveCount(1);
    expect(await page.evaluate(()=>JSON.stringify(localStorage))).not.toContain(home);
  }finally{
    await page.close();if(server)await terminate(server.child);
    await rm(home,{recursive:true,force:true,maxRetries:5});
  }
});
