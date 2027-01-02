import {isValidAgentGroupName} from "../../src/cli/memory-group-name";
import {isAgentId,memoryManual,memoryPrivateManual,type AgentId,type MemoryBatchPlan,type MemoryGroupStatus} from "../memory-group-model";
import {isGroupAccess,type GroupAccess} from "../../src/cli/group-access";

export const colors=["#5e62e7","#16a487","#ea8742","#bc5fd2","#348ce5","#df627e","#769838"];
export type Space={name:string;label:string;color:number;people:Partial<Record<AgentId,GroupAccess>>;removed:AgentId[]};
export const members=(space?:Space)=>Object.keys(space?.people??{}) as AgentId[];
export const examples:Space[]=[
  {name:"atelier",label:"创意设计",color:0,people:{"minimax-code":"read-write","deepseek-harness":"read-write"},removed:[]},
  {name:"product",label:"产品研发",color:1,people:{"deepseek-harness":"read-write",codex:"read-write","gemini":"read-only"},removed:[]},
  {name:"research",label:"研究笔记",color:2,people:{gemini:"read-write","kimi-code":"read-write",hermes:"read-only"},removed:[]},
];

export function parseSpaces(raw:string):Space[]{
  const data:unknown=JSON.parse(raw);
  if(!Array.isArray(data)||data.length>50)throw Error("invalid");
  const names=new Set<string>();
  return data.map(value=>{
    if(!value||typeof value.name!=="string"||!isValidAgentGroupName(value.name)||names.has(value.name)||
      typeof value.label!=="string"||!value.label.trim()||value.label.length>64||
      !Number.isInteger(value.color)||!colors[value.color]||!value.people||typeof value.people!=="object"||
      Array.isArray(value.people)||!Object.entries(value.people).every(([id,role])=>isAgentId(id)&&isGroupAccess(role))||
      !Array.isArray(value.removed)||!value.removed.every((id:unknown)=>isAgentId(id)&&!value.people[id])||
      new Set(value.removed).size!==value.removed.length)throw Error("invalid");
    names.add(value.name);
    return {name:value.name,label:value.label,color:value.color,people:value.people,removed:value.removed};
  });
}

// Saved choices override the snapshot only for explicitly edited members.
// Removing a visual draft alone must never synthesize any Leave operation.
export function overlaySpaces(drafts:Space[],status:MemoryGroupStatus|null){
  const result=drafts.map(s=>({...s,people:{...s.people}}));
  for(const g of status?.groups??[]){
    let row=result.find(s=>s.name===g.name);
    if(!row){
      row={name:g.name,label:g.name,color:result.length%colors.length,removed:[],people:{}};
      result.push(row);
    }
    for(const item of g.members)if(item.state==="matching"&&!row.removed.includes(item.agent))
      row.people[item.agent]??=item.access??"read-write";
  }
  return result;
}

export function operations(space:Space,snapshot:MemoryGroupStatus|null):MemoryBatchPlan {
  const group=snapshot?.groups.find(g=>g.name===space.name);
  const match=(id:AgentId)=>group?.members.find(m=>m.agent===id);
  const plan:MemoryBatchPlan={schema_version:1,operations:[]};
  for(const id of members(space)){
    const actual=match(id);
    if(memoryManual.has(id)||actual?.state==="matching"&&(actual.access??"read-write")===space.people[id])continue;
    plan.operations.push({action:"join",group:space.name,target:id,access:space.people[id]});
  }
  for(const id of space.removed){
    if(!memoryManual.has(id)&&match(id))plan.operations.push({action:"leave",group:space.name,target:id});
  }
  return plan;
}

export let workspace="";
export async function post<T>(path:"studio"|"agent-groups",input:object,token="",signal?:AbortSignal,profile?:string):Promise<T>{
  const mode=path==="studio"&&"action" in input&&input.action==="mode";
  const result=await fetch("/api/"+path,{method:"POST",credentials:"same-origin",cache:"no-store",redirect:"error",
    referrerPolicy:"no-referrer",headers:{"Content-Type":"application/json",...(token?{Authorization:"Bearer "+token}:{}),
      ...(path==="agent-groups"&&profile&&profile!=="default"?{"X-Cortex-Profile":profile}:{}),
      ...(path==="studio"&&!mode&&workspace?{"X-Cortex-Workspace":workspace}:{})},
    body:JSON.stringify(input),signal:signal??AbortSignal.timeout(90000)});
  const body=await result.json();
  if(!result.ok||body.ok===false)throw Error(result.status===403?"locked":result.status===409?"conflict":result.status===413?"size":result.status===400?"invalid":"error");
  if(mode&&typeof body.workspace==="string")workspace=body.workspace;
  return body as T;
}

export const profiles:Partial<Record<AgentId,string>>={
  "minimax-code":".mcp.json · MiniMax Code / MCode",
  "zcode":"~/.zcode/cli/config.json · mcp.servers",
  "kimi-code":"~/.kimi/mcp.json · KIMI_SHARE_DIR",
  "workbuddy":"~/.workbuddy/mcp.json",
  pi:"pi install npm:pi-mcp-adapter  →  ~/.pi/agent/mcp.json",
  "antigravity":"MCP → mcp_config.json", "codebuddy":"~/.codebuddy/mcp.json",
  qoder:"MCP → JSON", "deepseek-harness":"DeepSeek Harness · Cordis · --patch *.cordis.yml",
  codex:"~/.codex/config.toml · CODEX_HOME", "claude-code":"~/.claude.json · CLAUDE_CONFIG_DIR",
  gemini:"~/.gemini/settings.json", openclaw:"openclaw.json · mcp.servers", hermes:"~/.hermes/config.yaml · mcp_servers",
  "opencode-v1":"opencode.json · mcp", "lm-studio":"mcp.json", zed:"settings.json · context_servers",
  vscode:".vscode/mcp.json · servers", amp:"amp.mcpServers", "mcp-json":"MCP · stdio · mcpServers"
};
export const aliases:Partial<Record<AgentId,string>>={
  "kimi-code":"kimi-cli chemi code 月之暗面", "minimax-code":"mcode 海螺","deepseek-harness":"dsh deepseek harmony 深度求索",
  zcode:"zhipu 智谱 glm z.ai","workbuddy":"workbard 腾讯", "claude-code":"cloud code anthropic",
  gemini:"google", pi:"pi agent", "qwen-code":"通义千问","openclaw":"open claw opencrawl opencloud 龙虾"
};
export const findAgent=([id,label]:readonly [AgentId,string],term:string)=>
  (id+" "+label+" "+(aliases[id]??"")).toLowerCase().includes(term.toLowerCase().trim());

export function command(id:AgentId,space?:Space,role:GroupAccess="read-write",create=false){
  if(space)return "cortexdb memory-group "+(memoryManual.has(id)?"export ":"join ")+space.name+" --target "+id+
    " --access "+role+(memoryManual.has(id)?"":create?" --create --dry-run":" --dry-run");
  return memoryPrivateManual.has(id)?"cortexdb mcp-config --target "+id+" --isolated --core-tools":
    "cortexdb install --target "+id+" --isolated --create --dry-run";
}
