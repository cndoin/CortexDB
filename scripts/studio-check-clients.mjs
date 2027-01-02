// Runs from a prebuilt Studio runtime. Only the local user can explicitly
// start this check. No launch commands from profiles are ever executed.
import {createRequire} from "node:module";
import {join,win32} from "node:path";
import {pathToFileURL} from "node:url";

export function foreignLauncher(entry,node,server){
  const argv=Array.isArray(entry?.command)?entry.command:
    Array.isArray(entry?.args)?[entry.command,...entry.args]:[];
  if(argv.length!==2||!argv.every(v=>typeof v==="string"&&win32.isAbsolute(v)))return false;
  const canonical=value=>win32.normalize(value).toLowerCase();
  const [runtime,script]=argv.map(canonical);
  if(!runtime.endsWith("\\node.exe")||!script.endsWith("\\dist\\mcp\\server.js"))return false;
  return runtime!==canonical(node)||script!==canonical(server);
}

export async function checkRegistrations(app){
  const load=file=>import(pathToFileURL(join(app,"dist",file)).href);
  const [{inspectMemoryGroups},{resolveAllAgents},{parseUniqueJson},{readBoundedFile}]=await Promise.all([
    load("cli/agent-group-command.js"),load("cli/agents.js"),load("sdk/unique-json.js"),load("ingest/bounded-file.js")
  ]);
  const {parse}=createRequire(join(app,"package.json"))("smol-toml");
  const server=join(app,"dist","mcp","server.js");
  const status=inspectMemoryGroups({runner:"node",path:server});
  const profiles=new Map(resolveAllAgents().map(agent=>[agent.definition.id,agent]));
  const inspected=new Map(),review=new Set(),moved=new Set(),matches=new Set();
  const check=(id,name,state)=>{
    if(state==="matching"){matches.add(id);return;}
    if(state==="absent"||state==="manual")return;
    if(state!=="different"){review.add(id);return;}
    // Read only a profile the regular status check has already validated.
    // An unknown registration shape is never assumed to be a moved build.
    try{
      if(!inspected.has(id)){
        const {definition,configPath}=profiles.get(id);
        const source=readBoundedFile(configPath,64*1024*1024,"Profile too large").toString("utf8");
        let servers;
        if(definition.format==="toml")servers=parse(source).mcp_servers;
        else{
          const json=parseUniqueJson(source);
          servers=definition.nativeOpenCode?json.mcp?.servers:json.mcpServers;
        }
        inspected.set(id,servers);
      }
      const servers=inspected.get(id);
      if(servers&&Object.hasOwn(servers,name)&&foreignLauncher(servers[name],process.execPath,server)){
        moved.add(id);return;
      }
    }catch{/* manual review only */}
    review.add(id);
  };
  for(const profile of status.agents)check(profile.agent,"cortexdb",profile.private);
  for(const group of status.groups)for(const member of group.members)check(member.agent,"cortexdb-group-"+group.name,member.state);
  const names=items=>[...items].sort().join(", ")||"-";
  console.log("CortexDB · 已解析的客户端配置 / Resolved profiles · read only");
  console.log("当前路径匹配 / Matching registrations      ",names(matches));
  console.log("引用其他安装 / Other Node or server path   ",names(moved));
  console.log("需要手动核对 / Review settings or access   ",names(review));
  console.log("手动接入和其他配置实例需另行核对。本次检查未写入客户端。");
  console.log("Manual clients and other profiles require separate checks. No client files changed.");
  if(moved.size||review.size){
    console.log("保留旧目录，先在 Studio 预览注册，确认新路径和权限，再重启客户端。");
    console.log("Keep the old installation. Preview the expected path and permissions in Studio before restarting clients.");
  }
  return {matching:[...matches],moved:[...moved],review:[...review]};
}
