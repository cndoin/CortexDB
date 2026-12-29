import { isValidAgentGroupName } from "../src/cli/memory-group-name.js";
import { parseUniqueJson } from "../src/sdk/unique-json.js";

export const memoryTargets = [
  ["codex", "Codex"], ["claude-code", "Claude Code"], ["deepseek-harness", "DeepSeek Harness"],
  ["hermes", "Hermes"], ["gemini", "Gemini CLI"], ["cursor", "Cursor"],
  ["claude-desktop", "Claude Desktop"], ["qwen-code", "Qwen Code"], ["opencode", "OpenCode V2"],
  ["windsurf", "Windsurf"], ["devin", "Devin"], ["cline", "Cline"], ["roo-code", "Roo Code"],
  ["copilot", "Copilot CLI"], ["continue", "Continue"], ["kiro", "Kiro"], ["openclaw", "OpenClaw"],
  ["langchain", "LangChain"], ["continue-cli", "Continue CLI"], ["opencode-v1", "OpenCode V1"],
  ["zed", "Zed"], ["amp", "Amp"], ["lm-studio", "LM Studio"], ["vscode", "VS Code (legacy)"],
] as const;
export type AgentId = typeof memoryTargets[number][0];
export const memoryPrivateManual = new Set<AgentId>(["deepseek-harness", "hermes", "openclaw", "langchain", "continue-cli", "opencode-v1", "zed", "amp", "lm-studio", "vscode"]);
export const memoryManual = new Set<AgentId>([...memoryPrivateManual,"continue"]);
export const MAX_BATCH_OPERATIONS=100;
export const agentLabel = (id: AgentId) => memoryTargets.find(([key]) => key === id)![1];
const ids = new Set<string>(memoryTargets.map(([id]) => id));
export function isAgentId(value: unknown): value is AgentId { return typeof value === "string" && ids.has(value); }
export type GroupDraft = {name: string; join: AgentId[]; leave: AgentId[]};
export type MemoryDraft = {version: 1; groups: GroupDraft[]; private: AgentId[]};
export const initialDraft: MemoryDraft = {version: 1, groups: [], private:["codex"]};
export const MEMORY_DRAFT_KEY = "cortexdb-memory-groups-draft-v1";
export const MAX_GROUPS = 50;
const MAX_STATUS_BYTES = 200_000;
const matchStates = ["matching","different","disabled","unreadable"] as const;
const agentStates = ["present","absent","unreadable","manual"] as const;
const privateStates = [...matchStates,"absent","manual"] as const;
type MatchState = typeof matchStates[number];
type AgentState = typeof agentStates[number];
type PrivateState = typeof privateStates[number];

export type MemoryGroupStatus = {
  schema_version: 1;
  scope?: "resolved_profiles_only";
  groups: {name:string; local_store?:"present"|"absent"|"unsafe"; members:{agent:AgentId; state:MatchState}[]}[];
  agents:{agent:AgentId; state:AgentState; private:PrivateState}[];
};

const record = (value:unknown): value is Record<string,unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
function safeGroup(value:unknown): value is string {return typeof value === "string" && isValidAgentGroupName(value);}
const exactState = <T extends string>(values:readonly T[],value:unknown): value is T =>
  typeof value === "string" && (values as readonly string[]).includes(value);
const distinct = (values:string[]) => new Set(values).size === values.length;
const agentArray = (value:unknown): value is AgentId[] => Array.isArray(value) && value.length <= ids.size && value.every(isAgentId) && distinct(value);

/** Only whitelisted group names and agent IDs leave this function. No paths or configuration text. */
export function parseMemoryDraft(raw:string):MemoryDraft | null {
  try {
    if(raw.length > MAX_STATUS_BYTES) return null;
    const value:unknown=parseUniqueJson(raw);
    if(!record(value) || value.version!==1 || !Array.isArray(value.groups) || value.groups.length>MAX_GROUPS || !agentArray(value.private)) return null;
    const groups:GroupDraft[]=[];
    for(const item of value.groups){
      if(!record(item) || !safeGroup(item.name) || !agentArray(item.join) || !agentArray(item.leave) || item.join.some(id=>(item.leave as AgentId[]).includes(id))) return null;
      groups.push({name:item.name,join:[...item.join],leave:[...item.leave]});
    }
    if(!distinct(groups.map(group=>group.name))) return null;
    return {version:1,groups,private:[...value.private]};
  }catch{return null;}
}

/** Strictly validate known schema and project to non-sensitive status fields. Never persist this snapshot. */
export function parseMemoryStatus(raw:string):MemoryGroupStatus | null {
  try{
    if(raw.length > MAX_STATUS_BYTES) return null;
    const value:unknown=parseUniqueJson(raw);
    if(!record(value) || value.schema_version!==1 || (value.scope!==undefined&&value.scope!=="resolved_profiles_only") || !Array.isArray(value.groups) || value.groups.length>500 || !Array.isArray(value.agents) || value.agents.length>ids.size) return null;
    const groups:MemoryGroupStatus["groups"]=[], agents:MemoryGroupStatus["agents"]=[];
    for(const item of value.groups){
      if(!record(item)||!safeGroup(item.name)||!Array.isArray(item.members)||item.members.length>ids.size || (item.local_store!==undefined&&!exactState(["present","absent","unsafe"],item.local_store))) return null;
      const members:MemoryGroupStatus["groups"][number]["members"]=[];
      for(const member of item.members){
        if(!record(member)||!isAgentId(member.agent)||!exactState(matchStates,member.state))return null;
        members.push({agent:member.agent,state:member.state});
      }
      if(!distinct(members.map(member=>member.agent)))return null;
      groups.push({name:item.name,members,...(item.local_store!==undefined?{local_store:item.local_store as "present"|"absent"|"unsafe"}:{})});
    }
    for(const item of value.agents){
      if(!record(item)||!isAgentId(item.agent)||!exactState(agentStates,item.state)||!exactState(privateStates,item.private))return null;
      agents.push({agent:item.agent,state:item.state,private:item.private});
    }
    if(!distinct(groups.map(group=>group.name))||!distinct(agents.map(agent=>agent.agent)))return null;
    return {schema_version:1,...(value.scope==="resolved_profiles_only"?{scope:value.scope}:{}),groups,agents};
  }catch{return null;}
}

