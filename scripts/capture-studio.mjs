// Run against a disposable demo server only. Never capture user libraries or session codes.
import assert from "node:assert/strict";
import {seedSample} from "./studio-sample.mjs";
import {writeGallery} from "./gallery-manifest.mjs";
import {chromium} from "playwright";
const port=Number(process.argv[2]||3334);
assert(Number.isInteger(port)&&port>0&&port<65536);
const base="http://127.0.0.1:"+port;
await seedSample(port);
const browser=await chromium.launch({headless:true});
try{
const p=await browser.newPage({locale:"zh-CN",viewport:{width:1440,height:960}});
p.on("pageerror",e=>console.log(e.message.slice(0,130)));
p.on("console",m=>{if(m.type()==="error")console.log(m.text().slice(0,140))});
await p.goto(base+"/studio");
await p.locator(".st-message").first().waitFor({timeout:15000});
const shot=async name=>{
 await p.waitForTimeout(400);
 console.log(name,await p.evaluate(()=>[document.documentElement.scrollWidth,document.body.scrollHeight,document.querySelector(".st-messages")?.scrollHeight]));
 await p.screenshot({path:"docs/images/studio/studio-"+name+".png",animations:"disabled"});
};
await shot("chats");
await p.locator(".st-migration").click();
await p.locator(".mv-list").waitFor();
await shot("transfer");
await p.keyboard.press("Escape");
await p.getByRole("button",{name:"深色模式"}).click();await shot("night");
await p.getByRole("button",{name:"浅色模式"}).click();await p.getByRole("button",{name:"记忆网络",exact:true}).first().click();
await shot("map");
await p.locator(".st-language select").selectOption("en");
await shot("en");
await p.locator(".st-language select").selectOption("zh-CN");
await p.getByRole("button",{name:"编辑空间",exact:true}).click();await shot("edit");await p.keyboard.press("Escape");
await p.getByRole("button",{name:"接入 Agent",exact:true}).click();await shot("agents");
await p.getByRole("button",{name:/全部对话/}).click();await p.locator(".st-message").first().waitFor();
await p.setViewportSize({width:390,height:844});await shot("list");await p.locator(".st-thread").first().click();
await p.setViewportSize({width:390,height:960});await shot("mobile");
writeGallery("docs/images/studio");
}finally{await browser.close();}
