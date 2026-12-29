import {test,expect,type Page} from "@playwright/test";
import {mkdtemp,mkdir,rm,readFile,readdir} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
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
