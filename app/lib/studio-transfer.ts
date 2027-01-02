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
import {workspaceId} from "./studio-request";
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
// All destination paths come from local, managed roots. A different name
// for a private library stays private, even when shared spaces are enabled.
function pathFor(scope:Scope,id:string){
  if(id==="current")return scope.current;
  requireValid(scope.multi,"locked");
  const [kind,name,...rest]=id.split(":");
  requireValid(!rest.length&&name&&((kind==="shared"||kind==="restored")?isValidAgentGroupName(name):kind==="agents"&&isAgentId(name)));
  return join(scope.home,".cortexdb",kind,name,"memory.db");
}
function location(scope:Scope,id:string){
  const path=pathFor(scope,id);
  if(id!=="current"){
    const [kind,name]=id.split(":");
    const home=join(scope.home,".cortexdb");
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
    if(directory(home))for(const kind of ["shared","agents","restored"]){
      const folder=join(home,kind);
      if(!directory(folder))continue;
      for(const item of readdirSync(folder,{withFileTypes:true})){
        if(!item.isDirectory()||item.isSymbolicLink()||!(kind==="agents"?isAgentId(item.name):isValidAgentGroupName(item.name)))continue;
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
  requireValid(new Set(ids.map(id=>canonical(pathFor(scope,id)))).size===ids.length);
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
  let bytes:Buffer;
  try{bytes=gunzipSync(packed,{maxOutputLength:PLAIN});}
  catch(error){
    if((error as NodeJS.ErrnoException).code==="ERR_BUFFER_TOO_LARGE")throw new TransferError("size");
    throw error;
  }
  const doc=parseUniqueJson(new TextDecoder("utf-8",{fatal:true}).decode(bytes)) as Archive;
  requireValid(doc?.kind==="cortexdb-device"&&doc.version===1&&Array.isArray(doc.entries)&&
    typeof doc.created==="string"&&Number.isFinite(Date.parse(doc.created)));
  const ids=doc.entries.map(e=>e.id);
  selection(ids);
  const paths=ids.map(id=>pathFor(scope,id));
  requireValid(new Set(paths.map(canonical)).size===ids.length);
  return {...doc,spaces:settings(doc.spaces,ids)};
}

type Mappings=Record<string,string>;
type Outcome={restored:string[];failed:string[];issues:Mappings;destinations:Mappings};
type Receipt={expires:number;binding:string;identity:string;available:string[];destinations:Mappings;changes:string;
  outcome?:Outcome};
// Keep no file, passphrase, message, draft label or token. A one-use receipt
// remains queryable briefly if the response was lost after the last COMMIT.
const receipts=new Map<string,Receipt>();
function targets(scope:Scope,ids:string[],changes:string){
  const destinations:Mappings=Object.fromEntries(ids.map(id=>[id,id]));
  const seen=new Set<string>();
  if(changes)for(const pair of changes.split(",")){
    const [id,name,...rest]=pair.split("=");
    requireValid(!rest.length&&name&&ids.includes(id)&&!seen.has(id)&&isValidAgentGroupName(name));
    seen.add(id);
    const fresh=(id.startsWith("shared:")?"shared:":"restored:")+name;
    requireValid(!ids.includes(fresh)&&canonical(pathFor(scope,fresh))!==canonical(scope.current));
    destinations[id]=fresh;
  }
  const paths=Object.values(destinations).map(id=>canonical(pathFor(scope,id)));
  requireValid(new Set(paths).size===ids.length);
  return destinations;
}
function remapSpaces(doc:Archive,ids:string[],destinations:Mappings){
  const saved=settings(doc.spaces,ids);
  for(const id of ids){
    if(!id.startsWith("shared:"))continue;
    const name=destinations[id].slice("shared:".length);
    const draft=saved.find(s=>"shared:"+s.name===id);
    if(draft&&id!==destinations[id]){
      draft.name=name;
      // Ensure the user can distinguish the restored copy from the local
      // conversation with its old name, even if both drafts had one label.
      const suffix=" · "+name;
      draft.label=draft.label.slice(0,64-suffix.length).replace(/[\uD800-\uDFFF]$/u,"")+suffix;
    }else if(!draft&&saved.length<50){
      saved.push({name,label:name,color:saved.length%7,people:{},removed:[]});
    }
  }
  return saved;
}
function issue(error:unknown){
  if(error instanceof TransferError)return error.message;
  const code=(error as NodeJS.ErrnoException)?.code??"";
  if(code==="SQLITE_FULL"||code==="ENOSPC")return "space";
  if(code.startsWith("SQLITE_BUSY")||code.startsWith("SQLITE_LOCKED"))return "busy";
  return "failed";
}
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
    // Reject a tab left open while a different library or server takes over
    // the same port. Check before opening a file or reading a transfer body.
    const workspace=workspaceId(),client=req.headers.get("x-cortex-workspace");
    requireValid(client===null||client===workspace,"conflict");
    const bytes=await bodyBytes(req,binary?MAX:192*1024);
    const now=Date.now();
    for(const [key,value] of receipts)if(value.expires<=now)receipts.delete(key);
    const identity=createHash("sha256").update(JSON.stringify([workspace,scope,req.headers.get("authorization")])).digest("hex");
    const key=req.headers.get("x-cortex-preview")??"";
    const pending=receipts.get(key);
    if(!binary){
      if(action==="inventory")return reply({libraries:inventory(scope),multi:scope.multi});
      if(action==="status"){
        requireValid(pending&&pending.identity===identity&&pending.outcome,"conflict");
        return reply(pending.outcome);
      }
      requireValid(action==="export");
      const options=parseUniqueJson(new TextDecoder("utf-8",{fatal:true}).decode(bytes)) as {ids:unknown;spaces:unknown};
      return build(scope,options.ids,options.spaces);
    }
    const binding=createHash("sha256").update(identity).update(bytes).digest("hex");
    const changes=req.headers.get("x-cortex-destinations")??"";
    const selected=req.headers.get("x-cortex-libraries");
    if(action==="preview"){
      const doc=unpack(scope,bytes);
      const ids=selected===null?doc.entries.map(e=>e.id):selected.split(",");
      selection(ids);
      requireValid(ids.every(id=>doc.entries.some(entry=>entry.id===id)));
      const destinations=targets(scope,ids,changes);
      const libraries=doc.entries.filter(entry=>ids.includes(entry.id)).map(({id,image})=>{
        const stats=rehearseLibrary(image);
        const target=destinations[id];
        let occupied=false,blocked=false;
        try{
          const path=location(scope,target);
          if(existsSync(path))occupied=id!==target||read(scope,target,s=>overview(s.store.db).occupied);
        }catch{blocked=true;}
        return {id,target,...stats,occupied,blocked};
      });
      const receipt=randomBytes(32).toString("hex");
      if(receipts.size>=32)receipts.delete(receipts.keys().next().value!);
      receipts.set(receipt,{identity,binding,expires:Date.now()+600000,changes,destinations,
        available:libraries.filter(l=>!l.occupied&&!l.blocked).map(l=>l.id)});
      return reply({libraries,receipt,created:doc.created,spaces:remapSpaces(doc,ids,destinations),multi:scope.multi});
    }
    requireValid(pending&&!pending.outcome&&pending.binding===binding&&pending.changes===changes,"conflict");
    const ids=(selected??"").split(",");
    selection(ids);
    requireValid(ids.every(id=>pending.available.includes(id)),"conflict");
    const doc=unpack(scope,bytes);
    const destinations=Object.fromEntries(ids.map(id=>[id,pending.destinations[id]]));
    const outcome:Outcome={restored:[],failed:[],issues:{},destinations};
    // Recheck under the same SQLite writer lock as insertion. Open failures
    // remain isolated to one library. A changed target can never be replaced.
    for(const {id,image} of doc.entries){
      if(!ids.includes(id))continue;
      const target=destinations[id];
      let service:MemoryService|undefined;
      try{
        const path=location(scope,target);
        requireValid(id===target||!existsSync(path),"occupied");
        service=new MemoryService({dbPath:path,fileKey:null,persistGraph:false});
        restoreLibrary(service,image,{refresh:false});
        outcome.restored.push(id);
      }catch(error){outcome.failed.push(id);outcome.issues[id]=issue(error);}
      finally{try{service?.close();}catch{/* An already verified commit remains durable. */}}
    }
    pending.outcome=outcome;pending.expires=Date.now()+600000;
    return reply({...outcome,spaces:remapSpaces(doc,outcome.restored,destinations)});
  }catch(error){
    const code=error instanceof TransferError?error.message:"invalid";
    return reply({error:code},code==="locked"?403:code==="conflict"?409:code==="size"?413:400);
  }
}
