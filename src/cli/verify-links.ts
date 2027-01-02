/** Exercise the installed MCP process with fresh stores and no credentials.
 * The passed roles describe a plan. No Agent binaries, user configs, launch
 * paths, real conversations or active group databases are read or changed. */
import {Client} from "@modelcontextprotocol/sdk/client/index.js";
import {StdioClientTransport} from "@modelcontextprotocol/sdk/client/stdio.js";
import {mkdtempSync,rmSync} from "node:fs";
import {randomUUID} from "node:crypto";
import {join,resolve,dirname} from "node:path";
import {tmpdir} from "node:os";
import {isValidAgentGroupName} from "./memory-group-name.js";
import {isGroupAccess,type GroupAccess} from "./group-access.js";

export async function verifyLinks(server:string,group:string,roles:GroupAccess[]){
  if(!isValidAgentGroupName(group)||roles.length<2||roles.length>8||!roles.every(isGroupAccess))
    throw Error("Use 2 to 8 read-only or read-write roles.");
  const root=resolve(tmpdir()),home=mkdtempSync(join(root,"cortex-link-"));
  const clients:Client[]=[];
  const other=group==="control"?"contrast":"control";
  const query="studio verification "+randomUUID(),topic="studio-check-"+randomUUID();
  const timeout=6000;
  const check=(ok:unknown)=>{if(!ok)throw Error("Link validation did not complete.");};
  async function connect(name:string,reader=false){
    const client=new Client({name:"studio-link-test",version:"1"});
    clients.push(client);
    const env={HOME:home,USERPROFILE:home,APPDATA:home,LOCALAPPDATA:home,
      CORTEXDB_PATH:join(home,".cortexdb","shared",name,"memory.db"),CORTEXDB_TOOL_PROFILE:"core",
      CORTEXDB_NEURAL:"0",CORTEXDB_AGENT_GROUP:name,HF_HUB_OFFLINE:"1",NODE_ENV:"production",
      ...(reader?{CORTEXDB_READ_ONLY:"1"}:{})};
    const transport=new StdioClientTransport({command:process.execPath,args:[server],env,cwd:home,stderr:"ignore"});
    await client.connect(transport,{timeout});
    check(client.getServerVersion()?.name==="cortexdb-group-"+name);
    const tools=(await client.listTools(undefined,{timeout})).tools.map(t=>t.name);
    check(tools.includes("memory_search")&&tools.includes("memory_write")!==reader);
    return {client,tools:tools.length};
  }
  async function call(client:Client,name:string,args:Record<string,string|number>){
    const result=await client.callTool({name,arguments:args},undefined,{timeout});
    if(result.isError||!Array.isArray(result.content)||typeof result.content[0]?.text!=="string")
      throw Error("Expected a successful tool call.");
    return JSON.parse(result.content[0].text);
  }
  const write=(client:Client,content:string)=>call(client,"memory_write",{content,topic,request_id:randomUUID()});
  async function read(client:Client){
    const data=await call(client,"memory_search",{query,topic,top_k:12});
    if(!Array.isArray(data.ranked))throw Error("Unexpected search result.");
    return data.ranked.map((r:{content:string})=>r.content) as string[];
  }
  try{
    const owner=await connect(group),control=await connect(other);
    const seed=query+" seed",outside=query+" control";
    await write(owner.client,seed);await write(control.client,outside);
    const peers:Awaited<ReturnType<typeof connect>>[]=[];
    const expected=[seed];
    for(const [i,role] of roles.entries()){
      const reader=role==="read-only",peer=await connect(group,reader);
      peers.push(peer);
      const marker=query+" member "+i;
      if(reader){
        let denied=false;
        try{
          const result=await peer.client.callTool({name:"memory_write",arguments:{content:marker,topic,request_id:randomUUID()}},undefined,{timeout});
          denied=result.isError===true;
        }catch(e){
          const code=(e as {code?:number}).code;
          denied=code===-32601||code===-32602;
        }
        check(denied);
      }else{await write(peer.client,marker);expected.push(marker);}
    }
    for(const peer of peers){
      const found=await read(peer.client);
      check(found.length===expected.length&&expected.every(item=>found.includes(item)));
    }
    const isolated=await read(control.client);
    check(isolated.length===1&&isolated[0]===outside);
    return {scope:"isolated-mcp",group,isolated:true,checkedAt:new Date().toISOString(),
      members:peers.map((p,index)=>({tools:p.tools,access:roles[index],read:true,write:roles[index]==="read-only"?"denied":"confirmed",
        received:roles.flatMap((role,i)=>role==="read-write"&&i!==index?[i]:[])}))};
  }finally{
    await Promise.allSettled(clients.map(client=>client.close()));
    if(dirname(home)===root)rmSync(home,{recursive:true,force:true,maxRetries:5,retryDelay:150});
  }
}