export function createMemoryCommands(draft:MemoryDraft,mode:"private"|"groups",unsafeGroups:ReadonlySet<string>=new Set(),status:MemoryGroupStatus|null=null) {
  const preview:string[]=[],apply:string[]=[],inspect:string[]=[],probe:string[]=[];
  const manualLeave:{name:string;agent:AgentId}[]=[], manualJoin:{name:string;agent:AgentId}[]=[];
  if(mode==="private"){
    for(const id of draft.private){
      if(memoryPrivateManual.has(id)) preview.push(`cortexdb mcp-config --target ${id} --isolated --core-tools`);
      else {
        preview.push(`cortexdb install --target ${id} --isolated --dry-run`);
        apply.push(`cortexdb install --target ${id} --isolated\ncortexdb doctor --target ${id} --isolated`);
      }
      inspect.push(`cortexdb ui --target ${id==="opencode-v1"?"opencode":id} --isolated`);
    }
  }else{
    for(const group of draft.groups){
      if(!safeGroup(group.name))continue;
      for(const id of group.join){
        if(memoryManual.has(id)){preview.push(`cortexdb memory-group export ${group.name} --target ${id}`);manualJoin.push({name:group.name,agent:id});}
        else{
          const command=`cortexdb memory-group join ${group.name} --target ${id}`;
          preview.push(command+" --dry-run");apply.push(command);
          if(!unsafeGroups.has(group.name))probe.push(`cortexdb memory-group probe ${group.name} --target ${id}`);
        }
      }
      for(const id of group.leave){
        if(memoryManual.has(id))manualLeave.push({name:group.name,agent:id});
        else{
          const command=`cortexdb memory-group leave ${group.name} --target ${id}`;
          preview.push(command+" --dry-run");apply.push(command);
        }
      }
      if(!unsafeGroups.has(group.name))inspect.push(`cortexdb ui --share-group ${group.name}`);
    }
    for(const group of status?.groups??[]){
      if(unsafeGroups.has(group.name))continue;
      const planned=draft.groups.find(item=>item.name===group.name);
      for(const member of group.members){
        if(member.state==="matching"&&!memoryManual.has(member.agent)&&!planned?.leave.includes(member.agent))
          probe.push(`cortexdb memory-group probe ${group.name} --target ${member.agent}`);
      }
    }
  }
  return {preview:preview.join("\n"),apply:apply.join("\n\n"),inspect:[...new Set(inspect)].join("\n"),probe:[...new Set(probe)].join("\n"),manualLeave,manualJoin};
}

export type MemoryBatchPlan = {schema_version:1;operations:{action:"join"|"leave";group:string;target:AgentId}[]};
export function createMemoryBatchPlan(draft:MemoryDraft):MemoryBatchPlan {
  const operations:MemoryBatchPlan["operations"]=[];
  for(const group of draft.groups){
    if(!safeGroup(group.name))continue;
    for(const action of ["join","leave"] as const){
      for(const target of group[action]){
        if(!memoryManual.has(target))operations.push({action,group:group.name,target});
      }
    }
  }
  return {schema_version:1,operations};
}

export type MemoryOverlapRelation = {group:string; planned?:"join"|"leave"; actual?:MatchState};
export function createMembershipOverview(draft:MemoryDraft,status:MemoryGroupStatus|null){
  const byAgent=new Map<AgentId,Map<string,MemoryOverlapRelation>>();
  function relation(agent:AgentId,group:string){
    let groups=byAgent.get(agent);
    if(!groups){groups=new Map();byAgent.set(agent,groups);}
    let item=groups.get(group);
    if(!item){item={group};groups.set(group,item);}
    return item;
  }
  for(const group of status?.groups??[]){
    for(const member of group.members)relation(member.agent,group.name).actual=member.state;
  }
  for(const group of draft.groups){
    for(const action of ["join","leave"] as const){
      for(const agent of group[action])relation(agent,group.name).planned=action;
    }
  }
  const rows=memoryTargets.flatMap(([agent])=>{
    const groups=[...(byAgent.get(agent)?.values()??[])].filter(item=>item.planned!==undefined||item.actual==="matching");
    return groups.length?[{agent,groups}]:[];
  });
  const overlaps=rows.filter(row=>row.groups.filter(item=>item.actual==="matching").length>1).length;
  const plannedOverlaps=rows.filter(row=>row.groups.filter(item=>item.planned!=="leave"&&(item.actual==="matching"||item.planned==="join")).length>1).length;
  return {rows,overlaps,plannedOverlaps,groupCount:new Set([...draft.groups.map(group=>group.name),...(status?.groups??[]).map(group=>group.name)]).size};
}
