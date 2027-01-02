import {existsSync,statSync} from "node:fs";
import {createHash,randomUUID} from "node:crypto";
import {homedir} from "node:os";
import {resolve,sep,dirname} from "node:path";
import {parseUniqueJson} from "../../src/sdk/unique-json";
import {assertAgentGroupLocation} from "../../src/storage/agent-group-location";
import {MemoryService} from "../../src/storage/service";
import {embeddingStorage} from "../../src/storage/embedding-codec";
import {isValidAgentGroupName} from "../../src/cli/memory-group-name";
import {isLocalWrite} from "./local-write";
import {managerAuthorized} from "./agent-group-control";
import {getService,inspectorReadOnly} from "./service";
import {checkStudioInput,StudioError,runStudio} from "./studio-library";
import {maxBytes} from "../studio/model";

const response=(value:unknown,status=200)=>Response.json(value,{status,headers:{"Cache-Control":"no-store","X-Content-Type-Options":"nosniff"}});
const runtime=globalThis as typeof globalThis&{__studioRunId?:string};
export function workspaceId(){
  const env=process.env;
  return createHash("sha256").update(JSON.stringify([runtime.__studioRunId??=randomUUID(),env.CORTEXDB_PATH,
    env.CORTEXDB_NAMESPACE,env.CORTEXDB_AGENT_GROUP,env.CORTEXDB_STUDIO_SAMPLE_HOME,env.CORTEXDB_DEMO,
    env.CORTEXDB_DEMO_PATH,inspectorReadOnly()])).digest("hex").slice(0,32);
}
async function limited(req:Request){
  const length=req.headers.get("content-length");
  if(length!==null&&!/^\d+$/.test(length))throw new StudioError("invalid");
  if(Number(length)>maxBytes)throw new StudioError("size",413);
  const reader=req.body?.getReader();
  if(!reader)throw new StudioError("invalid");
  const chunks:Uint8Array[]=[];
  let n=0;
  try{
    while(true){
      const {done,value}=await reader.read();
      if(done)break;
      n+=value.byteLength;
      if(n>maxBytes){await reader.cancel().catch(()=>{});throw new StudioError("size",413);}
      chunks.push(value);
    }
    const parsed=parseUniqueJson(new TextDecoder("utf-8",{fatal:true}).decode(Buffer.concat(chunks)));
    if(parsed&&typeof parsed==="object"&&!Array.isArray(parsed))return parsed as Record<string,unknown>;
  }catch(e){if(e instanceof StudioError)throw e;}
  finally{reader.releaseLock();}
  throw new StudioError("invalid");
}

/** Opaque change hints, never authorization. Named libraries only require
 * filesystem metadata during idle checks. Active SQLite changes on the
 * launch connection use both its own and other writers' change counters. */
function revision(path:string){
  const hash=createHash("sha256").update(workspaceId());
  if(!path){
    const {db}=getService().store;
    hash.update(String(db.pragma("data_version",{simple:true}))+":"+db.prepare("SELECT total_changes()").pluck().get());
  }else{
    for(const suffix of ["","-wal","-journal"]){
      const stat=statSync(path+suffix,{bigint:true,throwIfNoEntry:false});
      if(stat?.size)hash.update([suffix,stat.ino,stat.birthtimeNs,stat.size,stat.mtimeNs,stat.ctimeNs].join(":"));
    }
  }
  return hash.digest("hex").slice(0,24);
}
function libraryPath(req:Request,group:unknown,sample:boolean){
  if(group==="")return "";
  if(typeof group!=="string"||!isValidAgentGroupName(group))throw new StudioError("invalid");
  if(!sample&&!managerAuthorized(req))throw new StudioError("denied",403);
  const env=process.env;
  // Never let a second store inherit a project, key, namespace or tenancy.
  if(env.CORTEXDB_AGENT_GROUP!==undefined||env.CORTEXDB_NAMESPACE!==undefined||env.CORTEXDB_TENANCY_FILE!==undefined||
    env.CORTEXDB_ENCRYPT==="1"||env.CORTEXDB_KEY_FILE!==undefined||env.CORTEXDB_ENCRYPTION_KEY!==undefined||
    env.CORTEXDB_FILE_KEY_FILE!==undefined||env.CORTEXDB_FILE_KEY!==undefined)
    throw new StudioError("advanced",409);
  const root=sample?resolve(env.CORTEXDB_STUDIO_SAMPLE_HOME!):homedir();
  const path=resolve([root,".cortexdb","shared",group,"memory.db"].join(sep));
  assertAgentGroupLocation(path,group);
  return path;
}

