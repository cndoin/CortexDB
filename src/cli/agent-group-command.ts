/** Additive local Agent memory workspaces.
 *
 * Each group is a distinct named MCP registration and SQLite store; groups are
 * not merged and no private registration is replaced by a group operation.
 * An Agent can be a member of more than one group. Local OS identity is not an
 * access-control boundary; an Agent with two tools can deliberately relay data.
 */
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { agentMemoryPath } from "./memory-scope.js";
import { isValidAgentGroupName } from "./memory-group-name.js";
import { assertAgentGroupLocation } from "../storage/agent-group-location.js";
import { agentDefinitions, agentProfileIdentity, assertDistinctAgentConfig, normaliseAgentId, resolveAllAgents, type ResolvedAgent } from "./agents.js";
import { applyProfileBatch, type ProfileBatch, inspectGroupRegistration, joinGroupRegistration, registrationIndex, removeGroupRegistration, type ServerEntry, type WriteResult } from "./config-writer.js";
import { MANUAL_GROUP_TARGETS, exportTarget, accessEnv, isGroupAccess, type GroupAccess, type GroupOperation } from "./group-access.js";
import { renderGroupExport } from "./group-export.js";
import { parseUniqueJson } from "../sdk/unique-json.js";
import { readBoundedFile } from "../ingest/bounded-file.js";

const PREFIX = "cortexdb-group-";
export { MANUAL_GROUP_TARGETS };
type Flags = ReadonlyMap<string,string|true>;
type Launcher = { path:string; runner:"node"|"tsx" };
type State = "absent"|"matching"|"different"|"disabled"|"unreadable";
type Member = { agent:string; state:Exclude<State,"absent">; access?:"read-only" };
type AgentStatus = { agent:string; state:"present"|"absent"|"unreadable"|"manual"; private:State|"manual" };
export type GroupStatus = { schema_version:1; scope:"resolved_profiles_only"; groups:{name:string;members:Member[];local_store:"present"|"absent"|"unsafe"}[]; agents:AgentStatus[] };

