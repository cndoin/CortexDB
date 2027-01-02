// Generate a portable, pinned install directory from the same tarball as the
// release smoke test. The launcher never edits Agent profiles at install time.
import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import {chmodSync,copyFileSync,mkdirSync,readFileSync,writeFileSync} from "node:fs";
import {basename,join,resolve} from "node:path";
import {fileURLToPath} from "node:url";
import {spawnSync} from "node:child_process";

const [input,out,...extra]=process.argv.slice(2);
assert(input&&out&&!extra.length,"usage: node scripts/bundle-studio.mjs <candidate.tgz> <new-directory>");
const source=fileURLToPath(new URL("..",import.meta.url));
for(const script of ["studio-launcher.mjs","studio-sample.mjs"]){
  const checked=spawnSync(process.execPath,["--check",join(source,"scripts",script)],{encoding:"utf8",windowsHide:true});
  assert.equal(checked.status,0,checked.stderr);
}
const pkg=JSON.parse(readFileSync(join(source,"package.json"),"utf8"));
const lock=JSON.parse(readFileSync(join(source,"package-lock.json"),"utf8"));
const {devDependencies,...app}=lock.packages[""];
assert.equal(app.name,pkg.name);
assert.equal(app.version,pkg.version);
const artifact=basename(input);
assert.equal(artifact,"cndoin-cortexdb-"+pkg.version+".tgz");
// A Git shell's GNU tar may parse a drive letter as a remote host.
const tar=process.platform==="win32"?join(process.env.SystemRoot||"C:\\Windows","System32","tar.exe"):"tar";
const packed=spawnSync(tar,["-xOf",resolve(input),"package/package.json"],{encoding:"utf8",windowsHide:true});
assert.equal(packed.status,0,"could not read archive metadata");
const meta=JSON.parse(packed.stdout);
for(const field of ["name","version","bin","dependencies","optionalDependencies"])assert.deepEqual(meta[field],pkg[field]);
const integrity="sha512-"+createHash("sha512").update(readFileSync(input)).digest("base64");
const dep="file:./"+artifact,root=resolve(out);
mkdirSync(root);
const name="cortexdb-studio-local",dependencies={[pkg.name]:dep},version=pkg.version;
const runtime=join(root,"runtime");
mkdirSync(runtime);
copyFileSync(input,join(runtime,artifact));
const write=(path,text)=>writeFileSync(join(root,path),text);
lock.name=name;lock.version=version;
lock.packages[""]={name,version,dependencies};
lock.packages["node_modules/"+pkg.name]={...app,resolved:dep,integrity};
write("runtime/package.json",JSON.stringify({name,version,private:true,dependencies,scripts:{
  studio:"node start.mjs",demo:"node start.mjs --demo",cli:"node node_modules/@cndoin/cortexdb/dist/cli.js"
}},null,2));
write("runtime/package-lock.json",JSON.stringify(lock));
copyFileSync(join(source,"scripts","studio-launcher.mjs"),join(runtime,"start.mjs"));
copyFileSync(join(source,"scripts","studio-sample.mjs"),join(runtime,"sample.mjs"));
for(const [file,script] of [["Open Studio","studio"],["Try Demo","demo"]]){
  write(file+".cmd",["@echo off","setlocal EnableExtensions DisableDelayedExpansion",'pushd "%~dp0runtime" || exit /b 1',
    'where.exe node.exe >nul 2>nul || (echo Install Node.js 22 or newer from https://nodejs.org/ & pause & exit /b 1)',
    'where.exe npm.cmd >nul 2>nul || (echo Install npm with Node.js from https://nodejs.org/ & pause & exit /b 1)',
    "call npm.cmd run "+script,'set "result=%ERRORLEVEL%"',"popd",'if not "%result%"=="0" pause',
    'exit /b %result%',""].join("\r\n"));
  write(file+".command",["#!/bin/sh","set -eu",'cd "$(dirname "$0")/runtime"',
    'command -v npm >/dev/null || { echo "Install Node.js 22+ with npm from https://nodejs.org/" >&2 ; exit 1 ; }',
    "exec npm run "+script,""].join("\n"));
  chmodSync(join(root,file+".command"),0o755);
}
write("README.txt",`CortexDB Studio ${version}

解压到准备长期使用的可写目录。需要 Node.js 22 或更新版及 npm。
Windows 双击 Try Demo.cmd 体验独立示例库，双击 Open Studio.cmd 打开正式工作区。
macOS 可运行相应的 .command 文件。所有平台也可在 runtime 目录运行 npm run demo 或 npm run studio。
首次启动需联网安装锁定版本的依赖并在本机编译界面。不会全局安装。启动后保持终端打开。
在浏览器左下角选择“连接本机”，将终端连接码粘贴到本机页面。不要把连接码发给别人。
保存空间是浏览器草稿。审阅变更并确认才会更新所选配置。手动接入按提示合并，重启客户端。
客户端会引用本目录内的绝对路径，搬迁或删除前先检查注册。按 Ctrl+C 停止。
端口占用时，在 runtime 目录运行 npm run studio -- --port 3390。
首次启动完成后，在 runtime 目录运行 npm run --silent cli -- --version 可检查安装版本。
升级前关闭 Studio、示例和客户端并备份数据。保留旧目录作回退，在原路径新建空目录，再解压新版。请勿混用通用包和 Windows 离线包。
示例数据位于 runtime/sample，真实默认库位于用户主目录下的 .cortexdb。

Extract to a writable, permanent location. Node.js 22+ and npm are required.
On Windows, double-click Try Demo.cmd for the isolated sample, or Open Studio.cmd for the main workspace.
On macOS, use the corresponding .command file. On all platforms, run npm run demo or npm run studio inside runtime.
First launch downloads pinned dependencies and builds the UI. Keep the terminal open.
Use Connect locally with the private code in the terminal. Close with Ctrl+C.
Client registrations use absolute paths. Keep this folder in place.
After first launch, check the local version with npm run --silent cli -- --version inside runtime.
Close Studio, the demo and connected clients before upgrading. Back up your data and keep the old folder for rollback.
Extract into an empty folder at the original path. Keep universal and Windows offline builds separate.
The default library is under .cortexdb in your home folder. Demo data stays in runtime/sample.
`);
console.log(root);
