// Runs from the extracted runtime directory. Install into a fresh staging
// directory so failed updates never erase a working copy or its registrations.
import {createHash} from "node:crypto";
import {copyFileSync,existsSync,lstatSync,mkdirSync,mkdtempSync,readFileSync,readdirSync,renameSync,rmSync,unlinkSync,writeFileSync} from "node:fs";
import {join,relative,resolve} from "node:path";
import {spawn,spawnSync} from "node:child_process";
import {fileURLToPath} from "node:url";
import {createServer} from "node:net";
import {once} from "node:events";
import {setTimeout as delay} from "node:timers/promises";

const root=fileURLToPath(new URL(".",import.meta.url));
const read=file=>JSON.parse(readFileSync(file,"utf8"));
if(Number(process.versions.node.split(".")[0])<22)throw Error("Node.js 22+ required");
const npm=process.env.npm_execpath;
const opts=process.argv.slice(2);
const prebuilt=opts.includes("--windows")||existsSync(join(root,"windows.json"));
if(!prebuilt&&!npm)throw Error("Run npm run studio in the extracted runtime folder.");
const demo=opts.includes("--demo");
const checkClients=opts.includes("--check-clients");
const args=opts.filter(v=>!["--no-open","--demo","--windows","--check-clients"].includes(v));
if(checkClients&&(!prebuilt||demo||args.length))throw Error("Run Check Clients.cmd separately.");
if(args.length&&!(args.length===2&&args[0]==="--port"&&/^\d+$/.test(args[1])))throw Error("Use --port NUMBER or --no-open");
const port=Number(args[1]??(demo?3334:3333));
if(!Number.isInteger(port)||port<1024||port>65535)throw Error("Choose a port from 1024 to 65535.");
const host="127.0.0.1",base="http://"+host+":"+port;
const manifest=read(join(root,"package.json")),lock=read(join(root,"package-lock.json"));
const expected=lock.packages["node_modules/@cndoin/cortexdb"];
const filename="cndoin-cortexdb-"+manifest.version+".tgz";
if(lock.name!=="cortexdb-studio-local"||manifest.name!==lock.name||manifest.version!==lock.version||
  expected?.version!==manifest.version||expected.resolved!=="file:./"+filename||
  manifest.dependencies["@cndoin/cortexdb"]!==expected.resolved||!/^cndoin-cortexdb-[\w.-]+\.tgz$/.test(filename))
  throw Error("Studio installer files do not match. Extract the complete ZIP again.");

const modules=join(root,"node_modules");
const app=join(modules,"@cndoin","cortexdb");
const cli=join(app,"dist","cli.js");
const stamp=join(modules,".studio-ready");
// A matching npm package alone does not imply the correct UI, Node or native build.
const windows=prebuilt?read(join(root,"windows.json")):null;
if(prebuilt&&(!windows||process.platform!=="win32"||process.arch!=="x64"||
  process.version!==windows.node||manifest.version!==windows.version||
  resolve(process.execPath).toLowerCase()!==resolve(root,"node.exe").toLowerCase()||
  !/^[a-f0-9]{64}$/.test(windows.sha256)||!windows.buildId||windows.integrity!==expected.integrity))
  throw Error("Windows bundle mismatch. Extract the complete Windows x64 ZIP and run its .cmd file.");
const stampValue=[expected.integrity,process.platform,process.arch,process.versions.modules,
  ...(prebuilt?[windows.sha256]:[])].join("/");
const pidPath=join(root,".studio-running-"+process.pid);
const preparing=join(root,".studio-preparing");
let ownsLock=false,registered=false,child,stopping=false;
function checkActive(pid){
  if(!Number.isSafeInteger(pid)||pid<=0)throw Error("Invalid Studio process marker.");
  try{process.kill(pid,0);return true;}
  catch(e){if(e.code==="ESRCH")return false;throw e;}
}
function removeMarker(path){
  try{unlinkSync(path);}catch(e){if(e.code!=="ENOENT")throw e;}
}
function unlock(){
  if(ownsLock){removeMarker(preparing);ownsLock=false;}
}
function cleanup(){
  if(registered){removeMarker(pidPath);registered=false;}
  unlock();
}
process.on("exit",cleanup);
function stop(signal){
  if(stopping)return;
  stopping=true;
  if(child?.pid&&child.exitCode===null&&child.signalCode===null){
    // The CLI also owns Next.js. Stop only this launcher's process tree.
    if(process.platform==="win32"){
      const taskkill=join(process.env.SystemRoot||"C:\\Windows","System32","taskkill.exe");
      spawnSync(taskkill,["/PID",String(child.pid),"/T","/F"],{stdio:"ignore",windowsHide:true});
    }else{
      try{process.kill(-child.pid,signal);}catch(error){if(error.code!=="ESRCH")throw error;}
    }
  }
}
for(const signal of ["SIGINT","SIGTERM","SIGHUP"])process.on(signal,()=>stop(signal));