const out = (line:string) => process.stdout.write(line + "\n");
const flag = (flags:Flags,key:string):string|undefined => {
  const v=flags.get(key);return typeof v==="string"?v:undefined;
};
function requireFlags(flags:Flags,booleans:string[],values:string[]) {
  for (const [k,v] of flags) {
    if (booleans.includes(k) && v===true) continue;
    if (values.includes(k) && typeof v==="string" && v.trim()) continue;
    throw new Error("Invalid or unsupported option --"+k);
  }
}
function groupName(value:string|undefined):string {
  if (!value || !isValidAgentGroupName(value)) throw new Error("Group name must be 1–17 lowercase letters, digits or hyphens, with no reserved device names");
  return value;
}
function normalTarget(raw:string|undefined):string {
  if (!raw) throw new Error("--target requires one named Agent");
  const key=raw.trim().toLowerCase();
  const target= key==="dsh" ? "deepseek-harness" : normaliseAgentId(key) ?? exportTarget(key);
  if (target==="all" || (!agentDefinitions().some(a=>a.id===target) && !MANUAL_GROUP_TARGETS.includes(target as never))) throw new Error("Unknown group target");
  return target;
}
function manual(target:string):boolean {
  return (MANUAL_GROUP_TARGETS as readonly string[]).includes(target);
}
function nameFor(group:string):string {return PREFIX+group;}
function entryFor(server:Launcher,path:string,group?:string,core=false):ServerEntry {
  return {
    command:server.runner==="node"?process.execPath:"npx",
    args:server.runner==="node"?[server.path]:["tsx",server.path],
    env:{CORTEXDB_PATH:path,...(core?{CORTEXDB_TOOL_PROFILE:"core"}:{}),...(group?{CORTEXDB_AGENT_GROUP:group}:{})},
  };
}
function flagsFor(agent:ResolvedAgent):Pick<ServerEntry,"nativeCopilot"|"nativeOpenCode"|"nativeCline"> {
  return {nativeCopilot:agent.definition.nativeCopilot,nativeOpenCode:agent.definition.nativeOpenCode,
    nativeCline:agent.definition.id==="cline"&&agent.matchedIndex<=0};
}
function groupPath(group:string):string {
  const path=agentMemoryPath("project",new Map<string,string|true>([["share-group",group]]),{});
  assertAgentGroupLocation(path,group);
  return path;
}
function groupEntry(server:Launcher,group:string,agent?:ResolvedAgent):ServerEntry {
  const entry=entryFor(server,groupPath(group),group,true);
  return agent?{...entry,...flagsFor(agent)}:entry;
}
function withAccess(entry: ServerEntry, access?: GroupAccess): ServerEntry {
  return {...entry, env: {...entry.env, ...accessEnv(access)}};
}
function requestedAccess(value: unknown): GroupAccess | undefined {
  if (value === undefined || isGroupAccess(value)) return value;
  throw new Error("Access must be read-only or read-write");
}
function existingGroupEntry(agent: ResolvedAgent, group: string, entry: ServerEntry) {
  const reader = withAccess(entry, "read-only");
  return inspectGroupRegistration(agent.configPath, agent.definition.format, nameFor(group), reader).state === "matching"
    ? reader : entry;
}
function assertConfig(agent:ResolvedAgent,all:ResolvedAgent[]):void {
  if (agent.definition.resolutionError) throw new Error(agent.definition.resolutionError);
  if (basename(agent.configPath).toLowerCase()===".mcp.json") throw new Error("Generic .mcp.json is readable by multiple Agents; use explicit manual export instead");
  if (agent.definition.nativeOpenCode) {
    const other=agent.configPath.endsWith(".jsonc")?agent.configPath.slice(0,-1):agent.configPath+"c";
    if (existsSync(other)) throw new Error("Ambiguous OpenCode JSON and JSONC configuration; review manually");
  }
  assertDistinctAgentConfig(agent,all.filter(other=>!manual(other.definition.id)));
}
function nativeAgent(target:string,all:ResolvedAgent[]):ResolvedAgent {
  if(manual(target))throw new Error("This target is export-only for named groups; use memory-group export and merge/remove only that named entry in the native client");
  const agent=all.find(a=>a.definition.id===target);
  if(!agent)throw new Error("Unknown native Agent");
  assertConfig(agent,all);return agent;
}
function inspectPrivate(server:Launcher,agent:ResolvedAgent,index?:ReturnType<typeof registrationIndex>):State {
  const path=agentMemoryPath(agent.definition.id,new Map([["isolated",true]]),{});
  const expected={...entryFor(server,path),...flagsFor(agent)};
  const inspect = (entry:ServerEntry) => index ? index.inspect("cortexdb",entry) :
    inspectGroupRegistration(agent.configPath,agent.definition.format,"cortexdb",entry).state;
  const first=inspect(expected);
  if(first!=="different")return first;
  return inspect({...entryFor(server,path,undefined,true),...flagsFor(agent)});
}
/** Only selected agent config status and store existence, never raw config,
 * stored env, command or path. Imported status is a snapshot, not live state. */
export function inspectMemoryGroups(server:Launcher):GroupStatus {
  const all=resolveAllAgents();
  const groups=new Map<string,Member[]>();
  // A group with no configured members may still contain prior user data.
  const dir=join(homedir(),".cortexdb","shared");
  try {
    const root=lstatSync(dir,{throwIfNoEntry:false});
    if(root?.isDirectory()&&!root.isSymbolicLink()&&!lstatSync(dirname(dir),{throwIfNoEntry:false})?.isSymbolicLink()){
      for(const name of readdirSync(dir))if(isValidAgentGroupName(name))groups.set(name,[]);
    }
  }catch{/* unavailable store inventory is never treated as membership evidence */}
  const agents:AgentStatus[]=[];
  for(const agent of all) {
    const id=agent.definition.id;
    if(manual(id)){
      // Continue's private registration is a known workspace file; named
      // groups may be separate manually managed files, so do not infer their
      // membership. Report the current workspace private registration alone.
      if(id==="continue"){
        let priv:State="unreadable";
        try{assertConfig(agent,all);priv=inspectPrivate(server,agent);}catch{/* manual review */}
        agents.push({agent:id,state:"manual",private:priv});
      }
      continue;
    }
    try{
      assertConfig(agent,all);
      const index=registrationIndex(agent.configPath,agent.definition.format,flagsFor(agent));
      const priv=inspectPrivate(server,agent,index);
      agents.push({agent:id,state:priv==="unreadable"?"unreadable":index.present?"present":"absent",private:priv});
      for(const name of index.names) {
        const group=name.slice(PREFIX.length);
        let state:State;
        let reader=false;
        try {
          const expected=groupEntry(server,group,agent);
          state=index.inspect(name,expected);
          if(state==="different" && index.inspect(name,withAccess(expected,"read-only"))==="matching"){
            state="matching";
            reader=true;
          }
        } catch {state="unreadable";}
        if(state!=="absent") {
          const members=groups.get(group)??[];
          members.push({agent:id,state,...(reader?{access:"read-only" as const}:{})});
          groups.set(group,members);
        }
      }
    } catch {agents.push({agent:id,state:"unreadable",private:"unreadable"});}
  }
  for(const target of MANUAL_GROUP_TARGETS)if(target!=="continue")agents.push({agent:target,state:"manual",private:"manual"});
  return {schema_version:1,scope:"resolved_profiles_only",agents,groups:[...groups.entries()].sort(([a],[b])=>a.localeCompare(b)).map(([name,members])=>{
    let local_store:"present"|"absent"|"unsafe";
    try{local_store=existsSync(groupPath(name))?"present":"absent";}catch{local_store="unsafe";}
    return {name,members:members.sort((a,b)=>a.agent.localeCompare(b.agent)),local_store};
  })};
}

