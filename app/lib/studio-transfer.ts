import {createHash,randomBytes} from "node:crypto";
import {existsSync,lstatSync,readdirSync} from "node:fs";
import {homedir} from "node:os";
import {dirname,resolve,sep} from "node:path";
import {gzipSync,gunzipSync} from "node:zlib";
import {parseUniqueJson} from "../../src/sdk/unique-json";
import {MemoryService} from "../../src/storage/service";
import {assertAgentGroupLocation} from "../../src/storage/agent-group-location";
import {captureLibrary,overview,rehearseLibrary,restoreLibrary,TransferError,type Image} from "../../src/storage/device-transfer";
import {isValidAgentGroupName} from "../../src/cli/memory-group-name";
import {parseSpaces,type Space} from "../studio/spaces";
import {isAgentId} from "../memory-group-model";
import {managerAuthorized} from "./agent-group-control";
import {isLocalWrite} from "./local-write";

const MAX=32*1024*1024,PLAIN=128*1024*1024;
const cache={"Cache-Control":"no-store","X-Content-Type-Options":"nosniff"};
const reply=(value:unknown,status=200)=>Response.json(value,{status,headers:cache});
type Entry={id:string;image:Image};
type Archive={version:1;kind:"cortexdb-device";created:string;entries:Entry[];spaces:Space[]};
type Scope={home:string;current:string;multi:boolean};
function requireValid(ok:unknown,code="invalid"):asserts ok{if(!ok)throw new TransferError(code);}
function scopeFor(req:Request,binary:boolean):Scope {
  const type=binary?"application/octet-stream":"application/json";
  const env=process.env;
  requireValid(req.method==="POST"&&isLocalWrite(req,type)&&!new URL(req.url).search&&
    req.headers.get("origin")===new URL(req.url).protocol+"//"+req.headers.get("host")&&
    [null,"same-origin"].includes(req.headers.get("sec-fetch-site")),"locked");
  requireValid(env.CORTEXDB_PATH&&env.CORTEXDB_AGENT_GROUP===undefined&&env.CORTEXDB_NAMESPACE===undefined&&
    env.CORTEXDB_TENANCY_FILE===undefined&&env.CORTEXDB_KEY_FILE===undefined&&env.CORTEXDB_FILE_KEY_FILE===undefined&&env.CORTEXDB_ENCRYPTION_KEY===undefined&&
    env.CORTEXDB_FILE_KEY===undefined&&env.CORTEXDB_ENCRYPT!=="1"&&(!env.CORTEXDB_READ_ONLY||env.CORTEXDB_READ_ONLY==="0"),"unsupported");
  const current=resolve(env.CORTEXDB_PATH);
  const sample=env.CORTEXDB_STUDIO_SAMPLE_HOME&&dirname(current)===resolve(env.CORTEXDB_STUDIO_SAMPLE_HOME)&&!env.CORTEXDB_GROUP_MANAGER_TOKEN;
  const multi=!!sample||managerAuthorized(req,type);
  if(req.headers.has("authorization"))requireValid(multi,"locked");
  return {home:sample?dirname(current):homedir(),current,multi};
}
const join=(...parts:string[])=>resolve(parts.join(sep));
function directory(path:string){
  const st=lstatSync(path,{throwIfNoEntry:false});
  requireValid(!st||st.isDirectory()&&!st.isSymbolicLink(),"unsupported");
  return !!st;
}
function location(scope:Scope,id:string){
  let path=scope.current;
  if(id!=="current"){
    requireValid(scope.multi,"locked");
    const [kind,name,...rest]=id.split(":");
    requireValid(!rest.length&&name&&(kind==="shared"?isValidAgentGroupName(name):kind==="agents"&&isAgentId(name)));
    const home=join(scope.home,".cortexdb");
    path=join(home,kind,name,"memory.db");
    directory(home);directory(dirname(dirname(path)));directory(dirname(path));
    if(kind==="shared")assertAgentGroupLocation(path,name);
  }
  for(const suffix of ["","-wal","-shm","-journal"]){
    const st=lstatSync(path+suffix,{throwIfNoEntry:false});
    requireValid(!st||st.isFile()&&!st.isSymbolicLink()&&st.nlink===1,"unsupported");
    requireValid(!st||!suffix||existsSync(path),"unsupported");
  }
  return path;
}
function read<T>(scope:Scope,id:string,fn:(s:MemoryService)=>T){
  const path=location(scope,id);
  requireValid(existsSync(path),"missing");
  const service=new MemoryService({dbPath:path,fileKey:null,readonly:true,persistGraph:false});
  try{return service.store.db.transaction(()=>fn(service))();}finally{service.close();}
}
const canonical=(path:string)=>process.platform==="win32"?path.toLowerCase():path;
function inventory(scope:Scope){
  const ids:string[]=[];
  if(scope.multi){
    const home=join(scope.home,".cortexdb");
    if(directory(home))for(const kind of ["shared","agents"]){
      const folder=join(home,kind);
      if(!directory(folder))continue;
      for(const item of readdirSync(folder,{withFileTypes:true})){
        if(!item.isDirectory()||item.isSymbolicLink()||!(kind==="shared"?isValidAgentGroupName(item.name):isAgentId(item.name)))continue;
        if(existsSync(join(folder,item.name,"memory.db")))ids.push(kind+":"+item.name);
      }
    }
  }
  if(existsSync(scope.current)&&!ids.some(id=>canonical(join(scope.home,".cortexdb",...id.split(":"),"memory.db"))===canonical(scope.current)))ids.unshift("current");
  return ids.map(id=>{
    try{return {id,...read(scope,id,s=>overview(s.store.db))};}
    catch{return {id,blocked:true};}
  });
}
function settings(input:unknown,ids:string[]){
  const saved=parseSpaces(JSON.stringify(input));
  return saved.filter(s=>ids.includes("shared:"+s.name)).map(({name,label,color,people})=>({name,label,color,people,removed:[]}));
}
function selection(ids:unknown):asserts ids is string[]{
  requireValid(Array.isArray(ids)&&ids.length>0&&ids.length<=84&&new Set(ids).size===ids.length&&
    ids.every(id=>typeof id==="string"&&id.length<=48));
}
function build(scope:Scope,ids:unknown,spaces:unknown){
  selection(ids);
  let remaining=PLAIN;
  const entries=ids.map(id=>read(scope,id,service=>{
    const {image,bytes}=captureLibrary(service,remaining);
    remaining-=bytes;
    // Apply the same validation to the source snapshot before offering it for download.
    rehearseLibrary(image);
    return {id,image};
  }));
  const data:Archive={version:1,kind:"cortexdb-device",created:new Date().toISOString(),entries,spaces:settings(spaces,ids)};
  const doc=Buffer.from(JSON.stringify(data));
  requireValid(doc.length<=PLAIN,"size");
  const packed=gzipSync(doc);
  requireValid(packed.length<=MAX,"size");
  return new Response(new Uint8Array(packed),{headers:{...cache,"Content-Type":"application/octet-stream"}});
}
function unpack(scope:Scope,packed:Buffer){
  const doc=parseUniqueJson(new TextDecoder("utf-8",{fatal:true}).decode(gunzipSync(packed,{maxOutputLength:PLAIN}))) as Archive;
  requireValid(doc?.kind==="cortexdb-device"&&doc.version===1&&Array.isArray(doc.entries)&&
    typeof doc.created==="string"&&Number.isFinite(Date.parse(doc.created)));
  const ids=doc.entries.map(e=>e.id);
  selection(ids);
  const paths=ids.map(id=>location(scope,id));
  requireValid(new Set(paths.map(canonical)).size===ids.length);
  return {...doc,spaces:settings(doc.spaces,ids)};
}

