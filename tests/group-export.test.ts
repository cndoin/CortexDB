import { it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseToml } from "smol-toml";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { renderGroupExport } from "../src/cli/group-export.js";
import { injectJsonServer, injectTomlServer, type ServerEntry } from "../src/cli/config-writer.js";

const targets = [
  "claude-code", "codex", "cursor", "windsurf", "devin", "cline", "roo-code",
  "copilot", "continue", "gemini", "qwen-code", "kiro", "opencode", "claude-desktop",
  "openclaw", "hermes", "langchain", "continue-cli", "opencode-v1", "deepseek-harness", "zed", "amp", "lm-studio", "vscode",
];
const name = "cortexdb-group-studio-a";
type Launch = { command: string; args: string[]; env: Record<string,string> };

function extract(target:string, output:string, id:string): Launch {
  const config:any = target === "codex" ? parseToml(output) : JSON.parse(output);
  let value:any;
  switch (target) {
    case "codex": value = config.mcp_servers[id]; break;
    case "deepseek-harness":
      assert.equal(config.length,1);assert.equal(config[0].insert.length,1);
      assert.equal(config[0].insert[0].id,`memory-${id}`);
      assert.equal(config[0].insert[0].config.serverName,id);
      value = config[0].insert[0].config;break;
    case "hermes": value = config.mcp_servers[id];break;
    case "langchain": value = config[id];break;
    case "continue-cli":
      assert.equal(config.mcpServers.length,1);
      value = config.mcpServers.find((row:any)=>row.name === id);break;
    case "opencode":
    case "opencode-v1": {
      const o = target === "opencode" ? config.mcp.servers[id] : config.mcp[id];
      assert.equal(o.type,"local");
      value = {command:o.command[0],args:o.command.slice(1),env:o.environment};break;
    }
    case "openclaw": value = config.mcp.servers[id];break;
    case "zed": value = config.context_servers[id];break;
    case "amp": value = config["amp.mcpServers"][id];break;
    case "vscode": value = config.servers[id];assert.equal(value.type,"stdio");break;
    case "cline": value = config.mcpServers[id].transport;assert.equal(value.type,"stdio");break;
    default: value = config.mcpServers[id];
  }
  assert.ok(value, target + " missing named registration");
  return {command:value.command,args:value.args,env:{...value.env}};
}

it("all 24 exported native shapes are additive and preserve Unicode, spaces and Windows backslashes", () => {
  for (const entry of [
    {command:"/tmp/node",args:["/tmp/中文 space/server.js"],env:{CORTEXDB_PATH:"/tmp/共享 studio/.cortexdb/shared/studio-a/memory.db",CORTEXDB_TOOL_PROFILE:"core",CORTEXDB_AGENT_GROUP:"studio-a"}},
    {command:"C:\\Program Files\\nodejs\\node.exe",args:["C:\\用户目录\\中文 space\\server.js"],env:{CORTEXDB_PATH:"C:\\用户目录\\共享 studio\\.cortexdb\\shared\\studio-a\\memory.db",CORTEXDB_TOOL_PROFILE:"core",CORTEXDB_AGENT_GROUP:"studio-a"}},
  ]) {
    for (const target of targets) {
      const output = renderGroupExport(target,name,entry);
      assert.equal(output, renderGroupExport(target,name,entry), target + " not deterministic");
      assert.deepEqual(extract(target,output,name),entry,target);
      // No private legacy registration, but named group may be merged with it.
      const parsed:any = target === "codex" ? parseToml(output) : JSON.parse(output);
      assert.ok(!JSON.stringify(parsed).includes('"cortexdb":'), target + " overwrites private registration");
    }
    const dshRow = JSON.parse(renderGroupExport("dsh",name,entry))[0].insert[0];
    assert.equal(dshRow.name,"@deepseek-ai/dsh-mcp-client");
    assert.equal(dshRow.config.expandTemplates,false);
    assert.equal(dshRow.config.cwd,entry.args[0].replace(/[\\/]server\.js$/,""));
    assert.notEqual(dshRow.id,JSON.parse(renderGroupExport("dsh","cortexdb-group-studio-b",{...entry,env:{...entry.env,CORTEXDB_PATH:entry.env.CORTEXDB_PATH.replace("studio-a","studio-b"),CORTEXDB_AGENT_GROUP:"studio-b"}}))[0].insert[0].id);
  }
});

it("TOML / JSON named group merges preserve private and other group registrations and are idempotent",()=>{
  const entry:ServerEntry={command:"/tmp/node",args:["/tmp/server.js"],env:{CORTEXDB_PATH:"/tmp/private/memory.db"}};
  const other={...entry,env:{CORTEXDB_PATH:"/tmp/shared/b/memory.db"}};
  const desired={...entry,env:{CORTEXDB_PATH:"/tmp/shared/a/memory.db"}};
  for(const writer of [injectJsonServer,injectTomlServer]){
    const privateConfig=writer(null,"cortexdb",entry).content;
    const already=writer(privateConfig,"cortexdb-group-studio-b",other).content;
    const merged=writer(already,name,desired).content;
    assert.equal(writer(merged,name,desired).changed,false);
    const parsed:any=writer===injectTomlServer?parseToml(merged):JSON.parse(merged);
    const servers=writer===injectTomlServer?parsed.mcp_servers:parsed.mcpServers;
    assert.deepEqual(Object.keys(servers).sort(),["cortexdb","cortexdb-group-studio-a","cortexdb-group-studio-b"]);
    assert.equal(servers.cortexdb.env.CORTEXDB_PATH,entry.env!.CORTEXDB_PATH);
    assert.equal(servers["cortexdb-group-studio-b"].env.CORTEXDB_PATH,other.env.CORTEXDB_PATH);
    assert.equal(servers[name].env.CORTEXDB_PATH,desired.env.CORTEXDB_PATH);
  }
});

