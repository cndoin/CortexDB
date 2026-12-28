#!/usr/bin/env node
/** Keyless native DeepSeek Harness CLI parser + native MCP client/registry check.
 * Usage: node scripts/check-native-dsh-registration.mjs /absolute/path/to/@deepseek-ai/dsh/lib/bin.js
 * Run after npm run build:cli. Tested with @deepseek-ai/dsh@0.4.0-rc.1.
 * No live model, Desktop UI, or actual user profile is involved.
 */
import assert from "node:assert/strict";
import {spawnSync} from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { join, isAbsolute } from "node:path";
import { pathToFileURL,fileURLToPath } from "node:url";
import { tmpdir } from "node:os";

const [dshBin,...extra] = process.argv.slice(2);
if (!dshBin || !isAbsolute(dshBin) || extra.length) throw new Error("Provide the absolute installed DSH CLI JavaScript entry point.");
const requireDSH = createRequire(dshBin);
const native = name => import(pathToFileURL(requireDSH.resolve(name)).href);
const root = mkdtempSync(join(tmpdir(),"cortex-native-dsh-"));
const home = join(root,"home"), workspace = join(root,"workspace"), dshHome = join(home,"dsh");
for (const directory of [home,workspace,dshHome]) mkdirSync(directory);
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
  /^(PATH|PATHEXT|SYSTEMROOT|COMSPEC|WINDIR|SYSTEMDRIVE|LANG|LC_ALL)$/i.test(key)));
Object.assign(env, { HOME:home, USERPROFILE:home, APPDATA:join(home,"AppData"), LOCALAPPDATA:join(home,"AppData","Local"),
  XDG_CONFIG_HOME:join(home,".config"), DSH_HOME:dshHome, TMPDIR:root, TMP:root, TEMP:root,
  CORTEXDB_NEURAL:"0", HF_HUB_OFFLINE:"1", TRANSFORMERS_OFFLINE:"1", NO_COLOR:"1" });