// Hold one cross-process lock through first build and startup. A second demo
// or real window can run concurrently after the first server is listening.
async function acquire(){
  const deadline=Date.now()+8*60_000;
  let warned=false;
  while(!stopping){
    try{
      writeFileSync(preparing,String(process.pid),{flag:"wx",mode:0o600});
      ownsLock=true;return;
    }catch(e){if(e.code!=="EEXIST")throw e;}
    if(!warned){console.log("Waiting for the other Studio startup to finish...");warned=true;}
    const info=lstatSync(preparing,{throwIfNoEntry:false});
    if(!info)continue;
    if(!info.isFile())throw Error("Unexpected Studio startup marker.");
    let pid;
    try{pid=Number(readFileSync(preparing,"utf8"));}catch(e){if(e.code==="ENOENT")continue;throw e;}
    if(pid&&!checkActive(pid)){
      const now=lstatSync(preparing,{throwIfNoEntry:false});
      if(now&&info.ino===now.ino&&info.mtimeMs===now.mtimeMs)removeMarker(preparing);
      continue;
    }
    if(Date.now()>deadline)throw Error("Studio is still starting. Check the other terminal.");
    await delay(350);
  }
}
function run(argv,cwd,env,pipe=false){
  child=spawn(process.execPath,argv,{cwd,env,windowsHide:true,detached:process.platform!=="win32",
    stdio:["inherit",pipe?"pipe":"inherit","inherit"]});
  return once(child,"close").then(([code])=>code);
}

function checkPrebuilt(pkg){
  const id=join(pkg,".next","BUILD_ID");
  const checks=[join(pkg,"dist","mcp","server.js"),join(pkg,".next","server","app","studio","page.js"),
    join(pkg,"..","..","next","dist","bin","next"),
    join(pkg,"..","..","better-sqlite3","prebuilds","win32-x64.node")];
  if(!existsSync(id)||readFileSync(id,"utf8").trim()!==windows.buildId||checks.some(file=>!existsSync(file)))
    throw Error("Incomplete prebuilt runtime. Extract the full ZIP in an empty folder.");
}
async function unpackWindows(stage){
  const payload=join(root,"windows-runtime.tar.gz");
  if(!existsSync(payload)||createHash("sha256").update(readFileSync(payload)).digest("hex")!==windows.sha256)
    throw Error("Incomplete Windows runtime archive. Download and extract the complete ZIP again.");
  const tar=join(process.env.SystemRoot||"C:\\Windows","System32","tar.exe");
  if(!existsSync(tar))throw Error("System tar.exe is required. Use Windows 10 1803 or newer, or the universal Studio ZIP.");
  console.log("Preparing the bundled Studio runtime offline...");
  // Windows tar may narrow its command-line arguments to the system code
  // page. Pass the Unicode directory as cwd and only the relative ASCII
  // name of the verified archive to tar. The stage is a fresh child of root.
  child=spawn(tar,["-xzf",relative(stage,payload)],{cwd:stage,windowsHide:true,stdio:"inherit"});
  return once(child,"close").then(([code])=>code);
}

async function install(){
  const info=lstatSync(modules,{throwIfNoEntry:false});
  if(info&&!info.isDirectory())throw Error("Cannot install over a linked node_modules directory.");
  if(existsSync(cli)&&existsSync(stamp)&&readFileSync(stamp,"utf8")===stampValue&&
      read(join(app,"package.json")).version===expected.version){
    if(prebuilt)checkPrebuilt(app);
    return;
  }
  for(const name of readdirSync(root)){
    const match=/^\.studio-running-(\d+)$/.exec(name);
    if(!match)continue;
    if(checkActive(Number(match[1])))throw Error("Close all Studio and demo windows before upgrading.");
    removeMarker(join(root,name));
  }
  if(info&& !existsSync(stamp)&&readdirSync(modules).length)
    throw Error("Existing unrecognized node_modules. Extract Studio in a new, empty folder.");
  const integrity="sha512-"+createHash("sha512").update(readFileSync(join(root,filename))).digest("base64");
  if(integrity!==expected.integrity)throw Error("Incomplete Studio archive. Download and extract the ZIP again.");
  console.log("Installing CortexDB Studio in",root);
  const stage=mkdtempSync(join(root,".studio-setup-"));
  const prior=join(root,".studio-previous-"+Date.now());
  try{
    if(!prebuilt)for(const file of ["package.json","package-lock.json",filename])copyFileSync(join(root,file),join(stage,file));
    const code=prebuilt?await unpackWindows(stage):await run([resolve(npm),"ci","--omit=dev","--ignore-scripts","--no-audit","--no-fund","--workspaces=false"],stage,process.env);
    if(stopping)return;
    const staged=join(stage,"node_modules"),pkg=join(staged,"@cndoin","cortexdb");
    if(code!==0||!existsSync(join(pkg,"dist","cli.js")))throw Error(prebuilt?
      "Extraction incomplete. Check disk space and try a shorter local folder path.":"Installation incomplete. Check network and npm, then retry.");
    if(read(join(pkg,"package.json")).version!==expected.version)throw Error("Installed version mismatch.");
    if(prebuilt)checkPrebuilt(pkg);
    writeFileSync(join(staged,".studio-ready"),stampValue);
    if(info)renameSync(modules,prior);
    try{renameSync(staged,modules);}
    catch(error){if(info)renameSync(prior,modules);throw error;}
    if(info)console.log("Previous runtime retained at",prior);
  }finally{
    // Only the fresh scratch folder allocated above belongs to this install.
    rmSync(stage,{force:true,recursive:true,maxRetries:6,retryDelay:200});
  }
}