type Operation=GroupOperation;
function prepareChange(server:Launcher,op:Operation,agent:ResolvedAgent):ServerEntry {
  // Leaving never needs to open, move, or delete a database. Derive the exact
  // pinned entry even if it is aliased now, so the registration may be removed.
  const path=agentMemoryPath("project",new Map<string,string|true>([["share-group",op.group]]),{});
  if(op.action==="join"){
    assertAgentGroupLocation(path,op.group);
    // Beta.3/previous single-library mode may already route the default
    // registration to this very store. Additive registration would duplicate
    // the same tools and produce misleading membership. Never rewrite it here.
    const legacy = {...entryFor(server,path),...flagsFor(agent)};
    const compact = {...entryFor(server,path,undefined,true),...flagsFor(agent)};
    if([legacy,compact].some(entry=>inspectGroupRegistration(agent.configPath,agent.definition.format,"cortexdb",entry).state==="matching")){
      throw new Error("Default CortexDB registration already points to this group. Review it; install --isolated explicitly before adding a separate named group");
    }
  }
  const base={...entryFor(server,path,op.group,true),...flagsFor(agent)};
  return op.action==="leave" ? existingGroupEntry(agent,op.group,base) : withAccess(base,op.access);
}
function change(server:Launcher,op:Operation,agent:ResolvedAgent,preview:boolean,create=false):WriteResult {
  const expected=prepareChange(server,op,agent);
  if(create&&!existsSync(dirname(agent.configPath)))throw new Error("Agent profile directory is missing; launch the Agent once");
  const result=op.action==="join"
    ? joinGroupRegistration(agent.configPath,agent.definition.format,nameFor(op.group),expected,{preview,create,changeAccess:op.access!==undefined})
    : removeGroupRegistration(agent.configPath,agent.definition.format,nameFor(op.group),expected,{preview});
  if(result.action==="skipped")throw new Error("Agent config is missing; install the private client first or explicitly use --create in its existing profile");
  return result;
}
function printResult(op:Operation,result:WriteResult,preview:boolean) {
  out(`${op.target} / ${op.group}: ${preview?"preview ":""}${result.action}`);
  if(op.action==="join"){
    out("  Access: "+(op.access??"read-write"));
    if(op.access==="read-only"&&!existsSync(agentMemoryPath("project",new Map([["share-group",op.group]]),{})))
      out("  Waiting for a writer to initialize the database before the first read-only connection.");
  }
  if(result.backup)out("  Backup: "+result.backup);
  if(!preview&&result.changed)out("  Configuration saved; restart affected Agent to take effect. No database was copied or deleted.");
}
function readPlan(path:string):Operation[] {
  const stat=lstatSync(path);
  if(!stat.isFile()||stat.isSymbolicLink()||stat.size>128*1024)throw new Error("Plan must be a regular JSON file up to 128 KiB");
  const bytes=readBoundedFile(path,128*1024,"Group plan exceeds 128 KiB");
  const text=bytes.toString("utf8");
  if (!Buffer.from(text,"utf8").equals(bytes)) throw new Error("Plan is not valid UTF-8");
  const plan=parseUniqueJson(text) as Record<string,unknown>;
  if(!plan||typeof plan!=="object"||Array.isArray(plan)||Object.keys(plan).some(k=>k!=="schema_version"&&k!=="operations")||
    plan.schema_version!==1||!Array.isArray(plan.operations)||plan.operations.length<1||plan.operations.length>100)throw new Error("Invalid plan (schema_version:1, 1–100 operations)");
  const seen=new Set<string>();
  return plan.operations.map(value=>{
    if(typeof value!=="object"||!value||Array.isArray(value)||Object.keys(value).some(k=>!["action","group","target","access"].includes(k))||
      !["join","leave"].includes(value.action)||typeof value.group!=="string"||typeof value.target!=="string")throw new Error("Invalid group plan operation");
    const group=groupName(value.group),target=normalTarget(value.target);
    const key=target+":"+group;
    if(seen.has(key))throw new Error("Duplicate or conflicting Agent/group operation");
    seen.add(key);
    const access=requestedAccess(value.access);
    if(access && value.action!=="join")throw new Error("Only join accepts access");
    return {action:value.action,group,target,...(access?{access}:{})} as Operation;
  });
}
function fingerprint(agent:ResolvedAgent):string {
  const path=agent.configPath;
  const stat=lstatSync(path,{throwIfNoEntry:false});
  if(!stat)return "absent";
  if(!stat.isFile()||stat.isSymbolicLink()||stat.nlink!==1)throw new Error("Invalid or linked agent configuration");
  return createHash("sha256").update(readBoundedFile(path,64*1024*1024,"Agent configuration exceeds 64 MiB; review manually")).digest("hex");
}
function batch(server:Launcher,flags:Flags,positionals:string[]) {
  requireFlags(flags,["dry-run"],["plan","confirm"]);
  const path=flag(flags,"plan");
  const preview=flags.has("dry-run"), confirm=flag(flags,"confirm");
  if(positionals.length!==1||!path||preview===Boolean(confirm))throw new Error("Usage: memory-group batch --plan <file.json> --dry-run OR --confirm <receipt>");
  const ops=readPlan(path),all=resolveAllAgents();
  const targets=new Map([...new Set(ops.map(op=>op.target))].map(id=>[id,nativeAgent(id,all)]));
  const prepared=ops.map(op=>({op,agent:targets.get(op.target)!}));
  const snapshots=()=>[...targets.values()].map(agent=>({
    target:agent.definition.id,profile:agentProfileIdentity(agent.configPath),fingerprint:fingerprint(agent)
  })).sort((a,b)=>a.target.localeCompare(b.target));
  const before=snapshots();
  const profiles=new Map<string,ProfileBatch>();
  const operations=new Map<ProfileBatch,Operation[]>();
  const entries=prepared.map(({op,agent})=>{
    const entry=prepareChange(server,op,agent);
    let profile=profiles.get(op.target);
    if(!profile){
      profile={path:agent.configPath,format:agent.definition.format,changes:[]};
      profiles.set(op.target,profile);
      operations.set(profile,[]);
    }
    profile.changes.push({name:nameFor(op.group),action:op.action,entry,changeAccess:op.access!==undefined});
    operations.get(profile)!.push(op);
    return {target:op.target,group:op.group,entry};
  });
  const receipt=createHash("sha256").update(JSON.stringify({schema_version:1,ops,before,entries})).digest("hex");
  if(!preview&&confirm!==receipt)throw new Error("Preview receipt is stale or does not match this plan and resolved profiles; run --dry-run again");
  let completed=0;
  try{
    applyProfileBatch([...profiles.values()],preview,()=>{
      if(JSON.stringify(snapshots())!==JSON.stringify(before))throw new Error("Configuration changed during preview; retry");
      for(const {op} of prepared)if(op.action==="join")groupPath(op.group);
    },(profile,results)=>{
      const rows=operations.get(profile)!;
      completed+=rows.length;
      results.forEach((result,index)=>{
        printResult(rows[index],result,preview);
        if(preview)out("  Group database: "+profile.changes[index].entry.env?.CORTEXDB_PATH);
      });
    });
  }catch(error){
    if(preview)throw error;
    throw new Error(`Batch stopped after ${completed}/${ops.length} operations. Completed changes are retained; recheck status and preview the remaining plan. ${error instanceof Error?error.message:String(error)}`);
  }
  if(preview){
    out("A same-name group may already contain other members and memories. Each changed profile is backed up and replaced once.");
    out("Preview receipt: "+receipt);out("Re-run with --confirm <receipt> after reviewing. No configuration was written.");return;
  }
  out(`Batch completed ${completed}/${ops.length}; restart changed Agents, then check status.`);
}

