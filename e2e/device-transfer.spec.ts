import {test,expect,type Page} from "@playwright/test";
import {mkdtemp,mkdir,rm,readFile,readdir} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {randomUUID} from "node:crypto";
import {start,terminate} from "./manager-fixture";

test("moving to a second device preserves chats, role drafts, local data and privacy",async({browser})=>{
  test.setTimeout(120000);
  const root=await mkdtemp(join(tmpdir(),"cortex-two-devices-"));
  const servers:Awaited<ReturnType<typeof start>>[]=[],pages:Page[]=[];
  const errors:string[]=[];
  const pass="demo-passphrase-🍉";
  async function open(device:string){
    const home=join(root,device);
    await mkdir(home);
    const server=await start(home,true);
    servers.push(server);
    const page=await browser.newPage({locale:"en-US",viewport:{width:1440,height:960}});
    pages.push(page);
    page.on("pageerror",err=>errors.push(err.message));
    page.on("request",request=>{
      if(request.url().includes("/studio/transfer")&&request.postDataBuffer()?.includes(pass))
        errors.push("Password sent to server");
    });
    await page.goto("http://127.0.0.1:"+server.port+"/studio#network");
    await page.locator(".st-connection").click();
    await page.locator('dialog input[type="password"]').fill(server.token);
    await page.locator("dialog .st-primary").click();
    await expect(page.locator("dialog")).toHaveCount(0);
    return page;
  }
  try{
    const from=await open("first");
    await from.locator(".st-title .st-primary").click();
    await from.locator("dialog .st-fields input").first().fill("Atelier");
    await from.getByRole("dialog").getByLabel("Codex",{exact:true}).selectOption("read-only");
    await from.locator("dialog .st-primary").click();
    await from.locator('.st-nav[title="Atelier"]').click();
    await from.locator(".st-new").click();
    await from.locator("dialog input").first().fill("跨设备测试");
    await from.locator("dialog .st-primary").click();
    await from.locator(".st-composer textarea").fill("Durable memo");
    await from.locator(".st-composer textarea").press("Enter");
    await expect(from.locator(".st-bubble")).toHaveText("Durable memo");
    await from.locator(".st-migration").click();
    const form=from.getByRole("dialog");
    await expect(form.getByRole("checkbox",{checked:true})).toHaveCount(1);
    await form.locator("input[type=password]").first().fill(pass);
    await form.locator("input[type=password]").last().fill(pass);
    const download=from.waitForEvent("download");
    await form.getByRole("button",{name:"Download backup"}).click();
    const backup=await download;
    const bytes=await readFile((await backup.path())!);
    expect(bytes.includes("Durable memo")).toBe(false);
    const to=await open("second");
    const modal=to.getByRole("dialog");
    const prepare=async()=>{
      await to.locator(".st-migration").click();
      await modal.getByText("Import memories",{exact:true}).click();
      await modal.locator("input[type=file]").setInputFiles({name:backup.suggestedFilename(),mimeType:"application/octet-stream",buffer:bytes});
    };
    await prepare();
    const input=modal.locator("input[type=password]");
    await input.fill("wrong passphrase");
    await modal.locator(".st-primary").click();
    await expect(modal.getByRole("alert")).toContainText("Wrong password");
    await input.fill(pass);
    await modal.locator(".st-primary").click();
    await expect(modal.getByRole("checkbox",{checked:true})).toHaveCount(1);
    await to.setViewportSize({width:390,height:844});
    expect(await modal.evaluate(d=>d.scrollWidth-d.clientWidth)).toBeLessThanOrEqual(1);
    await modal.locator(".st-primary").click();
    await expect(modal.getByRole("status")).toContainText("Restored · 1");
    await modal.locator(".st-primary").click();
    await to.setViewportSize({width:1440,height:960});
    await expect(to.locator(".st-roster")).toContainText("Read only");
    await to.locator('.st-nav[title="Atelier"]').click();
    await expect(to.locator(".st-thread b")).toHaveText("跨设备测试");
    await expect(to.locator(".st-bubble")).toHaveText("Durable memo");
    await prepare();
    await input.fill(pass);
    await modal.locator(".st-primary").click();
    await expect(modal.getByRole("checkbox")).toBeDisabled();
    await expect(modal.locator(".st-primary")).toBeDisabled();
    expect(await to.evaluate(()=>JSON.stringify(localStorage))).not.toContain(pass);
    // Reopen the restored library in a fresh server process without browser state.
    await terminate(servers[1].child);
    const home=join(root,"second");
    const reopened=await start(home,true);
    servers.push(reopened);
    const base="http://127.0.0.1:"+reopened.port;
    const groups=await readdir(join(home,".cortexdb","shared"));
    expect(groups).toHaveLength(1);
    const response=await fetch(base+"/api/studio",{method:"POST",
      headers:{Origin:base,Authorization:"Bearer "+reopened.token,"Content-Type":"application/json","Sec-Fetch-Site":"same-origin"},
      body:JSON.stringify({action:"list",group:groups[0]})});
    expect(response.status).toBe(200);
    expect((await response.json()).threads).toMatchObject([{title:"跨设备测试"}]);
    expect(errors).toEqual([]);
  }finally{
    for(const page of pages)await page.close().catch(()=>{});
    for(const s of servers)await terminate(s.child);
    await rm(root,{recursive:true,force:true,maxRetries:7,retryDelay:120});
  }
});

