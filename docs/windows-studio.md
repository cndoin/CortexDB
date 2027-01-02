# Studio for Windows x64

[简体中文](#windows-zh-cn) · [Release downloads](https://github.com/cndoin/CortexDB/releases/latest) · [Device migration](device-migration.md)

## Open Studio offline

1. On a Windows 10 or 11 x64 PC with the system `tar.exe`, download the release ZIP ending in `-windows-x64.zip`. Reserve about 2 GB of free space. Choose the universal ZIP if you use a different OS or supply your own Node.js.
2. Compare the ZIP's SHA-256 digest with the corresponding line in the release's `SHA256SUMS`. Extract the whole folder into a short, permanent, writable location such as `D:\CortexDB`. Do not run from the ZIP preview.
3. Double-click **Try Demo.cmd** for eight example conversations in an isolated local library. **Open Studio.cmd** opens the actual workspace. Both scripts use the included Node.js and production build. First launch verifies and extracts a bundled runtime. Installation and local startup need no npm, compiler or internet connection.
4. Leave the terminal open. The browser opens automatically. If needed, open [the demo](http://127.0.0.1:3334/studio) or [the main workspace](http://127.0.0.1:3333/studio#network) yourself. If a port is busy, run `"Open Studio.cmd" --port 3390` from Command Prompt in the extracted folder. Use Ctrl+C to stop.
5. To manage client configurations, choose **Connect locally** and enter the private code from this terminal. Stay on the local page. Review the exact library, role and profile before applying changes. Fully restart the selected clients and verify a write and read in a disposable group. Client installation, model downloads and external services can still need a network connection.

The offline launcher accepts names with spaces and non-English characters. Keep the path short to leave room for nested packages. If a previous installation reported `Error opening archive` and showed question marks in the path, extract a fresh 2.2.0 ZIP into an empty folder. Keep the old directory until your libraries and clients have been checked.

The default library is under `%USERPROFILE%\.cortexdb`. Demo data stays in `runtime\sample`. A custom database, namespace or encryption configuration can change the real workspace. Check it before writing.

### Check clients and roll back

- Run **Check Clients.cmd** after extraction and before removing the old installation. It checks the currently resolved automatic profiles. It prints client names by category and never runs commands from those profiles. A client can have matching and mismatched registrations in different spaces. A new project folder, manual client or alternate profile requires a separate check.
- An **Other Node or server path** entry means a recognized local launcher references a different Node executable or server file. This can also be an intentional second installation. Keep the previous installation until you confirm the new one. The command of a registration made by the universal ZIP may still refer to system Node.js.
- Review differences in Studio. If an existing entry belongs to a different launcher, back up that profile first. Use its original installation to remove the exact registration before registering it with this copy, or review a manual merge of only the expected command and server argument. Preserve the database path, group, permissions and unrelated entries. Restart the affected clients.
- Before an upgrade, back up the data, configuration files and any external keys separately. Stop both launchers and connected clients. Keep the complete previous installation as a sibling. Extract the new version at the original, now empty path. Try the demo, check client paths, then verify a saved conversation and its permissions.
- If those checks fail, stop the new version. Keep its directory for diagnosis, restore the previous directory at the original path and restore only the profiles changed in this upgrade. For incompatible data changes, preserve the newer data first and restore the pre-upgrade backup into a separate location. Replacing the application folder does not undo database changes.

## Windows (zh-CN)

### 在本机启动

1. 在 Windows 10 或 11 x64 电脑上选择结尾为 `-windows-x64.zip` 的发行包。系统需要自带 `tar.exe`，建议预留 2 GB 空间。其他系统或希望使用自己安装的 Node.js 时可选通用 ZIP。
2. 用 PowerShell 的 `Get-FileHash -Algorithm SHA256 -LiteralPath .\下载的文件名.zip` 计算摘要，对照同一发行版的 `SHA256SUMS`。将整个文件夹解压到较短、可写且长期保留的路径，例如 `D:\CortexDB`。请先完成解压，再运行启动脚本。
3. 双击 **Try Demo.cmd** 打开独立示例库，双击 **Open Studio.cmd** 打开真实工作区。首次启动会校验并展开随包运行时，之后可直接启动。两种方式均使用随附的 Node.js 和已编译的 Studio，安装及本机启动可离线完成。
4. 保持终端开启。浏览器通常会自动打开，也可直接访问[示例](http://127.0.0.1:3334/studio)或[正式工作区](http://127.0.0.1:3333/studio#network)。如端口已占用，请在解压目录的命令提示符中运行 `"Open Studio.cmd" --port 3390`。退出时按 Ctrl+C。
5. 管理客户端配置时，选择「连接本机」，在本机页面粘贴本次终端显示的私密连接码。预览目标库、权限和配置实例，确认后再应用。完全重启所选客户端，并在独立的测试组验证一次写入与读回。外部客户端、模型下载和在线服务仍可能需要联网。

离线包支持包含空格和中文等字符的目录。建议保留较短的路径，为多层依赖目录留出空间。旧安装若显示 `Error opening archive` 且路径出现问号，请将新版完整解压到空目录，核对记忆库和客户端之前保留旧目录。

默认真实库位于 `%USERPROFILE%\.cortexdb`，示例保存在 `runtime\sample`。如配置了特定数据库、命名空间或加密密钥，先核对当前工作区。

### 检查客户端、升级与回退

- 解压后、移除旧安装前，双击 **Check Clients.cmd**。它只读检查当前能解析的自动配置，按类别显示客户端名称，保留原文件，也不会执行配置里的命令。同一客户端在不同空间的配置可能分属多个类别。手动接入、其他项目目录和未选中的配置实例仍需单独检查。
- 「引用其他安装」代表识别出的 Node 或 MCP 服务端路径与当前安装有差异。有意保留第二套安装也会出现此提示。从通用包迁移时，原客户端可能仍指向系统 Node.js。核实前保留旧目录。
- 在 Studio 预览差异。若旧注册属于另一个启动器，先备份对应配置。可以用原安装移除精确匹配的注册，再使用新版重新加入。手动合并时仅检查命令和服务端参数，保留数据库路径、组名、权限及其他条目。修改后重启客户端。
- 升级前分别备份记忆、客户端配置和外部密钥。关闭两个启动器和相关客户端。保留完整旧目录，将新版解压到原来的空路径。先打开示例并检查客户端，再验证一条真实对话和对应权限。
- 如需回退，关闭新版并保留新版目录，将旧安装还原到原路径，恢复升级时实际变动的配置。程序目录回退不会撤销数据库变更。遇到数据格式不兼容时，先保留升级后数据，再将升级前备份恢复到独立位置。

## Build and test a Windows release

Use an official Windows x64 Node.js distribution with npm and its matching `LICENSE`. When the license is stored separately, set `NODE_DISTRIBUTION_LICENSE` to that exact file. Start in the release checkout with the same version of the npm tarball that passed verification. The output and extraction folders below must be new. A build host needs access to pinned dependencies or a populated npm cache.

```powershell
$version = node -p "require('./package.json').version"
$name = "CortexDB-Studio-$version-windows-x64"
node scripts/bundle-windows-studio.mjs ".\release-artifacts\cndoin-cortexdb-$version.tgz" .\win-output
if ($LASTEXITCODE) { throw "Bundle failed" }
New-Item -ItemType Directory -Path .\win-expanded | Out-Null
& "$env:SystemRoot\System32\tar.exe" -xf ".\win-output\$name.zip" -C .\win-expanded
if ($LASTEXITCODE) { throw "Extraction failed" }
node scripts/smoke-studio-bundle.mjs ".\win-expanded\$name" --windows
if ($LASTEXITCODE) { throw "Windows smoke failed" }
```

The release job verifies the original tarball against its checksums, builds inside the installed package and launches the actual Windows scripts in a temporary home with Chinese, Korean and a space in the path. It strips Node and npm from PATH and points the npm registry and outbound HTTP proxies at an unavailable loopback port. It checks web assets, isolated data, CLI version, encrypted MCP writes and read-only access, an occupied port, a synthetic old client path, failure during upgrade, restart and shutdown. This is a local software test. It does not measure first-time human success or prove an air-gapped machine was used.
