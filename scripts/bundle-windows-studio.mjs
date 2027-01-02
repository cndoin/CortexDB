#!/usr/bin/env node
// Produce one Windows-only ZIP. The universal Studio ZIP still supports
// macOS, Linux and users who supply their own Node.js installation.
import assert from "node:assert/strict";
import {spawnSync} from "node:child_process";
import {createHash} from "node:crypto";
import {copyFileSync,cpSync,existsSync,mkdirSync,mkdtempSync,readFileSync,readdirSync,rmSync,writeFileSync} from "node:fs";
import {basename,dirname,join,relative,resolve,sep} from "node:path";
import {fileURLToPath} from "node:url";

const [input,out,option,web,...extra]=process.argv.slice(2);
assert(input&&out&&!extra.length&&(!option||option==="--web-build"&&web&&!process.env.CI),
  "usage: node scripts/bundle-windows-studio.mjs <candidate.tgz> <new-directory> [--web-build <.next>] (local smoke only)");
assert.equal(process.platform,"win32");
assert.equal(process.arch,"x64");
assert(Number(process.versions.node.split(".")[0])>=22);
const distribution=process.env.NODE_DISTRIBUTION_LICENSE||join(dirname(process.execPath),"LICENSE");
assert(existsSync(distribution)&&readFileSync(distribution,"utf8").includes("Node.js is licensed for use"),
  "Use the official Node.js distribution with its LICENSE, or set NODE_DISTRIBUTION_LICENSE to the matching file.");