function openPage(url){
  if(opts.includes("--no-open"))return;
  const [program,...args]=process.platform==="win32"?["rundll32.exe","url.dll,FileProtocolHandler",url]:
    [process.platform==="darwin"?"open":"xdg-open",url];
  const browser=spawn(program,args,{stdio:"ignore",windowsHide:true});
  browser.on("error",()=>console.log(url));
  browser.unref();
}

async function start(){
  if(checkClients){
    await install();
    const {checkRegistrations}=await import("./check-clients.mjs");
    await checkRegistrations(app);
    return;
  }
  const probe=createServer();
  probe.listen(port,host);
  try{await once(probe,"listening");}
  catch{throw Error("Port unavailable. Try "+(prebuilt?'"'+(demo?'Try Demo':'Open Studio')+'.cmd" --port 3390':
    "npm run "+(demo?"demo":"studio")+" -- --port 3390"));}
  try{await install();}
  finally{probe.close();await once(probe,"close");}
  if(stopping)return;
  const env={...process.env,NEXT_TELEMETRY_DISABLED:"1"};
  if(prebuilt){
    const homePath=join(root,".studio-location");
    const location=createHash("sha256").update(resolve(root).toLowerCase()).digest("hex");
    if(existsSync(homePath)){
      if(readFileSync(homePath,"utf8")!==location)
        console.warn("This Studio folder moved. Run Check Clients.cmd before deleting the previous version.");
    }else writeFileSync(homePath,location,{flag:"wx",mode:0o600});
  }
  let launch=["--manage-agents"];
  if(demo){
    const sample=join(root,"sample");
    mkdirSync(sample,{recursive:true});
    if(!lstatSync(sample).isDirectory())throw Error("The demo requires an independent sample directory.");
    for(const key of Object.keys(env))if(/^CORTEXDB_/i.test(key))delete env[key];
    Object.assign(env,{HOME:sample,USERPROFILE:sample,APPDATA:sample,LOCALAPPDATA:sample,
      CORTEXDB_NEURAL:"0",CORTEXDB_STUDIO_SAMPLE_HOME:sample});
    launch=["--db",join(sample,"studio.db")];
  }
  env.CORTEXDB_STUDIO_PORTABLE="1";
  writeFileSync(pidPath,String(port),{mode:0o600});
  registered=true;
  const done=run([cli,"studio",...launch,"--port",String(port)],root,env,true);
  let printed=false,carry="";
  child.stdout.on("data",chunk=>{
    process.stdout.write(chunk);
    if(printed)return;
    const text=carry+chunk.toString();
    if(text.includes(base+"/studio"))printed=true;
    carry=text.slice(-64);
  });
  // Use the HTTP response, not a version-specific Next.js console message.
  const deadline=Date.now()+8*60_000;
  while(!stopping&&child.exitCode===null&&child.signalCode===null){
    if(Date.now()>deadline)throw Error("Studio startup timed out.");
    if(printed){
      let mode;
      try{
        const reply=await fetch(base+"/api/studio",{method:"POST",headers:{"Content-Type":"application/json",Origin:base},
          body:'{"action":"mode"}',redirect:"error",signal:AbortSignal.timeout(2500)});
        if(reply.ok)mode=await reply.json();
      }catch{/* the first connection may precede the listening socket */}
      if(mode?.sample===demo&&mode.manager===!demo){
        if(demo){
          const {seedSample}=await import("./sample.mjs");
          await seedSample(port);
          console.log("Demo ready");
        }else console.log("Studio ready");
        unlock();
        if(!stopping)openPage(base+(demo?"/studio":"/studio#network"));
        break;
      }
    }
    await Promise.race([done,delay(350)]);
  }
  const code=await done;
  if(!stopping)process.exitCode=code??1;
}
try{
  await acquire();
  if(!stopping)await start();
}catch(e){
  stop("SIGTERM");
  console.error(e.message);
  process.exitCode=1;
}finally{cleanup();}