export async function handleStudio(req:Request){
  if(req.method!=="POST"||!isLocalWrite(req,"application/json")||new URL(req.url).search||
    req.headers.has("sec-fetch-site")&&req.headers.get("sec-fetch-site")!=="same-origin")
    return response({error:"denied"},403);
  const env=process.env;
  // A local example process has a dedicated root. Both this root and its
  // database must be pinned at launch; a request can never supply either path.
  const sample=!!env.CORTEXDB_STUDIO_SAMPLE_HOME&&!!env.CORTEXDB_PATH&&
    dirname(resolve(env.CORTEXDB_PATH))===resolve(env.CORTEXDB_STUDIO_SAMPLE_HOME)&&!env.CORTEXDB_GROUP_MANAGER_TOKEN;
  let opened:MemoryService|undefined;
  try{
    const body=await limited(req);
    const readOnly=inspectorReadOnly();
    const clientWorkspace=req.headers.get("X-Cortex-Workspace");
    if(clientWorkspace&&clientWorkspace!==workspaceId())throw new StudioError("conflict",409);
    if(body.action==="mode")return response({sample,manager:!!env.CORTEXDB_GROUP_MANAGER_TOKEN,group:env.CORTEXDB_AGENT_GROUP??null,
      ...(body.workspace===true?{workspace:workspaceId()}:{}),
      ...(env.CORTEXDB_STUDIO_PORTABLE==="1"?{portable:true}:{}),...(readOnly?{readOnly:true}:{})});
    if(body.action==="pulse"){
      const groups=body.groups;
      if(!Array.isArray(groups)||groups.length<1||groups.length>85||new Set(groups).size!==groups.length)
        throw new StudioError("invalid");
      const paths=groups.map(group=>libraryPath(req,group,sample));
      return response({stamps:paths.map(revision)});
    }
    const read=["list","read","locate","history","erasePreview","detached","checkCopy","reviewCopy","pendingCopy","find"].includes(String(body.action));
    if(readOnly&&!read)throw new StudioError("readOnly",403);
    const path=libraryPath(req,body.group,sample);
    checkStudioInput(body,!!path);
    const stamp=body.action==="read"||body.action==="list"?revision(path):undefined;
    const reply=(value:object)=>response(stamp?{...value,stamp}:value);
    if(!path)return reply(runStudio(getService(),body));
    if(!existsSync(path)){
      if(body.action==="pendingCopy")return response({receipt:null});
      if(body.action==="checkCopy"||body.action==="reviewCopy")return response({status:"unknown"});
      if(body.action==="list")return reply({threads:[],more:false,empty:true});
      if(body.action==="find")return response({hits:[],cursor:null,scanned:0});
      if(body.action!=="start"&&!(body.action==="import"&&body.part===0))throw new StudioError("missing",404);
    }
    opened=new MemoryService({dbPath:path,readonly:read,embeddingStorage:embeddingStorage(env),persistGraph:false,fileKey:null});
    return reply(runStudio(opened,body));
  }catch(error){
    if(error instanceof StudioError)return response({error:error.code},error.status);
    return response({error:"unavailable"},503);
  }finally{opened?.close();}
}