const scripts=fileURLToPath(new URL(".",import.meta.url));
const read=file=>JSON.parse(readFileSync(file,"utf8"));
const hash=file=>createHash("sha256").update(readFileSync(file)).digest("hex");
const target=resolve(out);
const version=read(join(scripts,"..","package.json")).version;
const name="CortexDB-Studio-"+version+"-windows-x64",archive=join(target,name+".zip");
const tar=join(process.env.SystemRoot||"C:\\Windows","System32","tar.exe");
const run=(exe,argv,cwd)=>{
  const result=spawnSync(exe,argv,{cwd,windowsHide:true,stdio:"inherit",timeout:900_000,
    env:{...process.env,NEXT_TELEMETRY_DISABLED:"1",CORTEXDB_NEURAL:"0",HF_HUB_OFFLINE:"1"}});
  if(result.error)throw result.error;
  assert.equal(result.status,0,basename(exe)+" failed: "+(result.signal??result.status));
};
mkdirSync(target); // No overwrites, and no stale package files.
const temp=mkdtempSync(join(target,"work-")),root=join(temp,name),runtime=join(root,"runtime");
try{
  run(process.execPath,[join(scripts,"bundle-studio.mjs"),resolve(input),root],temp);
  const check=join(scripts,"studio-check-clients.mjs");
  run(process.execPath,["--check",check],temp);
  const lock=read(join(runtime,"package-lock.json"));
  const expected=lock.packages["node_modules/@cndoin/cortexdb"];
  assert.equal(expected.version,version);
  copyFileSync(check,join(runtime,"check-clients.mjs"));
  copyFileSync(process.execPath,join(runtime,"node.exe"));
  copyFileSync(distribution,join(runtime,"NODE-LICENSE.txt"));

  // Only the build host uses npm. Never execute a dependency's install script.
  const stage=join(temp,"s");
  mkdirSync(stage);
  for(const file of ["package.json","package-lock.json",basename(input)])copyFileSync(join(runtime,file),join(stage,file));
  run(process.env.ComSpec||"cmd.exe",["/d","/s","/c","npm.cmd ci --omit=dev --ignore-scripts --no-audit --no-fund --workspaces=false"],stage);
  const modules=join(stage,"node_modules"),app=join(modules,"@cndoin","cortexdb");
  const build=join(app,".next");
  assert.equal(read(join(app,"package.json")).version,version);
  run(process.execPath,[join(app,"dist","cli.js"),"--version"],app);
  if(web){
    cpSync(resolve(web),build,{recursive:true,filter:file=>!["cache","dev","trace","types","diagnostics"].includes(basename(file))});
  }else{
    // Build in the installed package so webpack, native bindings and alias
    // resolution follow the same route as the universal ZIP installer.
    run(process.execPath,[join(modules,"next","dist","bin","next"),"build","--webpack"],app);
  }
  const buildId=readFileSync(join(build,"BUILD_ID"),"utf8").trim();
  assert(buildId&&existsSync(join(build,"server","app","studio","page.js")));
  assert(existsSync(join(modules,"better-sqlite3","prebuilds","win32-x64.node")));
  const payload=join(runtime,"windows-runtime.tar.gz");
  const files=[];
  for(const entry of readdirSync(modules,{recursive:true,withFileTypes:true})){
    const path=relative(stage,join(entry.parentPath,entry.name)).split(sep).join("/");
    assert(path.startsWith("node_modules/")&&!/[\r\n]/.test(path));
    if(path.startsWith("node_modules/.bin/")||entry.isDirectory())continue;
    assert(entry.isFile(),"Unexpected link or special file: "+path);
    // Keep runtime packages and licensing notices. Skip caches, debug
    // artifacts, foreign OS binaries and browser-only ONNX distributions.
    if(path.endsWith(".map")||path.endsWith(".tsbuildinfo")||/\.d\.[cm]?ts$/.test(path)||
      /\/\.next\/(?:cache|dev|types|diagnostics|trace|trace-build)(?:\/|$)/.test(path)||
      /\/prebuilds\/(?:darwin|linux|android|freebsd|win32-arm64)/.test(path)||
      /\/onnxruntime-node\/bin\/napi-v\d+\/(?!win32\/x64\/)/.test(path)||
      /\/onnxruntime-web\/dist\/(?!ort\.node\.)/.test(path))continue;
    files.push(path);
  }
  const manifest=join(temp,"runtime-files.txt");
  writeFileSync(manifest,files.sort().join("\n")+"\n");
  // Keep Unicode parent folders in cwd, outside tar.exe's argument encoding.
  run(tar,["-czf",relative(stage,payload),"-T",relative(stage,manifest)],stage);
  writeFileSync(join(runtime,"windows.json"),JSON.stringify({version,node:process.version,integrity:expected.integrity,
    sha256:hash(payload),nodeSha256:hash(process.execPath),packageSha256:hash(input),buildId,files:files.length,localWebBuild:!!web},null,2));
  // The non-Windows entry points belong to the universal archive only.
  for(const file of ["Open Studio.command","Try Demo.command"])rmSync(join(root,file));
  for(const [file,arg] of [["Open Studio",""],["Try Demo","--demo"],["Check Clients","--check-clients"]]){
    writeFileSync(join(root,file+".cmd"),["@echo off","setlocal EnableExtensions DisableDelayedExpansion",
      "chcp 65001 >nul",'pushd "%~dp0runtime" || exit /b 1','set "NODE_OPTIONS="','set "NODE_PATH="',
      '".\\node.exe" start.mjs --windows '+arg+' %*','set "result=%ERRORLEVEL%"',"popd",
      file==="Check Clients"?"pause":'if not "%result%"=="0" pause',"exit /b %result%",""].join("\r\n"));
  }
  writeFileSync(join(root,"README.txt"),[
    "CortexDB Studio "+version+" · Windows x64 · Node.js "+process.version,
    ...(web?["LOCAL SMOKE ONLY. Not a release build."]:[]),"",
    "解压到可长期保留的短路径，例如 D:\\CortexDB。Windows 10/11 x64 需要系统 tar.exe 和约 2 GB 可用空间。",
    "无需预装 Node.js、npm 或在线编译。首次打开会校验并展开随附运行时。",
    "双击 Try Demo.cmd 体验独立示例，Open Studio.cmd 打开正式工作区。终端保持打开，按 Ctrl+C 退出。",
    "在“连接本机”中输入本次终端显示的私密连接码。客户端配置需单独预览和确认。",
    "双击 Check Clients.cmd 核对已识别的客户端是否引用其他安装。手动接入请另行核对。",
    "默认库在用户主目录 .cortexdb，示例位于 runtime\\sample。客户端会保存本目录内的绝对路径。",
    "升级前请备份数据和客户端配置并关闭窗口。保留整个旧目录，将新版本解压到原路径的空目录。",
    "先试用示例并检查客户端。需要回退时关闭新版，将旧目录放回原路径，并按需使用升级前的备份。",
    "端口被占用时，在命令提示符中运行 \"Open Studio.cmd\" --port 3390。","",
    "Extract into a short, permanent writable folder. Windows 10/11 x64 requires system tar.exe and about 2 GB free.",
    "No global Node.js, npm or online build is needed. First use checks and unpacks the included runtime.",
    "Open Studio.cmd starts the real workspace. Try Demo.cmd uses runtime\\sample. Keep the terminal open. Ctrl+C stops it.",
    "Use Connect locally with the private code shown in the terminal. Review changes before updating client profiles.",
    "Run Check Clients.cmd to inspect resolved registrations. Check manual profiles separately.",
    "Keep the installation path stable. The default database is under .cortexdb in your home directory.",
    "Before upgrading, back up data and profiles. Close clients and Studio, retain the entire old folder and extract",
    "the new build at the original empty path. Try Demo and Check Clients first. Roll back by restoring the previous",
    "folder at the same path while stopped, using pre-upgrade backups if needed.",
    'For another port, use "Open Studio.cmd" --port 3390 in Command Prompt.',""
  ].join("\r\n"));
  run(tar,["-a","-cf",relative(temp,archive),name],temp);
  console.log(JSON.stringify({archive,sha256:hash(archive),version,node:process.version,files:files.length,localWebBuild:!!web}));
}finally{
  // Only the fresh child created with mkdtemp above is ever removed.
  assert.equal(dirname(temp),target);
  rmSync(temp,{recursive:true,force:true,maxRetries:8,retryDelay:200});
}