const cli=fileURLToPath(new URL("../dist/cli.js",import.meta.url));
if (!existsSync(cli)) throw new Error("Run npm run build:cli first");
const sentinel=join(dshHome,"cordis.patch.yml"), sentinelBytes="# unrelated DSH fixture\n[]\n";
writeFileSync(sentinel,sentinelBytes);
const db=join(workspace,"fixture 数据.db"), overlay=join(workspace,"cortexdb.cordis.yml");
function run(bin,args) {
  const child=spawnSync(process.execPath,[bin,...args],{cwd:workspace,env,encoding:"utf8",timeout:60000,maxBuffer:16*1024*1024});
  if (child.error) throw child.error;
  assert.equal(child.status,0,child.stderr);
  return child.stdout;
}
let ctx;
try {
  const version=run(dshBin,["--version"]).trim();
  const output=run(cli,["mcp-config","--target","deepseek-harness","--db",db,"--core-tools"]);
  writeFileSync(overlay,output);
  assert.equal(readFileSync(sentinel,"utf8"),sentinelBytes);
  assert.ok(!existsSync(db),"export opened DB");
  const dump=run(dshBin,["web","--patch",overlay,"--dump-config"]);
  assert.match(dump,/\bid: memory-cortexdb\b/);
  assert.match(dump,/serverName: cortexdb/);
  // Native package code sees only the same isolated environment as the CLI.
  // No host profile, model credentials or token-like variable reaches it.
  for (const key of Object.keys(process.env)) if (!Object.hasOwn(env,key)) delete process.env[key];
  Object.assign(process.env,env);
  const [{Context}, persisted, projection, systemPrompt, tools, registry, client, {loadOverlayPatches}, {ToolExecutionPipeline}] =
    await Promise.all([
      native("@deepseek-ai/cordis"),native("@deepseek-ai/dsh-session-data-persisted"),
      native("@deepseek-ai/dsh-session-projection"),native("@deepseek-ai/dsh-system-prompt"),
      native("@deepseek-ai/dsh-tools"),native("@deepseek-ai/dsh-tool-registry-native"),
      native("@deepseek-ai/dsh-mcp-client"),native("@deepseek-ai/dsh-app-boot"),
      native("@deepseek-ai/dsh-tools/pipeline"),
    ]);
  const patches=loadOverlayPatches("cortex-native-dsh",overlay);
  assert.equal(patches.length,1);
  assert.equal(patches[0].insert.length,1);
  const row=patches[0].insert[0];
  assert.equal(row.id,"memory-cortexdb");
  assert.equal(row.name,"@deepseek-ai/dsh-mcp-client");
  assert.equal(row.config.env.CORTEXDB_PATH,db);
  assert.equal(row.config.env.CORTEXDB_TOOL_PROFILE,"core");
  assert.equal(row.config.expandTemplates,false);
  async function mount() {
    const context=new Context();
    ctx=context; // ensure disposal even if a plugin or tool discovery fails
    await context.plugin(persisted.default);
    await context.plugin(projection.default);
    await context.plugin(systemPrompt.default);
    await context.plugin(tools.default);
    await context.plugin(registry);
    await context.plugin(client,client.Config(row.config));
    const deadline=Date.now()+30000;
    for (;;) {
      const names=context.tools.getAll().map(tool=>tool.name).filter(name=>name.startsWith("mcp__cortexdb__"));
      if (names.length===8) return context;
      assert.ok(Date.now()<deadline,"native DSH discovery timed out; "+names.join(","));
      await new Promise(resolve=>setTimeout(resolve,50));
    }
  }
  let sequence=0;
  async function call(name,args) {
    const pipeline=new ToolExecutionPipeline(ctx,{get:(name,scope,step)=>{
      const tool=ctx.tools.get(name,scope);
      return tool!==undefined && (step?.declares(tool)??true)?tool:undefined;
    }});
    const prepared=await pipeline.prepare({name:"mcp__cortexdb__"+name,
      arguments:args,callId:"cortex-dsh-"+(++sequence),signal:new AbortController().signal});
    const outcome=prepared.kind==="dispatch"?await pipeline.dispatch(prepared.exec):prepared;
    const result=await pipeline.complete(prepared.exec,outcome);
    assert.equal(result.isError,false,JSON.stringify(result));
    assert.equal(result.content[0].type,"text");
    return JSON.parse(result.content[0].text);
  }
  ctx=await mount();
  const firstContent="Synthetic DSH fixture render preset cobalt compass.";
  const latestContent="Synthetic DSH fixture render preset silver compass.";
  const first=await call("memory_write",{content:firstContent,topic:"dsh-fixture",request_id:"dsh-first"});
  const correctPayload={content:latestContent,topic:"dsh-fixture",request_id:"dsh-corrected",replaces:[first.id],strict_replaces:true};
  const correction=await call("memory_write",correctPayload);
  assert.ok(first.id&&correction.id&&first.id!==correction.id);
  await ctx.fiber.dispose();ctx=null;
  assert.ok(existsSync(db),"native DSH did not use configured DB");
  ctx=await mount();
  assert.deepEqual(await call("memory_write",correctPayload),correction);
  const current=await call("memory_search",{query:"fixture render preset compass",topic:"dsh-fixture"});
  assert.ok(current.ranked.some(item=>item.id===correction.id&&item.content===latestContent));
  assert.ok(!current.ranked.some(item=>item.id===first.id),"current search returned replaced fact");
  const history=await call("memory_history",{id:first.id});
  assert.ok(JSON.stringify(history).includes(firstContent),"history lost predecessor");
  assert.equal(readFileSync(sentinel,"utf8"),sentinelBytes);
  console.log(JSON.stringify({nativeDSH:version,nativeMcpClient:requireDSH("@deepseek-ai/dsh-mcp-client/package.json").version,
    configDump:true,toolDiscovery:8,writeCorrectionRestartSearchHistory:true,modelCalls:0,profilePreserved:true,
    scope:"DSH CLI config composition and native MCP client/registry, not Desktop GUI or model invocation"}));
} finally {
  if (ctx) await ctx.fiber.dispose();
  rmSync(root,{recursive:true,force:true});
}
