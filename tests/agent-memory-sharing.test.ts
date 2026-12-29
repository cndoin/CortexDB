import { it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "smol-toml";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { agentMemoryPath } from "../src/cli/memory-scope.js";
import { resolveUiOptions } from "../src/cli/main.js";

it("scope selection is deterministic, strict, and allows explicit isolation over inherited overrides", () => {
  const env = { CORTEXDB_PATH: "/example/shared.db" };
  const isolated = new Map<string,string|true>([["isolated",true]]);
  const group = new Map<string,string|true>([["share-group","team"]]);
  assert.notEqual(agentMemoryPath("codex",isolated,env), agentMemoryPath("claude-code",isolated,env));
  assert.equal(agentMemoryPath("codex",group,env), agentMemoryPath("claude-code",group,{}));
  assert.notEqual(agentMemoryPath("codex",group,env),agentMemoryPath("codex",isolated,env));
  for (const invalid of ["../../x","con","prn","aux","nul","com1","lpt9",""]) assert.throws(() => agentMemoryPath("codex",new Map([["share-group",invalid]]),{}));
  assert.throws(() => agentMemoryPath("codex",new Map([["share-group","team"],["db","file"]]),{}));
  assert.throws(() => agentMemoryPath("codex",new Map<string,string|true>([["share-group","team"],["isolated",true]]),{}));
  const ui = resolveUiOptions(new Map<string,string|true>([["target","codex"],["isolated",true]]),[],env);
  assert.ok(ui.ok);if(ui.ok) assert.equal(ui.dbPath,agentMemoryPath("codex",isolated,env));
  const sharedUi=resolveUiOptions(group,[],env);
  assert.ok(sharedUi.ok);if(sharedUi.ok) assert.equal(sharedUi.dbPath,agentMemoryPath("codex",group,env));
});

type Entry = { command:string; args:string[]; env:Record<string,string> };
it("actual MCP processes keep private memories separate; selected group shares live corrections, then detaches", {timeout:90000}, async () => {
  const home=mkdtempSync(join(tmpdir(),"cortex-agent-sharing-"));
  const clients = new Set<Client>();
  const env = Object.fromEntries(Object.entries(process.env).filter(([k,v])=>v!==undefined && !k.startsWith("CORTEXDB_"))) as NodeJS.ProcessEnv & Record<string,string>;
  Object.assign(env,{NODE_ENV:"test",HOME:home,USERPROFILE:home,APPDATA:home,CODEX_HOME:join(home,".codex"),CLAUDE_CONFIG_DIR:home,NO_COLOR:"1",CORTEXDB_NEURAL:"0"});
  const claudeConfig=join(home,".claude.json"),codexConfig=join(home,".codex","config.toml");
  mkdirSync(join(home,".codex"));writeFileSync(claudeConfig,'{"mcpServers":{}}');writeFileSync(codexConfig,"# fixture\n");
  const cli=fileURLToPath(new URL("../src/cli-entry.ts",import.meta.url));
  function run(...args:string[]) {
    const r=spawnSync(process.execPath,["--import",import.meta.resolve("tsx"),cli,...args],{cwd:home,env,encoding:"utf8",timeout:15000});
    assert.equal(r.status,0,r.stdout+r.stderr);return r.stdout;
  }
  function installed(target:"codex"|"claude-code",...scope:string[]):Entry {
    run("install","--target",target,...scope);
    return target === "codex"
      ? (parse(readFileSync(codexConfig,"utf8")) as any).mcp_servers.cortexdb
      : JSON.parse(readFileSync(claudeConfig,"utf8")).mcpServers.cortexdb;
  }
  function third(...scope:string[]):Entry {
    // CI builds the compiled server before tests; source-only runs still exercise the
    // Hermes export shape when the DSH compiled launcher is not present.
    if (existsSync(fileURLToPath(new URL("../dist/mcp/server.js",import.meta.url)))) {
      return JSON.parse(run("mcp-config","--target","deepseek-harness",...scope))[0].insert[0].config;
    }
    return JSON.parse(run("mcp-config","--target","hermes",...scope)).mcp_servers.cortexdb;
  }
  async function connect(entry:Entry) {
    const client=new Client({name:"agent-scope-fixture",version:"1"});
    clients.add(client);
    await client.connect(new StdioClientTransport({command:entry.command,args:entry.args,env:{...env,...entry.env},stderr:"ignore"}));
    return client;
  }
  async function close(client:Client){await client.close();clients.delete(client);}
  async function call(client:Client,name:string,args:Record<string,unknown>) {
    const r=await client.callTool({name,arguments:args});
    assert.notEqual(r.isError,true,JSON.stringify(r.content));
    return JSON.parse((r.content as {text:string}[])[0].text);
  }
  async function search(client:Client,topic:string) {
    const r=await call(client,"memory_search",{query:"synthetic memory",topic,top_k:30});
    return r.ranked.map((x:{content:string})=>x.content);
  }
  const group=["--share-group","studio"];
  try {
    const e1=installed("codex"),e2=installed("claude-code"),e3=third();
    assert.equal(new Set([e1,e2,e3].map(e=>e.env.CORTEXDB_PATH)).size,3);
    const c1=await connect(e1),c2=await connect(e2),c3=await connect(e3);
    await call(c1,"memory_write",{content:"synthetic memory private codex",topic:"scope-fixture"});
    await call(c2,"memory_write",{content:"synthetic memory private claude",topic:"scope-fixture"});
    assert.deepEqual(await search(c1,"scope-fixture"),["synthetic memory private codex"]);
    assert.deepEqual(await search(c2,"scope-fixture"),["synthetic memory private claude"]);
    assert.deepEqual(await search(c3,"scope-fixture"),[]);
    await close(c1);await close(c2);
    const s1=installed("codex",...group),s2=installed("claude-code",...group);
    assert.equal(s1.env.CORTEXDB_PATH,s2.env.CORTEXDB_PATH);
    assert.notEqual(s1.env.CORTEXDB_PATH,e1.env.CORTEXDB_PATH);
    assert.equal(existsSync(s1.env.CORTEXDB_PATH),false);
    const a=await connect(s1),b=await connect(s2);
    assert.deepEqual(await search(a,"scope-fixture"),[]);
    const seed=await call(a,"memory_write",{content:"synthetic memory shared original",topic:"scope-fixture"});
    assert.deepEqual(await search(b,"scope-fixture"),["synthetic memory shared original"]);
    await call(b,"memory_write",{content:"synthetic memory shared corrected",topic:"scope-fixture",replaces:[seed.id]});
    assert.deepEqual(await search(a,"scope-fixture"),["synthetic memory shared corrected"]);
    assert.deepEqual(await search(c3,"scope-fixture"),[]);
    await close(c3);
    const sharedThird=third(...group);
    assert.equal(sharedThird.env.CORTEXDB_PATH,s1.env.CORTEXDB_PATH);
    const member3=await connect(sharedThird);
    assert.deepEqual(await search(member3,"scope-fixture"),["synthetic memory shared corrected"]);
    await close(member3);
    const privateThird=await connect(third("--isolated"));
    assert.deepEqual(await search(privateThird,"scope-fixture"),[]);
    await close(privateThird);
    // Saving the detached configuration does not revoke a running MCP process.
    // The old session stays on the group; only the fresh connection switches.
    const detachedEntry=installed("codex","--isolated");
    assert.deepEqual(await search(a,"scope-fixture"),["synthetic memory shared corrected"]);
    const detached=await connect(detachedEntry);
    assert.deepEqual(await search(detached,"scope-fixture"),["synthetic memory private codex"]);
    await close(a);await close(b);
    const resumed=await connect(s2);
    assert.deepEqual(await search(resumed,"scope-fixture"),["synthetic memory shared corrected"]);
    assert.deepEqual(await search(resumed,"scope-fixture"),["synthetic memory shared corrected"]);
    // The old and shared databases exist; no automatic data migration.
    assert.ok(existsSync(e1.env.CORTEXDB_PATH));assert.ok(existsSync(s1.env.CORTEXDB_PATH));
  }finally {
    await Promise.allSettled([...clients].map(c=>c.close()));
    rmSync(home,{force:true,recursive:true,maxRetries:6,retryDelay:200});
  }
});
