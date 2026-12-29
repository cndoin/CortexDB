import {existsSync} from "node:fs";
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
    if(body.action==="mode")return response({sample,manager:!!env.CORTEXDB_GROUP_MANAGER_TOKEN,group:env.CORTEXDB_AGENT_GROUP??null,
      ...(env.CORTEXDB_STUDIO_PORTABLE==="1"?{portable:true}:{}),...(readOnly?{readOnly:true}:{})});
    const read=body.action==="list"||body.action==="read";
    if(readOnly&&!read)throw new StudioError("readOnly",403);
    if(body.group===""){
      checkStudioInput(body);
      return response(runStudio(getService(),body));
    }
    if(typeof body.group!=="string"||!isValidAgentGroupName(body.group))throw new StudioError("invalid");
    if(!sample&&!managerAuthorized(req))throw new StudioError("denied",403);
    checkStudioInput(body,true);
    // Do not accidentally use inherited database, project, encryption or HTTP
    // settings for a second store. Advanced setups must open the correct DB directly.
    if(env.CORTEXDB_AGENT_GROUP!==undefined||env.CORTEXDB_NAMESPACE!==undefined||env.CORTEXDB_TENANCY_FILE!==undefined||
      env.CORTEXDB_ENCRYPT==="1"||env.CORTEXDB_KEY_FILE!==undefined||env.CORTEXDB_ENCRYPTION_KEY!==undefined||
      env.CORTEXDB_FILE_KEY_FILE!==undefined||env.CORTEXDB_FILE_KEY!==undefined)
      throw new StudioError("advanced",409);
    const root=sample?resolve(env.CORTEXDB_STUDIO_SAMPLE_HOME!):homedir();
    const path=resolve([root,".cortexdb","shared",body.group,"memory.db"].join(sep));
    assertAgentGroupLocation(path,body.group);
    if(!existsSync(path)){
      if(body.action==="list")return response({threads:[],more:false,empty:true});
      if(body.action!=="start")throw new StudioError("missing",404);
    }
    opened=new MemoryService({dbPath:path,readonly:read,embeddingStorage:embeddingStorage(env),persistGraph:false,fileKey:null});
    return response(runStudio(opened,body));
  }catch(error){
    if(error instanceof StudioError)return response({error:error.code},error.status);
    return response({error:"unavailable"},503);
  }finally{opened?.close();}
}