export async function runMemoryGroup(positionals:string[],flags:Flags,server:Launcher):Promise<void> {
  const action=positionals[0];
  if(!existsSync(server.path))throw new Error("MCP server entry point missing; build/install CortexDB first");
  if(action==="status"){
    requireFlags(flags,["json"],[]);
    if(positionals.length!==1)throw new Error("Usage: memory-group status [--json]");
    const status=inspectMemoryGroups(server);
    if(flags.has("json"))out(JSON.stringify(status));
    else{
      out("Current resolved profiles only (not running-session status):");
      for(const a of status.agents)out(`  ${a.agent}: ${a.state}, private=${a.private}`);
      for(const group of status.groups)out(`  group ${group.name} (${group.local_store}): ${group.members.map(m=>m.agent+"="+m.state+(m.state==="matching"?" ("+(m.access??"read-write")+")":"")).join(", ")||"no detected registrations"}`);
      out("Manual targets require native inspection. Restart is required after changing any registration.");
    }
    return;
  }
  if(action==="verify"){
    requireFlags(flags,[],["roles"]);
    const roles=(flag(flags,"roles")??"read-write,read-only").split(",");
    if(server.runner!=="node"||positionals.length!==2||!roles.every(isGroupAccess))
      throw Error("Use the compiled CLI: memory-group verify <group> --roles read-write,read-only");
    const {verifyLinks}=await import("./verify-links.js");
    out(JSON.stringify(await verifyLinks(server.path,groupName(positionals[1]),roles)));return;
  }
  if(action==="batch"){batch(server,flags,positionals);return;}
  if(!["join","leave","export","probe"].includes(action)||positionals.length!==2)throw new Error("Usage: memory-group join|leave|export|probe <group> --target <agent> [--dry-run]; memory-group status [--json]; memory-group batch --plan <file> --dry-run|--confirm <receipt>");
  const group=groupName(positionals[1]),target=normalTarget(flag(flags,"target"));
  if(action==="export"){
    requireFlags(flags,[],["target","access"]);
    out(renderGroupExport(target,nameFor(group),withAccess(groupEntry(server,group),requestedAccess(flags.get("access")))).trimEnd());return;
  }
  if(action==="probe"){
    requireFlags(flags,[],["target"]);
    const agent=nativeAgent(target,resolveAllAgents());
    const entry=existingGroupEntry(agent,group,groupEntry(server,group,agent));
    const matched=inspectGroupRegistration(agent.configPath,agent.definition.format,nameFor(group),entry);
    if(matched.state!=="matching")throw new Error("Group registration is not an exact match; review the client's resolved configuration before probing");
    const {probeLauncher}=await import("./doctor-probe.js");
    const result=await probeLauncher(entry,entry.env!.CORTEXDB_PATH,server.runner,group);
    if(!result.ok)throw new Error(result.detail);
    out(`${target} / ${group}: read-only discovery verified (${result.tools} tools; native Agent approval not checked)`);
    return;
  }
  requireFlags(flags,action==="join"?["dry-run","create"]:["dry-run"],action==="join"?["target","access"]:["target"]);
  const all=resolveAllAgents(),agent=nativeAgent(target,all);
  const op={action,group,target,access:requestedAccess(flags.get("access"))} as Operation;
  const preview=flags.has("dry-run");
  if(action==="join"){
    const priv=inspectPrivate(server,agent);
    if(priv!=="matching")out("Note: the existing default CortexDB registration is not confirmed private; it will remain unchanged. Review or explicitly install --isolated.");
    out("This group may already contain data and other members. Joining adds a separate memory tool space, not a merge.");
  }
  printResult(op,change(server,op,agent,preview,flags.has("create")),preview);
}
