/** Exercise actual launcher commands emitted by native agent config exports, without
 * touching personal profiles or needing a signed-in model. Native host parsing/approval
 * is not covered: the SDK opens each generated stdio process itself. */
import assert from "node:assert/strict";
import {spawnSync} from "node:child_process";
import {mkdtempSync,existsSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join,resolve,isAbsolute} from "node:path";
import {fileURLToPath} from "node:url";
import {Client} from "@modelcontextprotocol/sdk/client/index.js";
import {StdioClientTransport} from "@modelcontextprotocol/sdk/client/stdio.js";

const root=mkdtempSync(join(tmpdir(),"cortex-agent-exports-"));
const cli=fileURLToPath(new URL("../dist/cli.js",import.meta.url));
if(!existsSync(cli)) throw new Error("Run npm run build:cli first");
const targets=["claude-code","codex","cursor","windsurf","devin","cline","roo-code","copilot","continue","claude-desktop","gemini","qwen-code","kiro","opencode","opencode-v1","openclaw","hermes","continue-cli","langchain","deepseek-harness"];
const selected=process.argv.length>2?process.argv.slice(2):targets;
function decode(target,stdout){
  if(target==="codex"){
    // Only parse our own generated, bounded TOML fragment; not arbitrary client files.
    const command=JSON.parse(stdout.match(/^command = (.+)$/m)[1]);
    const args=JSON.parse(stdout.match(/^args = (.+)$/m)[1]);
    const env={};
    for(const line of stdout.split("\n")) if(/^CORTEXDB_[A-Z_]+ = /.test(line)){
      const [key,value]=line.split(/ = (.*)/s);
      env[key]=JSON.parse(value);
    }
    return {command,args,env};
  }
  const data=JSON.parse(stdout);
  if(target==="opencode"||target==="opencode-v1"){
    const server=target==="opencode"?data.mcp.servers.cortexdb:data.mcp.cortexdb;
    return {command:server.command[0],args:server.command.slice(1),env:server.environment};
  }
  if(target==="openclaw") return data.mcp.servers.cortexdb;
  if(target==="hermes") return data.mcp_servers.cortexdb;
  if (target === "deepseek-harness") {
    assert.equal(data.length, 1);
    const [plugin] = data[0].insert;
    assert.equal(data[0].insert.length, 1);
    assert.equal(plugin.id, "memory-cortexdb");
    assert.equal(plugin.name, "@deepseek-ai/dsh-mcp-client");
    assert.equal(plugin.config.serverName, "cortexdb");
    assert.equal(plugin.config.transport, "stdio");
    assert.equal(plugin.config.expandTemplates, false);
    assert.ok(isAbsolute(plugin.config.cwd));
    return plugin.config;
  }
  if(target==="langchain") return data.cortexdb;
  if(target==="continue-cli") return data.mcpServers[0];
  if(target==="cline") return data.mcpServers.cortexdb.transport;
  return data.mcpServers.cortexdb;
}
try{
  for(const target of selected){
    assert.ok(targets.includes(target),target);
    const db=join(root,`${target}.db`);
    const run=spawnSync(process.execPath,[cli,"mcp-config","--target",target,"--db",db,"--core-tools"],{
      encoding:"utf8",cwd:root,env:{...process.env,HOME:root,USERPROFILE:root,NO_COLOR:"1"},
    });
    assert.equal(run.status,0,target+" "+run.stderr);
    const entry=decode(target,run.stdout);
    assert.ok(isAbsolute(entry.command),target+" executable");
    assert.equal(entry.env.CORTEXDB_PATH,db);
    const client=new Client({name:"config-export-fixture",version:"1"});
    const transport=new StdioClientTransport({
      command:entry.command,args:entry.args,env:{...entry.env,HOME:root,USERPROFILE:root,CORTEXDB_NEURAL:"0"},
      cwd:entry.cwd ?? root,stderr:"ignore",
    });
    try{
      await client.connect(transport);
      const {tools}=await client.listTools();
      assert.equal(tools.length,8,target+" core tool count");
      const result=await client.callTool({name:"memory_manage",arguments:{op:"stats"}});
      assert.equal(result.isError===true,false,target+" statistics");
      assert.ok(existsSync(db),target+" selected DB created");
      console.log(JSON.stringify({target,tools:tools.length,stats:true,isolatedDb:true,scope:"SDK launching exact emitted command; not native host discovery"}));
    }finally{await client.close();}
  }
}finally{rmSync(root,{recursive:true,force:true});}
