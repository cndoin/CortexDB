import {test} from "node:test";
import assert from "node:assert/strict";
import {mkdtempSync, readFileSync, writeFileSync, readdirSync, rmSync, linkSync, symlinkSync, truncateSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {parse} from "smol-toml";
import {inspectGroupRegistration, removeGroupRegistration, joinGroupRegistration, listGroupRegistrationNames, injectJsonServer, injectTomlServer, type ServerEntry} from "../src/cli/config-writer.js";

const name="cortexdb-group-studio";
const entry:ServerEntry={command:"/fixture/node",args:["/fixture/cortex.js"],env:{CORTEXDB_PATH:"/fixture/shared/studio/memory.db"}};
function fixture(fn:(root:string)=>void) {
  const root=mkdtempSync(join(tmpdir(),"cortex-group-removal-"));
  try{fn(root);}finally{rmSync(root,{recursive:true,force:true});}
}
for (const [kind,shape] of [
  ["JSON",{...entry}], ["Copilot",{...entry,nativeCopilot:true}], ["Cline",{...entry,nativeCline:true}],
  ["OpenCode",{...entry,nativeOpenCode:true}], ["Continue",{...entry}],
] as const) test(kind+" exact removal leaves other registrations, preview does not write",()=>fixture(root=>{
  const path=join(root,"config.json");
  const original=injectJsonServer(injectJsonServer(injectJsonServer('{"theme":"dark"}',"cortexdb",shape).content,"cortexdb-group-other",shape).content,name,shape).content;
  writeFileSync(path,original);
  assert.deepEqual(inspectGroupRegistration(path,"json",name,shape),{state:"matching"});
  const preview=removeGroupRegistration(path,"json",name,shape,{preview:true});
  assert.equal(preview.changed,true);assert.equal(preview.backup,null);
  assert.equal(readFileSync(path,"utf8"),original);assert.equal(readdirSync(root).length,1);
  const done=removeGroupRegistration(path,"json",name,shape);
  assert.equal(done.changed,true);assert.equal(readFileSync(done.backup!,"utf8"),original);
  const expected=JSON.parse(original);
  if ("nativeOpenCode" in shape) delete expected.mcp.servers[name];else delete expected.mcpServers[name];
  assert.deepEqual(JSON.parse(readFileSync(path,"utf8")),expected);
  assert.equal(inspectGroupRegistration(path,"json",name,shape).state,"absent");
  assert.equal(removeGroupRegistration(path,"json",name,shape).changed,false);
  assert.equal(readdirSync(root).length,2);
}));
test("JSON malformed, unknown, disabled, custom env, mismatched commands and names are refused",()=>fixture(root=>{
  const file=join(root,"config.json");
  const generated=JSON.parse(injectJsonServer(null,name,entry).content);
  for(const [raw,state] of [
    ['{"mcpServers":{"'+name+'":{},"'+name+'":{}}}','unreadable'],
    ['{"mcpServers":false}','unreadable'],
    ['{"mcpServers":{"'+name+'":null}}','different'],
    [JSON.stringify({...generated,mcpServers:{[name]:{...generated.mcpServers[name],disabled:true}}}),"disabled"],
    [JSON.stringify({...generated,mcpServers:{[name]:{...generated.mcpServers[name],env:{...entry.env,EXTRA:"secret sentinel"}}}}),"different"],
    [JSON.stringify({...generated,mcpServers:{[name]:{...generated.mcpServers[name],args:["/other"]}}}),"different"],
  ]) {
    writeFileSync(file,raw);
    const inspected=inspectGroupRegistration(file,"json",name,entry);
    assert.equal(inspected.state,state);
    assert.doesNotMatch(JSON.stringify(inspected),/secret sentinel/);
    assert.throws(()=>removeGroupRegistration(file,"json",name,entry));
    assert.equal(readFileSync(file,"utf8"),raw);assert.equal(readdirSync(root).length,1);
  }
  assert.throws(()=>removeGroupRegistration(file,"json","cortexdb",entry));
}));
test("TOML preserves sibling bytes and comments, including separated env table and CRLF",()=>fixture(root=>{
  const file=join(root,"config.toml");
  const sibling='[mcp_servers.cortexdb]\ncommand = "node"\nargs = ["untouched"] # retain\n';
  const section='[mcp_servers.'+name+']\ncommand = "/fixture/node"\nargs = [\n  # keep comment\n "/fixture/cortex.js",\n]\n';
  const env='[mcp_servers.'+name+'.env]\nCORTEXDB_PATH = "/fixture/shared/studio/memory.db"\n';
  const other='[mcp_servers.cortexdb-group-other]\ncommand = "other"\nargs = ["other"]\n';
  const original=('# fixture\n'+section+'\n'+sibling+'\n'+env+'\n'+other).replace(/\n/g,"\r\n");
  writeFileSync(file,original);
  assert.equal(inspectGroupRegistration(file,"toml",name,entry).state,"matching");
  assert.equal(removeGroupRegistration(file,"toml",name,entry,{preview:true}).changed,true);
  assert.equal(readFileSync(file,"utf8"),original);
  const outcome=removeGroupRegistration(file,"toml",name,entry);
  assert.equal(readFileSync(outcome.backup!,"utf8"),original);
  const after=readFileSync(file,"utf8");
  assert.ok(after.includes(sibling.replace(/\n/g,"\r\n")));assert.ok(after.includes(other.replace(/\n/g,"\r\n")));
  assert.ok(after.includes("# keep comment"));
  const expected=parse(original);delete (expected as any).mcp_servers[name];
  assert.deepEqual(parse(after),expected);
}));
test("TOML last implicit group, explicit parent and custom/disabled layouts",()=>fixture(root=>{
  const file=join(root,"config.toml"),block=injectTomlServer(null,name,entry).content;
  for(const prefix of ["","[mcp_servers]\n\n"]) {
    writeFileSync(file,prefix+block);
    assert.equal(inspectGroupRegistration(file,"toml",name,entry).state,"matching");
    removeGroupRegistration(file,"toml",name,entry);
    assert.deepEqual(parse(readFileSync(file,"utf8")),parse(prefix));
  }
  const disabled=block.replace("args =", "enabled = false\nargs =");
  writeFileSync(file,disabled);
  assert.equal(inspectGroupRegistration(file,"toml",name,entry).state,"disabled");
  assert.throws(()=>removeGroupRegistration(file,"toml",name,entry));
  const custom=block.replace("args =", "timeout = 120\nargs =");
  writeFileSync(file,custom);
  assert.equal(inspectGroupRegistration(file,"toml",name,entry).state,"different");
  assert.throws(()=>removeGroupRegistration(file,"toml",name,entry));
  assert.equal(readFileSync(file,"utf8"),custom);
}));
test("missing, symlink and hard linked configurations fail safely",()=>fixture(root=>{
  const file=join(root,"config.json"),alias=join(root,"alias.json");
  assert.equal(inspectGroupRegistration(file,"json",name,entry).state,"absent");
  assert.equal(removeGroupRegistration(file,"json",name,entry).changed,false);
  writeFileSync(file,injectJsonServer(null,name,entry).content);
  linkSync(file,alias);
  assert.equal(inspectGroupRegistration(file,"json",name,entry).state,"unreadable");
  assert.throws(()=>removeGroupRegistration(alias,"json",name,entry));
  if(process.platform!=="win32"){
    const symbolic=join(root,"link.json");symlinkSync(file,symbolic);
    assert.equal(inspectGroupRegistration(symbolic,"json",name,entry).state,"unreadable");
    assert.throws(()=>removeGroupRegistration(symbolic,"json",name,entry));
  }
}));

test("join, inventory and leave preserve private registration and exact other JSON tokens",()=>fixture(root=>{
  const file=join(root,"config.json");
  const generated=injectJsonServer(null,"cortexdb",entry).content;
  const privateEntry=JSON.parse(generated).mcpServers.cortexdb;
  const original='{"big":900719925474099312345,"mcpServers":{"cortexdb":'+JSON.stringify(privateEntry)+'},"text":"\\u1234"}\n';
  writeFileSync(file,original);
  assert.equal(inspectGroupRegistration(file,"json","cortexdb",entry).state,"matching");
  assert.throws(()=>joinGroupRegistration(file,"json","cortexdb",entry));
  assert.throws(()=>removeGroupRegistration(file,"json","cortexdb",entry));
  const preview=joinGroupRegistration(file,"json",name,entry,{preview:true});
  assert.equal(preview.changed,true);assert.equal(readFileSync(file,"utf8"),original);
  const added=joinGroupRegistration(file,"json",name,entry);
  assert.equal(readFileSync(added.backup!,"utf8"),original);
  assert.ok(readFileSync(file,"utf8").includes("900719925474099312345"));
  assert.ok(readFileSync(file,"utf8").includes('"text":"\\u1234"'));
  assert.deepEqual(listGroupRegistrationNames(file,"json"),[name]);
  assert.equal(joinGroupRegistration(file,"json",name,entry).changed,false);
  assert.throws(()=>joinGroupRegistration(file,"json",name,{...entry,args:["different"]}));
  assert.equal(inspectGroupRegistration(file,"json","cortexdb",entry).state,"matching");
  removeGroupRegistration(file,"json",name,entry);
  assert.deepEqual(listGroupRegistrationNames(file,"json"),[]);
  assert.ok(readFileSync(file,"utf8").includes("900719925474099312345"));
}));
test("join creates only explicitly, refuses unknown or disabled entries and generic project paths",()=>fixture(root=>{
  const file=join(root,"new.json");
  assert.equal(joinGroupRegistration(file,"json",name,entry).action,"skipped");
  assert.equal(joinGroupRegistration(file,"json",name,entry,{create:true,preview:true}).action,"created");
  assert.equal(readdirSync(root).length,0);
  assert.equal(joinGroupRegistration(file,"json",name,entry,{create:true}).action,"created");
  const parsed=JSON.parse(readFileSync(file,"utf8"));parsed.mcpServers[name].disabled=true;
  const original=JSON.stringify(parsed);writeFileSync(file,original);
  assert.throws(()=>joinGroupRegistration(file,"json",name,entry,{create:true}));
  assert.equal(readFileSync(file,"utf8"),original);
  assert.deepEqual(listGroupRegistrationNames(file,"json"),[name]);
  assert.throws(()=>joinGroupRegistration(file,"json","cortexdb-group-bad_name",entry));
  assert.throws(()=>joinGroupRegistration(file,"json","cortexdb-group-con",entry));
  assert.throws(()=>joinGroupRegistration(file,"json","cortexdb-group-"+ "a".repeat(25),entry));
  const generic=join(root,".mcp.json");
  assert.throws(()=>joinGroupRegistration(generic,"json",name,entry,{create:true}));
  assert.throws(()=>removeGroupRegistration(generic,"json",name,entry));
  assert.throws(()=>listGroupRegistrationNames(generic,"json"));
  writeFileSync(file,'{"mcpServers":false}');
  assert.throws(()=>listGroupRegistrationNames(file,"json"));
  assert.throws(()=>joinGroupRegistration(file,"json",name,entry));
}));
test("join handles OpenCode native V2 and TOML groups without overriding existing entries",()=>fixture(root=>{
  const file=join(root,"open.json");
  const open={...entry,nativeOpenCode:true};
  writeFileSync(file,'{"mcp":{"policy":"keep"}}');
  joinGroupRegistration(file,"json",name,open);
  assert.deepEqual(listGroupRegistrationNames(file,"json",open),[name]);
  assert.equal(JSON.parse(readFileSync(file,"utf8")).mcp.policy,"keep");
  const toml=join(root,"config.toml");
  const initial=injectTomlServer(null,"cortexdb",entry).content;
  writeFileSync(toml,initial);
  joinGroupRegistration(toml,"toml",name,entry);
  assert.deepEqual(listGroupRegistrationNames(toml,"toml"),[name]);
  assert.equal(inspectGroupRegistration(toml,"toml","cortexdb",entry).state,"matching");
  assert.throws(()=>joinGroupRegistration(toml,"toml",name,{...entry,env:{CORTEXDB_PATH:"different"}}));
  removeGroupRegistration(toml,"toml",name,entry);
  assert.deepEqual(listGroupRegistrationNames(toml,"toml"),[]);
}));
test("live competing lifecycle lock prevents writes; dry-run remains read-only",()=>fixture(root=>{
  const file=join(root,"config.json");
  const original='{"mcpServers":{}}';writeFileSync(file,original);
  const lock=file+".cortexdb-group.lock";writeFileSync(lock,"other process");
  assert.throws(()=>joinGroupRegistration(file,"json",name,entry));
  assert.equal(readFileSync(file,"utf8"),original);
  assert.equal(readFileSync(lock,"utf8"),"other process");
  assert.equal(joinGroupRegistration(file,"json",name,entry,{preview:true}).changed,true);
  assert.equal(readFileSync(file,"utf8"),original);
}));

test("two actual concurrent registration processes never silently lose a successful join", {timeout:15000},async ()=>{
  const {spawn}=await import("node:child_process");
  const root=mkdtempSync(join(tmpdir(),"cortex-group-race-"));
  try {
    const file=join(root,"profile.json"),script=join(root,"join.mjs");
    writeFileSync(file,'{"mcpServers":{},"unrelated":"keep"}');
    const writer=new URL("../src/cli/config-writer.ts",import.meta.url).href;
    writeFileSync(script,'import {joinGroupRegistration} from '+JSON.stringify(writer)+';\n'+
      'try {joinGroupRegistration(process.argv[2],"json",process.argv[3],'+JSON.stringify(entry)+');} catch {process.exitCode=4;}\n');
    const names=["cortexdb-group-race-one","cortexdb-group-race-two"];
    const results=await Promise.all(names.map(group=>new Promise<number|null>((resolve,reject)=>{
      const child=spawn(process.execPath,["--import",import.meta.resolve("tsx"),script,file,group],{stdio:"ignore"});
      child.once("error",reject);child.once("exit",resolve);
    })));
    assert.ok(results.every(status=>status===0||status===4));
    assert.ok(results.includes(0));
    for(let i=0;i<names.length;i++) if(results[i]===0) assert.equal(inspectGroupRegistration(file,"json",names[i],entry).state,"matching");
    for(const group of names) joinGroupRegistration(file,"json",group,entry);
    assert.deepEqual(listGroupRegistrationNames(file,"json"),names);
    assert.equal(JSON.parse(readFileSync(file,"utf8")).unrelated,"keep");
  }finally{rmSync(root,{recursive:true,force:true});}
});

test("oversized sparse native configs fail closed before parsing or writing",()=>fixture(root=>{
  const file=join(root,"config.json");
  writeFileSync(file,"{}");truncateSync(file,64*1024*1024+1);
  assert.equal(inspectGroupRegistration(file,"json",name,entry).state,"unreadable");
  assert.throws(()=>listGroupRegistrationNames(file,"json"));
  assert.throws(()=>joinGroupRegistration(file,"json",name,entry));
  assert.throws(()=>removeGroupRegistration(file,"json",name,entry));
  assert.deepEqual(readdirSync(root),["config.json"]);
}));
