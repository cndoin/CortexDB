import {spawn,type ChildProcess,type SpawnOptions} from "node:child_process";
import {once} from "node:events";
import {createServer,request as httpRequest} from "node:http";
import {randomBytes} from "node:crypto";
import {join} from "node:path";
import {fileURLToPath} from "node:url";

const project=fileURLToPath(new URL("..",import.meta.url));
const cli=join(project,"dist","cli.js");
const nextBin=join(project,"node_modules","next","dist","bin","next");
const pause=(ms:number)=>new Promise(resolve=>setTimeout(resolve,ms));
async function freePort(){
  const socket=createServer();
  socket.listen(0,"127.0.0.1");
  await once(socket,"listening");
  const address=socket.address();
  if(!address||typeof address==="string"){socket.close();throw new Error("Unable to allocate fixture port");}
  const port=address.port;
  socket.close();
  await once(socket,"close");
  return port;
}
async function terminate(child:ChildProcess){
  if(child.exitCode!==null||child.signalCode!==null)return;
  const exited=once(child,"exit").catch(()=>undefined);
  child.kill("SIGTERM");
  await Promise.race([exited,pause(2000)]);
  if(child.exitCode===null&&child.signalCode===null){child.kill("SIGKILL");await Promise.race([exited,pause(2000)]);}
}
type Reply={status:number;body:Record<string,any>};
async function post(port:number,token:string,body:unknown,hostname="127.0.0.1",override:Record<string,string>={}):Promise<Reply>{
  return new Promise((resolve,reject)=>{
    const payload=JSON.stringify(body);
    const req=httpRequest({hostname:"127.0.0.1",port,path:"/api/agent-groups",method:"POST",headers:{
      Host:`${hostname}:${port}`,Origin:`http://${hostname}:${port}`,Authorization:`Bearer ${token}`,
      "Content-Type":"application/json","Content-Length":Buffer.byteLength(payload),"Sec-Fetch-Site":"same-origin",...override,
    }},response=>{
      let raw="";
      response.setEncoding("utf8");
      response.on("data",part=>raw+=part);
      response.on("end",()=>{try{resolve({status:response.statusCode??0,body:JSON.parse(raw)});}catch{reject(new Error("Expected JSON response from production manager"));}});
      response.on("error",reject);
    });
    req.setTimeout(15_000,()=>req.destroy(new Error("Manager request timed out")));
    req.on("error",reject);
    req.end(payload);
  });
}
async function start(root:string,enabled:boolean,profiles?:string){
  const port=await freePort(),token=randomBytes(32).toString("hex");
  // Never inherit a real user's profile, memory store, API capability or
  // alternate Node hook into this independent production-server fixture.
  const env=Object.fromEntries(Object.entries(process.env).filter(([key,value])=>
    value!==undefined&&!key.toUpperCase().startsWith("CORTEXDB_")&&
    !["NODE_OPTIONS","NODE_PATH","HOME","USERPROFILE","APPDATA","LOCALAPPDATA","XDG_CONFIG_HOME","CLAUDE_CONFIG_DIR","CODEX_HOME","KIMI_SHARE_DIR","CLINE_MCP_SETTINGS_PATH","CLINE_DIR","COPILOT_HOME","GEMINI_CLI_HOME","QWEN_HOME","KIRO_HOME","DSH_HOME","DSH_CONFIG_PATH","HERMES_HOME","HERMES_CONFIG_PATH"].includes(key.toUpperCase()))) as NodeJS.ProcessEnv;
  Object.assign(env,{HOME:root,USERPROFILE:root,APPDATA:root,LOCALAPPDATA:root,XDG_CONFIG_HOME:join(root,".config"),
    CLAUDE_CONFIG_DIR:root,CODEX_HOME:join(root,".codex"),CORTEXDB_PATH:join(root,"inspector.db"),
    CORTEXDB_NEURAL:"0",NEXT_TELEMETRY_DISABLED:"1",NO_COLOR:"1",NODE_ENV:"production"});
  if(enabled&&profiles)env.CORTEXDB_GROUP_MANAGER_PROFILES=profiles;
  if(enabled)Object.assign(env,{CORTEXDB_GROUP_MANAGER_TOKEN:token,CORTEXDB_GROUP_MANAGER_CWD:root,CORTEXDB_GROUP_MANAGER_CLI:cli});
  const child:ChildProcess=spawn(process.execPath,[nextBin,"start","-H","127.0.0.1","-p",String(port)],{cwd:project,env,stdio:["ignore","pipe","pipe"]} as SpawnOptions);
  let logs="";
  for(const stream of [child.stdout,child.stderr])stream?.on("data",(part:Buffer|string)=>{logs=(logs+part.toString()).slice(-8000);});
  let ready=false;
  try{
    for(let i=0;i<100;i++){
      if(child.exitCode!==null||child.signalCode!==null)throw new Error("Production server exited before readiness");
      try{const response=await post(port,token,{action:"status"});if(response.status===(enabled?200:403)){ready=true;break;}}
      catch{/* startup connection refusal is expected */}
      await pause(150);
    }
    if(!ready)throw new Error("Production manager did not become ready");
  }catch(e){await terminate(child);throw new Error(String(e)+"; "+logs.replaceAll(token,"[redacted]"));}
  return {port,token,child};
}

export {project,cli,terminate,post,start};