it("invalid or dangerous names, paths, and DSH runners fail closed",()=>{
  const entry={command:"/tmp/node",args:["/tmp/server.js"],env:{CORTEXDB_PATH:"/tmp/.cortexdb/shared/studio-a/memory.db",CORTEXDB_AGENT_GROUP:"studio-a",CORTEXDB_TOOL_PROFILE:"core"}};
  for(const bad of ["cortexdb","cortexdb-group-","cortexdb-group-../secret","cortexdb-group-con","cortexdb-group-foo.bar","cortexdb-group-UPPER","cortexdb-group-under_score","cortexdb-group-"+"a".repeat(18)]){
    assert.throws(()=>renderGroupExport("codex",bad,entry));
  }
  for(const path of ["",":memory:","../../relative.db","C:relative.db"]){
    assert.throws(()=>renderGroupExport("codex",name,{...entry,env:{...entry.env,CORTEXDB_PATH:path}}));
  }
  assert.throws(()=>renderGroupExport("codex",name,{...entry,env:{...entry.env,CORTEXDB_AGENT_GROUP:"studio-b"}}));
  assert.throws(()=>renderGroupExport("codex",name,{...entry,env:{...entry.env,CORTEXDB_TOOL_PROFILE:"all"}}));
  assert.throws(()=>renderGroupExport("codex",name,{...entry,env:{CORTEXDB_PATH:entry.env.CORTEXDB_PATH}}));
  assert.throws(()=>renderGroupExport("codex",name,{...entry,env:{...entry.env,CORTEXDB_PATH:"/tmp/.cortexdb/shared/studio-b/memory.db"}}));
  const max = "a".repeat(17);
  assert.equal(JSON.parse(renderGroupExport("dsh","cortexdb-group-"+max,{...entry,env:{...entry.env,
    CORTEXDB_AGENT_GROUP:max,CORTEXDB_PATH:"/tmp/.cortexdb/shared/"+max+"/memory.db"}}))[0].insert[0].config.serverName.length,32);
  assert.throws(()=>renderGroupExport("not-a-client",name,entry));
  assert.throws(()=>renderGroupExport("all",name,entry));
  assert.throws(()=>renderGroupExport("dsh",name,{...entry,command:"npx",args:["tsx","/tmp/server.ts"]}));
});

it("group exports launch actual distinct MCP stdio servers; selected group shares and unrelated group cannot retrieve", {timeout:90000}, async()=>{
  const root=mkdtempSync(join(tmpdir(),"cortex-group-export-中文 space-"));
  const compiled=fileURLToPath(new URL("../dist/mcp/server.js",import.meta.url));
  const source=fileURLToPath(new URL("../src/mcp/server.ts",import.meta.url));
  const args=existsSync(compiled)?[compiled]:["--import",import.meta.resolve("tsx"),source];
  const clients=new Set<Client>();
  const cleanEnv=Object.fromEntries(Object.entries(process.env).filter(([key,value])=>!key.startsWith("CORTEXDB_")&&value!==undefined)) as Record<string,string>;
  async function connect(target:string, id:string, file:string):Promise<Client>{
    const entry=extract(target,renderGroupExport(target,id,{command:process.execPath,args,env:{CORTEXDB_PATH:file,CORTEXDB_AGENT_GROUP:id.slice("cortexdb-group-".length),CORTEXDB_TOOL_PROFILE:"core",CORTEXDB_NEURAL:"0"}}),id);
    const client=new Client({name:"group-export-fixture",version:"1"});
    clients.add(client);
    await client.connect(new StdioClientTransport({...entry,env:{...cleanEnv,...entry.env},stderr:"ignore"}));
    return client;
  }
  async function invoke(client:Client, method:string, args:Record<string,unknown>){
    const result=await client.callTool({name:method,arguments:args});
    assert.notEqual(result.isError,true,JSON.stringify(result.content));
    return JSON.parse((result.content as {text:string}[])[0].text);
  }
  const lookup=async(client:Client)=>(await invoke(client,"memory_search",{query:"fixture unique group marker",topic:"group-export",top_k:10})).ranked.map((row:any)=>row.content);
  try{
    const shared=join(root,".cortexdb","shared","studio-a","memory.db"), independent=join(root,".cortexdb","shared","studio-b","memory.db");
    const codex=await connect("codex",name,shared);
    const hermes=await connect("hermes",name,shared);
    const independentClaude=await connect("claude-code","cortexdb-group-studio-b",independent);
    const claude=await connect("claude-code",name,shared);
    const all=[hermes,claude];
    for (const target of ["zed","amp","lm-studio","vscode"]) all.push(await connect(target,name,shared));
    if(existsSync(compiled)) all.push(await connect("deepseek-harness",name,shared));
    await invoke(codex,"memory_write",{content:"fixture unique group marker",topic:"group-export"});
    for(const client of all) assert.deepEqual(await lookup(client),["fixture unique group marker"]);
    assert.deepEqual(await lookup(independentClaude),[]);
  }finally{
    await Promise.allSettled([...clients].map(client=>client.close()));
    rmSync(root,{recursive:true,force:true,maxRetries:6,retryDelay:200});
  }
});
