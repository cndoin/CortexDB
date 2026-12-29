/**
 * Explicit, read-only discovery after a named registration has matched the
 * installed CortexDB launcher. This is not native Agent approval/sign-in.
 */
import { accessSync, constants, lstatSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { isAbsolute, join } from "node:path";
import { homedir } from "node:os";
import { isValidAgentGroupName } from "./memory-group-name.js";
import { assertAgentGroupLocation } from "../storage/agent-group-location.js";
import { spawn } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import { parseUniqueJson } from "../sdk/unique-json.js";
import { tomlServerMatchesGenerated, injectJsonServer, type ServerEntry } from "./config-writer.js";

const SERVER_NAME = "cortexdb";
const READ_TOOLS = ["memory_search", "memory_context", "memory_history", "memory_verify", "memory_manage"];
const WRITE_TOOLS = ["memory_write", "memory_link", "memory_feedback", "memory_upsert", "memory_record", "memory_record_causal", "memory_reinforce", "memory_rollback"];

/**
 * Compare only this registration, never execute a client-supplied launcher.
 * The installer deliberately preserves unknown custom fields/env; a match in
 * its dry-run therefore does not establish that a customized launch is safe.
 * Decline those configurations rather than loading environment values.
 */
export function probeSupportsRegistration(content: string, format: "json" | "toml", entry: ServerEntry): boolean {
  if (format === "toml") {
    return tomlServerMatchesGenerated(content, SERVER_NAME, entry);
  }
  const expected = JSON.parse(injectJsonServer(null, SERVER_NAME, entry).content);
  type NativeConfig = {mcp?: {servers?: Record<string,unknown>}; mcpServers?: Record<string,unknown>};
  const registration = (config: NativeConfig) => entry.nativeOpenCode
    ? config.mcp?.servers?.[SERVER_NAME] : config.mcpServers?.[SERVER_NAME];
  try {
    const actual = parseUniqueJson(content) as NativeConfig;
    return isDeepStrictEqual(registration(actual), registration(expected));
  } catch { return false; }
}

type ProbeResult = { ok: true; tools: number; reason: "probe_discovered" } | { ok: false; reason: string; detail: string };

/**
 * Start the *installed* absolute Node command with its generated args and DB
 * selection, overriding READ_ONLY and NEURAL for this explicitly safe probe.
 * Never run npx (can fetch packages), inherit arbitrary config environment,
 * call memory tools, or report raw child stdout/stderr/errors.
 */
export async function probeLauncher(entry: ServerEntry, dbPath: string, runner: "node" | "tsx", group?: string): Promise<ProbeResult> {
  if (runner !== "node" || !isAbsolute(entry.command)) {
    return {ok: false, reason: "probe_launcher_uncompiled", detail: "requires a compiled CortexDB launcher; run npm run build:cli"};
  }
  const expectedServerName = group === undefined ? SERVER_NAME : `cortexdb-group-${group}`;
  const entryKeys = group === undefined
    ? ["CORTEXDB_PATH", "CORTEXDB_TOOL_PROFILE"]
    : ["CORTEXDB_PATH", "CORTEXDB_TOOL_PROFILE", "CORTEXDB_AGENT_GROUP", "CORTEXDB_READ_ONLY"];
  if (entry.env?.CORTEXDB_PATH !== dbPath ||
      Object.keys(entry.env).some(key => !entryKeys.includes(key)) ||
      (group !== undefined && (!isValidAgentGroupName(group) ||
        entry.env.CORTEXDB_AGENT_GROUP !== group ||
        (entry.env.CORTEXDB_READ_ONLY !== undefined && entry.env.CORTEXDB_READ_ONLY !== "1") ||
        entry.env.CORTEXDB_TOOL_PROFILE !== "core" ||
        dbPath !== join(homedir(), ".cortexdb", "shared", group, "memory.db")))) {
    return {ok: false, reason: "probe_database_environment_mismatch", detail: "requires a matching generated database environment; no server was started"};
  }
  // Refuse aliased named-group paths or sidecars before launching. This check
  // allows missing files; the existing lstat/read check below refuses creation.
  if (group !== undefined) {
    try { assertAgentGroupLocation(dbPath, group); }
    catch {
      return {ok: false, reason: "probe_database_missing_or_unsafe", detail: "requires a regular, non-aliased managed group database; no server was started"};
    }
  }
  try {
    const info = lstatSync(dbPath, {throwIfNoEntry: false});
    if (!info?.isFile()) return {ok: false, reason: "probe_database_missing_or_unsafe", detail: "requires an existing regular database file; no database was created"};
    accessSync(dbPath, constants.R_OK);
  } catch {
    return {ok: false, reason: "probe_database_unreadable", detail: "database is not readable"};
  }

  // Environment variables for encryption, tenancy, custom models and remote
  // transports can have side effects or change the selected DB. Do not launch
  // an approximation of an advanced configuration and call it successful.
  const allowed = new Set(["CORTEXDB_PATH", "CORTEXDB_TOOL_PROFILE", "CORTEXDB_NEURAL", "CORTEXDB_READ_ONLY"]);
  if (Object.keys(process.env).some(key => key.toUpperCase().startsWith("CORTEXDB_") && !allowed.has(key.toUpperCase())) ||
      process.env.CORTEXDB_TOOL_PROFILE !== undefined && process.env.CORTEXDB_TOOL_PROFILE !== entry.env?.CORTEXDB_TOOL_PROFILE ||
      process.env.CORTEXDB_NEURAL !== undefined && process.env.CORTEXDB_NEURAL !== "0") {
    return {ok: false, reason: "probe_advanced_environment", detail: "advanced environment settings require native client validation; no server was started"};
  }

  // The explicit allowlist matches the platform essentials needed by Node,
  // excluding arbitrary inherited NODE_OPTIONS, secrets and CortexDB modes.
  const inherited = process.platform === "win32"
    ? ["APPDATA","HOMEDRIVE","HOMEPATH","LOCALAPPDATA","PATH","PROCESSOR_ARCHITECTURE","SYSTEMDRIVE",
       "SYSTEMROOT","TEMP","USERNAME","USERPROFILE","PROGRAMFILES"]
    : ["HOME","LOGNAME","PATH","SHELL","TERM","USER"];
  const env = Object.fromEntries(inherited.flatMap(key => {
    const value = process.env[key];
    return value !== undefined && !value.startsWith("()") ? [[key,value]] : [];
  }));
  function launch() {
    try {
      return spawn(entry.command,entry.args,{
        // A fixed production mode satisfies Next's augmented ProcessEnv while
        // retaining the deliberately restricted child environment.
        env:{...env, ...entry.env, NODE_ENV:"production", CORTEXDB_READ_ONLY:"1", CORTEXDB_NEURAL:"0"},
        stdio:["pipe","pipe","ignore"], shell:false, windowsHide:true,
      });
    } catch { return undefined; }
  }
  const child = launch();
  if(!child) return {ok:false,reason:"probe_launch_failed",detail:"could not start the configured Node launcher"};
  // Listen continuously to close and errors; a child may die before the first
  // response, or during stdin cleanup. No unhandled errors or raw child logs.
  let closed = false;
  const closedPromise = new Promise<void>(resolve => child.once("close",()=>{closed=true;resolve();}));
  child.on("error",()=>{});
  child.stdin.on("error",()=>{});
  child.stdout.on("error",()=>{});

  let outcome: ProbeResult;
  try {
    outcome = await new Promise<ProbeResult>(resolve => {
      let done = false;
      let phase: "initialize" | "list" = "initialize";
      let pending = "";
      const decoder = new StringDecoder("utf8");
      const unavailable = {ok:false as const, reason:"probe_discovery_failed",detail:"read-only MCP discovery failed or timed out; check the local server and database"};
      const finish = (result: ProbeResult) => {
        if(done) return;
        done=true;
        clearTimeout(timer);
        resolve(result);
      };
      const timer = setTimeout(()=>finish(unavailable), 8_000);
      const send = (message:object) => child.stdin.write(JSON.stringify(message)+"\n");
      child.once("error",()=>finish(unavailable));
      child.once("close",()=>finish(unavailable));
      child.stdin.once("error",()=>finish(unavailable));
      child.stdout.once("error",()=>finish(unavailable));
      child.stdout.on("data",(chunk:Buffer)=>{
        if(done) return;
        pending += decoder.write(chunk);
        if(Buffer.byteLength(pending)>1_048_576){finish(unavailable);return;}
        let newline:number;
        while(!done && (newline=pending.indexOf("\n"))>=0){
          const line=pending.slice(0,newline);
          pending=pending.slice(newline+1);
          if(!line.trim())continue;
          try {
            const message = JSON.parse(line);
            if(!message || message.jsonrpc!=="2.0"){finish(unavailable);return;}
            // Ignore server notifications only; never answer arbitrary server requests.
            if(message.id===undefined && typeof message.method==="string")continue;
            if(message.error || !message.result || message.method!==undefined){finish(unavailable);return;}
            if(phase==="initialize"){
              if(message.id!==1 || message.result.serverInfo?.name!==expectedServerName ||
                  !["2025-11-25","2025-06-18","2025-03-26","2024-11-05"].includes(message.result.protocolVersion) ||
                  !message.result.capabilities?.tools){
                finish(unavailable);return;
              }
              phase="list";
              send({jsonrpc:"2.0",method:"notifications/initialized"});
              send({jsonrpc:"2.0",id:2,method:"tools/list",params:{}});
            }else{
              const tools: unknown = message.result.tools;
              if(message.id!==2 || !Array.isArray(tools) || tools.some(tool=>typeof tool?.name!=="string") ||
                  message.result.nextCursor !== undefined){finish(unavailable);return;}
              const names = new Set(tools.map(tool=>tool.name));
              if(!READ_TOOLS.every(name=>names.has(name)) || WRITE_TOOLS.some(name=>names.has(name)) ||
                 (group !== undefined && (names.size !== READ_TOOLS.length || tools.length !== READ_TOOLS.length))){
                finish({ok:false,reason:"probe_unexpected_catalogue",detail:"unexpected read-only CortexDB tool catalogue"});return;
              }
              finish({ok:true,tools:names.size,reason:"probe_discovered"});
            }
          }catch{finish(unavailable);return;}
        }
      });
      child.once("spawn",()=>send({jsonrpc:"2.0",id:1,method:"initialize",params:{
        protocolVersion:"2025-11-25",capabilities:{},clientInfo:{name:"cortexdb-doctor",version:"1"},
      }}));
    });
  } finally {
    // Own the child process directly instead of returning while an SDK's
    // asynchronous close is still in progress. End stdin, then kill only our
    // child handle, and await its close after each bounded grace period.
    async function waitClosed(ms:number){
      if(closed)return;
      let timer:ReturnType<typeof setTimeout> | undefined;
      try{await Promise.race([closedPromise,new Promise<void>(resolve=>{timer=setTimeout(resolve,ms);})]);}
      finally{if(timer!==undefined)clearTimeout(timer);}
    }
    try {child.stdin.end();} catch {}
    await waitClosed(250);
    if(!closed){try{child.kill("SIGTERM");}catch{} await waitClosed(1_000);}
    if(!closed){try{child.kill("SIGKILL");}catch{} await waitClosed(1_000);}
  }
  if(!closed) return {ok:false,reason:"probe_shutdown_unconfirmed",detail:"MCP child shutdown could not be confirmed"};
  return outcome;
}
