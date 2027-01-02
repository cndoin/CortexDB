/**
 * Privileged local Inspector bridge. The browser never chooses a command, path
 * or environment. Explicit CLI launch supplies a per-process bearer capability;
 * every request also has to originate from the literal loopback Inspector.
 */
import type {LaunchProfile} from "../../src/cli/studio-profiles";
import { createHash, timingSafeEqual } from "node:crypto";
import { execFile } from "node:child_process";
import { mkdtempSync, lstatSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { isDeepStrictEqual } from "node:util";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { isLocalWrite } from "./local-write.js";
import { isAgentId, memoryManual, parseMemoryStatus, type AgentId } from "../memory-group-model.js";
import { accessEnv, isGroupAccess, type GroupOperation, type GroupAccess } from "../../src/cli/group-access.js";
import { isValidAgentGroupName } from "../../src/cli/memory-group-name.js";
import { parseUniqueJson } from "../../src/sdk/unique-json.js";
import { renderManualGroupExport } from "../../src/cli/manual-group-export.js";

const MAX_BODY = 128 * 1024;
const MAX_OUTPUT = 512 * 1024;
const MAX_EXPORT = 64 * 1024;
const TIMEOUT = 30_000;
// One privileged write at a time within this Inspector process. The CLI
// retains its independent filesystem locks for other processes.
let applyInFlight = false;
let checkRunning = false;
let applyEpoch = 0;
const PREVIEW_TTL_MS=10*60*1000;
const PREVIEW_CAPACITY=64;
type PreviewRecord={planHash:string;expires:number};
// Only digests and opaque receipts in memory. No localStorage, environment
// export or durable cache. A newly generated launch capability has no entries.
const previewLedger=new Map<string,PreviewRecord>();
const digest=(value:string)=>createHash("sha256").update(value).digest("hex");
const previewKey=(token:string,receipt:string)=>digest(token)+":"+receipt;
function prunePreviews(now:number){
  for(const [key,value] of previewLedger)if(value.expires<=now)previewLedger.delete(key);
}
function recordPreview(token:string,receipt:string,plan:Plan,now:number){
  prunePreviews(now);
  const key=previewKey(token,receipt);
  previewLedger.delete(key);
  previewLedger.set(key,{planHash:digest(JSON.stringify(plan)),expires:now+PREVIEW_TTL_MS});
  while(previewLedger.size>PREVIEW_CAPACITY){
    const oldest=previewLedger.keys().next().value;
    if(oldest===undefined)break;
    previewLedger.delete(oldest);
  }
}
function consumePreview(token:string,receipt:string,plan:Plan,now:number):boolean {
  prunePreviews(now);
  const key=previewKey(token,receipt),registered=previewLedger.get(key);
  if(!registered||registered.planHash!==digest(JSON.stringify(plan)))return false;
  previewLedger.delete(key);
  return true;
}
const HEX = /^[0-9a-f]{64}$/;
type Env = Record<string, string | undefined>;
type Operation = GroupOperation<AgentId>;
type Plan = {schema_version:1;operations:Operation[]};
type Input = {action:"verify";group:string;roles:GroupAccess[]} | {action:"status"} | {action:"export";group:string;target:AgentId;access?:GroupAccess} | {action:"probe";group:string;target:AgentId} | {action:"preview";plan:Plan} |
  {action:"apply";plan:Plan;receipt:string};
type ControlConfig = {token:string; cwd:string; cli:string; env:NodeJS.ProcessEnv};

function reply(body:object,status=200):Response {
  return new Response(JSON.stringify(body),{status,headers:{
    "Content-Type":"application/json; charset=utf-8","Cache-Control":"no-store, private",
    "Pragma":"no-cache","X-Content-Type-Options":"nosniff",
  }});
}
function error(message:string,status:number){return reply({ok:false,error:message},status);}
function config(env:Env):ControlConfig|null {
  const token=env.CORTEXDB_GROUP_MANAGER_TOKEN;
  const cwd=env.CORTEXDB_GROUP_MANAGER_CWD;
  const cli=env.CORTEXDB_GROUP_MANAGER_CLI;
  if(!token||!HEX.test(token)||!cwd||!cli||!isAbsolute(cwd)||!isAbsolute(cli)||
    resolve(cwd)!==cwd||resolve(cli)!==cli||basename(cli)!=="cli.js"||basename(dirname(cli))!=="dist")return null;
  try {
    if(!lstatSync(cwd).isDirectory()||!lstatSync(cli).isFile())return null;
  }catch{return null;}
  // The subprocess needs profile overrides from the original launch. It never
  // inherits the privileged API capability or an alternate Node load hook.
  const childEnv=Object.fromEntries(Object.entries(env).filter(([key,value])=>
    value!==undefined&&!key.toUpperCase().startsWith("CORTEXDB_GROUP_MANAGER_")&&
    !["NODE_OPTIONS","NODE_PATH"].includes(key.toUpperCase()))) as NodeJS.ProcessEnv;
  return {token,cwd,cli,env:childEnv};
}
export function managerAuthorized(request:Request,mediaType="application/json"):boolean {
  const control=config(process.env);
  return !!control && authorized(request,control.token,mediaType);
}
function authorized(request:Request,token:string,mediaType="application/json"):boolean {
  if(!isLocalWrite(request,mediaType))return false;
  const origin=request.headers.get("origin");
  const url=new URL(request.url);
  const host=request.headers.get("host")??url.host;
  // Next may canonicalize Request.url to its bind host while Host/Origin
  // remain the browser's localhost alias. Require both to be literal loopback
  // with the same effective port; never trust forwarded host/proto headers.
  if(!origin||origin!==url.protocol+"//"+host||url.search!==""||
    !["http:","https:"].includes(url.protocol))return false;
  const literal=(hostname:string)=>["localhost","127.0.0.1","[::1]"].includes(hostname.toLowerCase());
  const effectivePort=(value:URL)=>value.port|| (value.protocol==="https:"?"443":"80");
  try{
    const actual=new URL(url.protocol+"//"+host);
    if(!literal(url.hostname)||!literal(actual.hostname)||effectivePort(url)!==effectivePort(actual))return false;
  }catch{return false;}
  const site=request.headers.get("sec-fetch-site");
  if(site!==null&&site!=="same-origin")return false;
  const authorization=request.headers.get("authorization");
  const supplied=authorization?.startsWith("Bearer ")?authorization.slice(7):"";
  if(!HEX.test(supplied))return false;
  return timingSafeEqual(Buffer.from(supplied,"hex"),Buffer.from(token,"hex"));
}

class BodyTooLarge extends Error {}
async function readInput(request:Request):Promise<unknown>{
  const length=request.headers.get("content-length");
  if(length!==null){
    if(!/^[0-9]+$/.test(length))throw new Error("Malformed length");
    if(Number(length)>MAX_BODY)throw new BodyTooLarge();
  }
  const reader=request.body?.getReader();
  if(!reader)throw new Error("Missing request body");
  const decoder=new TextDecoder("utf-8",{fatal:true});
  const pieces:string[]=[];
  let bytes=0;
  try{
    for(;;){
      const {done,value}=await reader.read();
      if(done)break;
      bytes+=value.byteLength;
      if(bytes>MAX_BODY){await reader.cancel().catch(()=>{});throw new BodyTooLarge();}
      pieces.push(decoder.decode(value,{stream:true}));
    }
    pieces.push(decoder.decode());
    return parseUniqueJson(pieces.join(""));
  }finally{reader.releaseLock();}
}
function record(value:unknown):value is Record<string,unknown>{
  return value!==null&&typeof value==="object"&&!Array.isArray(value);
}
function exactKeys(value:Record<string,unknown>,keys:string[]):boolean {
  return Object.keys(value).length===keys.length&&keys.every(k=>Object.hasOwn(value,k));
}
function validatePlan(value:unknown):Plan|null {
  if(!record(value)||!exactKeys(value,["schema_version","operations"])||value.schema_version!==1||
    !Array.isArray(value.operations)||value.operations.length<1||value.operations.length>100)return null;
  const operations:Operation[]=[], seen=new Set<string>();
  for(const row of value.operations){
    if(!record(row)||!exactKeys(row,["action","group","target",...(row.access!==undefined?["access"]:[])])||
      (row.access!==undefined&&(row.action!=="join"||!isGroupAccess(row.access)))||
      (row.action!=="join"&&row.action!=="leave")||typeof row.group!=="string"||
      !isValidAgentGroupName(row.group)||!isAgentId(row.target)||memoryManual.has(row.target))return null;
    const key=row.target+":"+row.group;
    if(seen.has(key))return null;
    seen.add(key);
    operations.push({action:row.action,group:row.group,target:row.target,...(row.access?{access:row.access}:{})});
  }
  return {schema_version:1,operations};
}
function validateInput(value:unknown):Input|null{
  if(!record(value))return null;
  if(value.action==="status"&&exactKeys(value,["action"]))return {action:"status"};
  if(value.action==="verify"&&exactKeys(value,["action","group","roles"])&&typeof value.group==="string"&&
    isValidAgentGroupName(value.group)&&Array.isArray(value.roles)&&value.roles.length>=2&&value.roles.length<=8&&value.roles.every(isGroupAccess))
    return {action:"verify",group:value.group,roles:value.roles};
  if(value.action==="probe"&&exactKeys(value,["action","group","target"])&&typeof value.group==="string"&&
    isValidAgentGroupName(value.group)&&isAgentId(value.target)&&!memoryManual.has(value.target)){
    return {action:"probe",group:value.group,target:value.target};
  }
  if(value.action==="export"&&exactKeys(value,["action","group","target",...(value.access!==undefined?["access"]:[])])&&
    (value.access===undefined||isGroupAccess(value.access))&&typeof value.group==="string"&&
    isValidAgentGroupName(value.group)&&isAgentId(value.target)&&memoryManual.has(value.target)){
    return {action:"export",group:value.group,target:value.target,...(value.access?{access:value.access}:{})};
  }
  const plan=validatePlan(value.plan);
  if(!plan)return null;
  if(value.action==="preview"&&exactKeys(value,["action","plan"]))return {action:"preview",plan};
  if(value.action==="apply"&&exactKeys(value,["action","plan","receipt"])&&
    typeof value.receipt==="string"&&HEX.test(value.receipt))return {action:"apply",plan,receipt:value.receipt};
  return null;
}

type RunResult={ok:true;stdout:string}|{ok:false;timedOut:boolean;stale:boolean};
async function run(config:ControlConfig,args:string[],timeout:number,maxBuffer=MAX_OUTPUT):Promise<RunResult>{
  return new Promise(resolveRun=>{
    execFile(process.execPath,[config.cli,"memory-group",...args],{
      cwd:config.cwd,env:config.env,encoding:"utf8",timeout,maxBuffer,
      windowsHide:true,
    },(failure,stdout,stderr)=>{
      if(failure){
        // Never return stdout/stderr from a subprocess that failed. Even known
        // failure messages may include raw native configuration or filesystem paths.
        resolveRun({ok:false,timedOut:failure.killed===true||failure.signal==="SIGTERM",
          stale:/Preview receipt is stale or does not match this plan/.test(stderr)});
      }else resolveRun({ok:true,stdout});
    });
  });
}

/** Manual exports are the sole response intentionally containing the fixed
 * local runner/database paths. Check the entire shape against the known
 * generated adapter fragment; never return arbitrary CLI stdout. */
function safeExport(stdout:string,launch:ControlConfig,group:string,target:AgentId,access?:GroupAccess):{filename:string;content:string}|null{
  if(Buffer.byteLength(stdout,"utf8")>MAX_EXPORT||stdout.includes(launch.token))return null;
  try{
    const parsed=parseUniqueJson(stdout);
    const home=(process.platform==="win32"?launch.env.USERPROFILE:launch.env.HOME)||homedir();
    const expected=renderManualGroupExport(target,"cortexdb-group-"+group,{
      command:process.execPath,
      // The installed CLI is a runtime input, never a tree of bundled assets.
      args:[[dirname(launch.cli),"mcp","server.js"].join(sep)],
      env:{CORTEXDB_PATH:join(home,".cortexdb","shared",group,"memory.db"),CORTEXDB_TOOL_PROFILE:"core",CORTEXDB_AGENT_GROUP:group,...accessEnv(access)},
    });
    if(!isDeepStrictEqual(parsed,parseUniqueJson(expected)))return null;
    return {filename:"cortexdb-group-"+group+(target==="deepseek-harness"?".cordis.yml":"-"+target+".json"),content:JSON.stringify(parsed,null,2)+"\n"};
  }catch{return null;}
}

/** Project CLI stdout onto known plan members and safe lifecycle states only.
 * Do not echo CLI paths, backup paths, warnings, environment or raw output. */
function batchResult(stdout:string,plan:Plan,preview:boolean):{output:string;receipt?:string}|null {
  const expected=new Set(plan.operations.map(op=>op.target+" / "+op.group));
  const summaries:string[]=[];
  let receipt:string|undefined;
  let completed=false;
  for(const line of stdout.split(/\r?\n/)){
    const row=/^([a-z0-9-]+ \/ [a-z0-9-]+): (preview )?(updated|unchanged|created)$/.exec(line);
    if(row&&expected.has(row[1])&&Boolean(row[2])===preview){
      expected.delete(row[1]);
      summaries.push(line);
    }
    const parsed=/^Preview receipt: ([0-9a-f]{64})$/.exec(line);
    if(parsed){
      if(receipt||!preview)return null;
      receipt=parsed[1];
    }
    if(line===`Batch completed ${plan.operations.length}/${plan.operations.length}; restart changed Agents, then check status.`)completed=true;
  }
  if(expected.size!==0||preview&&!receipt||!preview&&!completed)return null;
  return {output:summaries.join("\n")+(preview?"\nPreview only. No configuration was written.":"\nAll listed operations completed. Restart changed Agents and refresh status."),...(receipt?{receipt}:{})};
}

export async function handleAgentGroupControl(request:Request,env:Env=process.env,executionTimeout=TIMEOUT,now=()=>performance.now()):Promise<Response>{
  const launch=config(env);
  if(!launch)return error("Local Agent group management is not enabled.",403);
  if(request.method!=="POST"||!authorized(request,launch.token))return error("Local Agent group management authorization required.",403);
  let input:Input|null;
  try {input=validateInput(await readInput(request));}
  catch(e){return e instanceof BodyTooLarge?error("Request exceeds 128 KiB.",413):error("Malformed Agent group management request.",400);}
  if(!input)return error("Invalid Agent group management request.",400);
  const alias=request.headers.get("X-Cortex-Profile")??"default";
  let profiles:LaunchProfile[]=[];
  try{if(env.CORTEXDB_GROUP_MANAGER_PROFILES)profiles=JSON.parse(env.CORTEXDB_GROUP_MANAGER_PROFILES);}
  catch{return error("Profile configuration unavailable.",503);}
  const selected=profiles.find(p=>p.name===alias);
  const inProfile=(target:string)=>!selected||selected.targets.some(id=>id===target);
  if(alias!=="default"&&!selected||input.action==="probe"&&!inProfile(input.target)||
    "plan" in input&&input.plan.operations.some(o=>!inProfile(o.target)))return error("Client profile not available.",409);
  if(selected){
    for(const [key,path] of Object.entries(selected.overrides)){
      if(!["CODEX_HOME","CLAUDE_CONFIG_DIR","GEMINI_CLI_HOME"].includes(key)||!isAbsolute(path)||!lstatSync(path,{throwIfNoEntry:false})?.isDirectory())
        return error("Profile directory not available.",409);
      launch.env[key]=path;
    }
  }
  const capability=selected?digest(launch.token+"|"+alias):launch.token;
  // Parsing is asynchronous, so check/set synchronously after validation and
  // before the first CLI await. No duplicate apply may reach the subprocess.
  if(applyInFlight)return error("An Agent group apply is already running. Wait for it to finish and refresh status.",409);
  if(input.action==="apply"){
    if(!consumePreview(capability,input.receipt,input.plan,now()))return error("A fresh matching preview from this management session is required. Preview again.",409);
    applyInFlight=true;
    applyEpoch++;
  }
  const startingEpoch=applyEpoch;
  if(input.action==="status"){
    try{
      const result=await run(launch,["status","--json"],executionTimeout);
      if(!result.ok)return error("Unable to read resolved Agent group status.",result.timedOut?504:503);
      // Reject duplicate JSON keys prior to whitelisting the schema.
      parseUniqueJson(result.stdout);
      const status=parseMemoryStatus(result.stdout);
      if(!status||status.scope!=="resolved_profiles_only")return error("Invalid Agent group status response.",503);
      if(startingEpoch!==applyEpoch)return error("Configuration changed during status read. Refresh again.",409);
      if(selected){
        status.agents=status.agents.filter(a=>inProfile(a.agent));
        status.groups=status.groups.map(g=>({...g,members:g.members.filter(m=>inProfile(m.agent))})).filter(g=>g.members.length);
      }
      return reply({ok:true,status,...(profiles.length?{profiles:profiles.map(({name,targets})=>({name,targets}))}:{})});
    }catch{return error("Unable to read resolved Agent group status.",503);}
  }
  if(input.action==="verify"){
    if(checkRunning)return error("A link check is already running.",409);
    checkRunning=true;
    try{
      const r=await run(launch,["verify",input.group,"--roles",input.roles.join(",")],executionTimeout,8192);
      if(!r.ok||startingEpoch!==applyEpoch)return error("Could not complete isolated MCP checks.",409);
      const data=parseUniqueJson(r.stdout) as Record<string,unknown>;
      const rows=input.roles.map((access,i)=>({tools:access==="read-only"?5:8,access,read:true,
        write:access==="read-only"?"denied":"confirmed",received:input.roles.flatMap((role,j)=>role==="read-write"&&j!==i?[j]:[])}));
      const checkedAt=data.checkedAt;
      if(data.scope!=="isolated-mcp"||data.group!==input.group||data.isolated!==true||
        typeof checkedAt!=="string"||Math.abs(Date.now()-Date.parse(checkedAt))>90000||new Date(checkedAt).toISOString()!==checkedAt||
        !isDeepStrictEqual(data.members,rows))return error("Unexpected link check response.",503);
      return reply({ok:true,scope:"isolated-mcp",checkedAt,members:rows,isolated:true});
    }catch{return error("Link verification failed.",503);}
    finally{checkRunning=false;}
  }
  if(input.action==="probe"){
    // Connect only to a generated, matching stdio registration using the
    // installed launcher. No browser-selected paths, commands or tool calls.
    try{
      const result=await run(launch,["probe",input.group,"--target",input.target],executionTimeout,4096);
      const expected=input.target+" / "+input.group+": read-only discovery verified (5 tools; native Agent approval not checked)";
      if(!result.ok || result.stdout.trim()!==expected || startingEpoch!==applyEpoch)
        return error("Read-only discovery not confirmed; check the registration and initialized store.",409);
      return reply({ok:true,tools:5});
    }catch{return error("Read-only discovery failed.",503);}
  }
  if(input.action==="export"){
    try{
      const result=await run(launch,["export",input.group,"--target",input.target,...(input.access?["--access",input.access]:[])],executionTimeout,MAX_EXPORT);
      if(!result.ok)return error("Unable to generate the manual Agent group configuration.",result.timedOut?504:409);
      const safe=safeExport(result.stdout,launch,input.group,input.target,input.access);
      if(!safe)return error("Unexpected manual export response; no configuration returned.",503);
      return reply({ok:true,...safe});
    }catch{return error("Unable to generate the manual Agent group configuration.",503);}
  }
  let directory:string|undefined;
  try {
    // mkdtemp creates a unique private directory; wx + 0600 prevents accidental
    // overwrite or access through a predictable plan file on POSIX.
    directory=mkdtempSync(join(tmpdir(),"cortexdb-group-plan-"));
    const file=join(directory,"plan.json");
    writeFileSync(file,JSON.stringify(input.plan),{mode:0o600,flag:"wx"});
    const preview=input.action==="preview";
    const args=["batch","--plan",file,...(input.action==="apply"?["--confirm",input.receipt]:["--dry-run"])];
    const result=await run(launch,args,executionTimeout);
    if(!result.ok){
      if(result.stale)return error("The preview receipt is stale or does not match this plan. Preview again.",409);
      return error(preview?"Unable to preview the group plan. Check Agent configuration and retry.":"Apply did not confirm completion; changes may be partial. Refresh status and preview the remaining plan.",result.timedOut?504:409);
    }
    const safe=batchResult(result.stdout,input.plan,preview);
    if(!safe)return error(preview?"Unexpected preview response; no usable receipt returned.":"Unexpected apply response; refresh status before retrying.",503);
    if(preview&&safe.receipt){
      // A preview already running when an apply began must not publish
      // a receipt that could be used as an accidental replay.
      if(startingEpoch!==applyEpoch)return error("An apply ran during this preview. Refresh status and preview again.",409);
      recordPreview(capability,safe.receipt,input.plan,now());
    }
    return reply({ok:true,...safe});
  }catch{
    return error(input.action==="preview"?"Unable to preview the group plan.":"Unable to confirm the completed changes; refresh status before retrying.",503);
  }finally{
    if(directory)try{rmSync(directory,{recursive:true,force:true});}catch{/* do not log private plan data */}
    if(input.action==="apply")applyInFlight=false;
  }
}