const receipts=new Map<string,{expires:number;binding:string;available:string[]}>();
async function bodyBytes(request:Request,max:number){
  requireValid(Number(request.headers.get("content-length")??0)<=max,"size");
  const reader=request.body?.getReader();
  requireValid(reader);
  let n=0;
  const chunks:Uint8Array[]=[];
  while(true){
    const part=await reader.read();
    if(part.done)break;
    n+=part.value.byteLength;
    if(n>max){await reader.cancel();throw new TransferError("size");}
    chunks.push(part.value);
  }
  return Buffer.concat(chunks);
}

export async function handleTransfer(req:Request){
  try{
    const action=req.headers.get("x-cortex-action");
    const binary=action==="preview"||action==="restore";
    const scope=scopeFor(req,binary);
    const bytes=await bodyBytes(req,binary?MAX:192*1024);
    if(!binary){
      if(action==="inventory")return reply({libraries:inventory(scope),multi:scope.multi});
      requireValid(action==="export");
      const options=parseUniqueJson(new TextDecoder("utf-8",{fatal:true}).decode(bytes)) as {ids:unknown;spaces:unknown};
      return build(scope,options.ids,options.spaces);
    }
    const binding=createHash("sha256").update(JSON.stringify([scope,req.headers.get("authorization")])).update(bytes).digest("hex");
    const now=Date.now();
    for(const [key,value] of receipts)if(value.expires<=now)receipts.delete(key);
    if(action==="preview"){
      const doc=unpack(scope,bytes);
      const libraries=doc.entries.map(({id,image})=>{
        const stats=rehearseLibrary(image);
        const path=location(scope,id);
        let occupied=false,blocked=false;
        if(existsSync(path)){
          try{occupied=read(scope,id,s=>overview(s.store.db).occupied);}catch{blocked=true;}
        }
        return {id,...stats,occupied,blocked};
      });
      const receipt=randomBytes(32).toString("hex");
      if(receipts.size>=32)receipts.delete(receipts.keys().next().value!);
      receipts.set(receipt,{binding,expires:now+600000,available:libraries.filter(l=>!l.occupied&&!l.blocked).map(l=>l.id)});
      return reply({libraries,receipt,created:doc.created,spaces:doc.spaces});
    }
    const key=req.headers.get("x-cortex-preview")??"";
    const pending=receipts.get(key);
    requireValid(pending&&pending.binding===binding,"conflict");
    receipts.delete(key);
    const ids=(req.headers.get("x-cortex-libraries")??"").split(",");
    selection(ids);
    requireValid(ids.every(id=>pending.available.includes(id)),"conflict");
    const doc=unpack(scope,bytes);
    const restored:string[]=[],failed:string[]=[];
    // Each database gets an independent atomic transaction. A concurrent writer
    // may have populated a destination since preview. Report only verified commits.
    for(const {id,image} of doc.entries){
      if(!ids.includes(id))continue;
      let service:MemoryService|undefined;
      try{
        service=new MemoryService({dbPath:location(scope,id),fileKey:null,persistGraph:false});
        restoreLibrary(service,image);
        restored.push(id);
      }catch{failed.push(id);}
      finally{service?.close();}
    }
    return reply({restored,failed,spaces:settings(doc.spaces,restored)});
  }catch(error){
    const code=error instanceof TransferError?error.message:"invalid";
    return reply({error:code},code==="locked"?403:code==="conflict"?409:code==="size"?413:400);
  }
}