test("a lost response and a competing write only recheck unfinished libraries, then allow a named copy",async({browser})=>{
  test.setTimeout(120000);
  const root=await mkdtemp(join(tmpdir(),"cortex-recovery-"));
  const servers:Awaited<ReturnType<typeof start>>[]=[],pages:Page[]=[];
  const errors:string[]=[],requests:string[]=[];
  const pass="migration-fixture-test";
  async function open(device:string){
    const home=join(root,device);
    await mkdir(home);
    const server=await start(home,true);
    servers.push(server);
    const page=await browser.newPage({locale:"en-US",viewport:{width:1200,height:880}});
    pages.push(page);
    page.on("pageerror",err=>errors.push(err.message));
    const base="http://127.0.0.1:"+server.port;
    await page.goto(base+"/studio#network");
    await page.locator(".st-connection").click();
    await page.locator('dialog input[type="password"]').fill(server.token);
    await page.locator("dialog .st-primary").click();
    await expect(page.locator("dialog")).toHaveCount(0);
    const api=async(input:object)=>{
      const response=await fetch(base+"/api/studio",{method:"POST",
        headers:{Origin:base,Authorization:"Bearer "+server.token,"Content-Type":"application/json","Sec-Fetch-Site":"same-origin"},
        body:JSON.stringify(input)});
      expect(response.status).toBe(200);return response.json();
    };
    const put=(group:string,text:string)=>api({action:"start",group,id:randomUUID(),request:randomUUID(),title:text,lines:[{author:"me",text}]});
    const titles=async(group:string)=>(await api({action:"list",group})).threads.map((thread:{title:string})=>thread.title);
    return {page,put,titles};
  }
  try{
    const source=await open("source"),target=await open("target");
    await source.put("","Private note");
    await source.put("atelier","Atelier decision");
    await source.page.locator(".st-migration").click();
    const dialog=source.page.getByRole("dialog");
    await expect(dialog.getByRole("checkbox",{checked:true})).toHaveCount(2);
    await dialog.locator("input[type=password]").first().fill(pass);
    await dialog.locator("input[type=password]").last().fill(pass);
    const download=source.page.waitForEvent("download");
    await dialog.locator(".st-primary").click();
    const backup=await download;
    const file={name:backup.suggestedFilename(),mimeType:"application/octet-stream",buffer:await readFile((await backup.path())!)};
    const page=target.page,modal=page.getByRole("dialog"),submit=()=>modal.locator(".st-primary").click();
    const runs=new Set<string>();
    let drop=true,offline=true;
    await page.route("**/studio/transfer",async route=>{
      const headers=route.request().headers();
      const action=headers["x-cortex-action"];
      runs.add(headers["x-cortex-workspace"]??"");
      if(action==="restore"||action==="status"||action==="preview")requests.push(action+" "+(headers["x-cortex-libraries"]??""));
      if(action==="restore"&&drop){
        drop=false;await route.fetch();await route.abort();return;
      }
      if(action==="status"&&offline){
        offline=false;await route.abort();return;
      }
      await route.continue();
    });
    await page.locator(".st-migration").click();
    await modal.getByText("Import memories",{exact:true}).click();
    await modal.locator("input[type=file]").setInputFiles(file);
    await modal.locator("input[type=password]").fill(pass);
    await submit();
    await expect(modal.getByRole("checkbox",{checked:true})).toHaveCount(2);
    await target.put("atelier","New local conversation");
    await submit();
    await expect(modal.getByRole("status")).toContainText("Result unconfirmed");
    const retry=modal.getByRole("button",{name:"Recheck unfinished libraries"});
    await retry.click();
    await expect(modal.getByRole("status")).toContainText("Restored · 1");
    await expect(modal.getByRole("status")).toContainText("Already in use");
    await retry.click();
    await expect(modal.getByRole("checkbox")).toHaveCount(1);
    await expect(modal.getByRole("checkbox")).toBeDisabled();
    await modal.getByRole("button",{name:"Restore under a new name"}).click();
    await page.setViewportSize({width:320,height:680});
    const name=modal.getByRole("textbox",{name:"New library ID"});
    await name.fill("aux");
    await expect(modal.locator(".st-primary")).toBeDisabled();
    await name.fill("new-studio");
    await expect(modal.locator(".st-primary")).toContainText("Check destinations");
    await submit();
    await expect(modal.locator(".mv-target")).toContainText("#new-studio");
    await expect(modal.getByRole("checkbox")).toBeChecked();
    expect(await modal.evaluate(d=>d.scrollWidth-d.clientWidth)).toBeLessThanOrEqual(1);
    await submit();
    await expect(modal.getByRole("status")).toContainText("Restored · 2");
    expect(requests.filter(s=>s.startsWith("restore "))).toEqual(["restore current,shared:atelier","restore shared:atelier"]);
    expect(requests.filter(s=>s.startsWith("preview "))).toEqual(["preview ","preview shared:atelier","preview shared:atelier"]);
    expect(runs.size).toBe(1);
    expect([...runs][0]).toMatch(/^[a-f0-9]{32}$/);
    expect(await target.titles("")).toEqual(["Private note"]);
    expect(await target.titles("atelier")).toEqual(["New local conversation"]);
    expect(await target.titles("new-studio")).toEqual(["Atelier decision"]);
    expect(errors).toEqual([]);
  }finally{
    for(const page of pages)await page.close().catch(()=>{});
    for(const server of servers)await terminate(server.child);
    await rm(root,{recursive:true,force:true,maxRetries:7,retryDelay:120});
  }
});
