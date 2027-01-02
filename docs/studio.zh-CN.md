# CortexDB Studio · 对话与交叉记忆

**[下载 Studio 2.2.0](https://github.com/cndoin/CortexDB/releases/download/v2.2.0/CortexDB-Studio-2.2.0.zip)** · [设备迁移](device-migration.md) · [验收记录](experiments/release-2.2.0.zh-CN.md)

下面的界面来自 Windows 生产构建，图中的会话和角色是隔离示例数据。在侧栏选择[高级检查器](inspector-ux-principles.md)可查看当前库的关系、时间线和提交历史。

![对话管理](images/studio/studio-chats.png)

## 从零开始

Windows x64 推荐[内置运行环境的离线包](https://github.com/cndoin/CortexDB/releases/download/v2.2.0/CortexDB-Studio-2.2.0-windows-x64.zip)。解压到可长期保留的短路径，双击 `Try Demo.cmd` 或 `Open Studio.cmd`。第一次打开会在本地校验、展开运行环境。通过 `Check Clients.cmd` 核对旧安装路径。[升级、回退与端口设置](windows-studio.md)

下面说明通用包的用法。

1. 安装 Node.js 22 或更高版本及 npm。将发行 ZIP 解压到可写、长期保留的目录，避免在压缩包预览中直接运行。
2. 想先体验，可双击 `Try Demo.cmd`，macOS 上使用 `Try Demo.command`，或在 `runtime` 目录运行 `npm run demo`，示例库与客户端配置隔离。正式使用时，Windows 双击 `Open Studio.cmd`，macOS 上使用 `Open Studio.command`。其他平台在解压后的 `runtime` 目录运行 `npm run studio`。首次启动通过 npm 安装锁定的依赖，并在本地构建界面。没有缓存时需联网。启动器使用自己的目录，保留全局安装。
3. 保持终端开启。若浏览器未自动打开，请点击终端里的本机地址。Try Demo 进入 `/studio`，Open Studio 进入 `/studio#network`。端口占用时，在 `runtime` 目录运行 `npm run studio -- --port 3390`。按 Ctrl+C 停止。
4. 在 Open Studio 中选择左下角「连接本机」，粘贴本次终端的连接码。在本页断开连接或刷新即可清除页面中的连接码。不要把连接码发到聊天中。仅保存草稿不会改动任何客户端配置。
5. 选定角色后检查变更预览，确认时再写入。每份客户端配置独立备份与替换，跨文件操作可能部分完成。遇到错误先刷新核对。手动接入需要自行合并导出的配置项。完全重启相关客户端后检查 MCP 工具列表。

安装器生成的注册引用绝对路径。移动安装目录前，先保留原目录并查看已接入的客户端。运行目录中的命令可用 `npm run --silent cli -- --version` 核对。已有 CLI 安装的用户也可以在本地 tarball 所在目录执行以下命令。全局安装会更新同名命令。

```sh
npm install -g --ignore-scripts ./cndoin-cortexdb-2.2.0.tgz
cortexdb studio
cortexdb studio --manage-agents
```

最后两条启动命令任选一条。普通 `studio` 打开当前库，支持编辑对话和本地草稿。`--manage-agents` 额外开启会话管理接口，连接后才能打开其他命名共享库或应用配置。按需使用 `cortexdb studio --target codex` 或 `cortexdb studio --share-group design` 直接打开指定库。后者的会话指令会指向该组。加密库、命名空间和租户配置应直接打开对应库。

源码用户在包含 `app/studio/` 的工作树执行 `npm ci --ignore-scripts`、`npm run build`、`node dist/cli.js studio --manage-agents`。高级权限矩阵仍位于同一服务的 `/#agent-memory`。

## 更换电脑与恢复记忆

在侧栏打开「设备迁移」。连接本机可选择多个库。用独立密码导出，在新电脑预览后逐库恢复。已有数据的库会保留，空间角色先恢复为草稿，客户端配置需在目标机重新确认。[逐步操作、容量和加密库说明](device-migration.md)

![选择导出的库](images/studio/studio-transfer.png)

## 按项目组合成员

![选择成员与空间](images/studio/studio-map.png)

点「新建共享空间」，填写任意语言的名称和一个 1 到 17 位的小写英文、数字或连字符标识符。起始字符用字母或数字。名称和颜色保存在浏览器，标识符对应磁盘目录。可按下面的例子创建两个空间。

| 空间 | MiniMax Code | DeepSeek Harness | Codex | Gemini CLI | Pi |
| --- | --- | --- | --- | --- | --- |
| 设计 `design` | 读写 | 读写 | — | — | — |
| 研发 `build` | — | 读写 | 读写 | 只读 | 只读 |

点击 DeepSeek 节点会高亮两条路径。下方任意选两个 Agent，可以查看计划中双方直接共享的空间。实线表示读写，虚线表示只读。右栏区分草稿、已配置和手动接入。下图展示成员编辑。

![设置每位成员的权限](images/studio/studio-edit.png)

- 每组使用独立的 `~/.cortexdb/shared/<标识符>/memory.db`，工具注册名为 `cortexdb-group-<标识符>`。读写成员可增删和修正记忆。只读成员需使用已建立的库。
- 默认注册与额外组注册独立。DeepSeek 可以主动把两个空间里的信息转述出去，CortexDB 不自动把两个库联通。同一操作系统账号下的访问设置用来控制正常工具操作，并非操作系统文件隔离。
- 移除浏览器草稿保留磁盘数据及真实配置。退出某个组时在编辑器中将该成员设为「未加入」，保存后预览并确认变更。手动成员须在客户端移除该项并重启。旧版注册、已复制的消息和已有数据库均保留。
- 浏览器按地址和端口分别保存语言、主题、侧栏和空间草稿。更换浏览器或端口后，重新连接可读回已管理的自动配置，手动项的实际加载情况需在对应客户端检查。

## 对话与记忆如何配合

1. 在左侧选库，新建对话或导入聊天记录。顶部搜索标题和最近消息预览，Ctrl+K 或 ⌘K 打开跨库全文搜索。可限定说话者、日期、收藏和对话状态。范围包括本页已打开且仍可访问的库。结果可逐页查找并跳回原位置。会话内可搜索当前载入的消息。长对话可向前分页，完整导出会读取其他页。
2. 输入框写入所选库。输入法选词时回车不会提交，Shift+Enter 换行。「交给 Agent」会复制一段含目标 MCP 服务和 `session_id` 的指令。把它发给已接入的成员，选择对应组的 `memory_search`，读写成员确认结果后可用 `memory_write`。Studio 自身没有代发模型请求。
3. Agent 使用同一空间和会话 ID 写入后，打开中的对话会定期刷新。无会话 ID 的普通记忆显示为「空间动态」。列表汇总当前库和本页已打开的共享库。未打开的项目、客户端云端历史、工具调用结果和系统提示不会自动进入对话。
4. 在消息菜单中收藏或选择若干条，指定另一空间，逐条预览并确认。目标中新建独立副本，源对话原样保留。后续修改各自独立。在可访问的原库中选择「核对来源版本」可比较新旧正文，只有确认后才会更新目标副本。会话 ID 便于整理和检索，在同一个库中不构成权限边界。
5. 可以置顶、重命名、归档、移入回收站、恢复、导出 JSON。归档和回收站只影响对话视图，Agent 仍能检索对应记忆。单条会话的 JSON 和剪贴板内容为明文。换机请使用侧栏「设备迁移」的加密文件。完整数据库备份和记忆清除见[本地运维工具](local-operations.md)。

### 修正、暂停与删除

在消息菜单选择「修正这条记忆」。例如将超时从 30 秒调整到 90 秒，核对原文后立即生效或指定日期。原会话保留说话者、位置与收藏，历史版本可用于再次修正。只想继续讨论时选择追加。对话里出现更正提示词时，Studio 会提示你选择操作，普通发言不自动覆盖结论。旧版修订若出现在空间动态，使用「找回错位的修订」逐项核对。来源不唯一的记录保留原状。

暂停检索后，该会话的普通记忆在后续检索中隐藏，已有规则约束继续生效。归档和回收站依然只控制列表。彻底删除前先核对数量与历史版本，再输入页面给出的完整确认短语（`DELETE` 加六位校验码）。其他空间里的独立副本、导出文件和已有备份需要单独处理。

切换项目或进入高级检查器再返回，可接着写同一会话的草稿。默认只保存在当前页面内存。可选择在当前标签页暂存 30 分钟，浏览器会以明文保留。公用设备建议维持默认设置。

### 如何选择文件

| 需求 | 选项 | 保留内容 |
| --- | --- | --- |
| 给别人看 | TXT | 明文，分享前检查敏感内容 |
| 再次导入对话 | Studio JSON | 可见消息顺序、说话者、显示时间与收藏。明文，重新导入不会继承用户指令权限 |
| 移到另一台设备 | [设备迁移](device-migration.md) | 密码保护的多库文件，包含版本、停用状态及可用的空间草稿 |

单次导入最多 50,000 条、文件最多 32 MiB。Studio JSON 每条最多 64,000 个字符。常见 JSON 数组、`messages` 对象、JSONL 中的 Codex、Claude、Pi、Gemini 可见文本消息和单条 Markdown、TXT 每条最多 16,000 个字符。结构化导入跳过不支持的角色与非文本块。来源标签只供显示。

导入前可分页选择。每批最多 250 条，请求上限 768 KiB，程序按实际字节数自动拆分。中断后，未完成对话保持暂停。重新选择原文件和相同消息即可续传。跨库复制中断后，打开相同的来源版本，勾选同样的消息并选择原目标，核对已完成进度后继续。

## 互通检查

在「记忆网络」查看计划、配置匹配与已核验三个视图。查看计划时可编辑权限，选择两位成员可对照共同空间和读写方向。在临时库运行「验证记忆互通」，再逐一检查真实客户端中的工具和权限。[验证方法、撤销与多实例配置](agent-group-management.zh-CN.md)

## 客户端接入依据

![接入目录](images/studio/studio-agents.png)

共 33 个配置选项，其中 15 个支持自动管理命名组，18 个按导出的片段手动接入，包含一项通用 MCP JSON。详见[完整配置表与历史原生测试记录](agent-compatibility-checklist.md)。

| 客户端 | 方式与路径 |
| --- | --- |
| WorkBuddy | 自动管理用户级 `~/.workbuddy/mcp.json`，普通项目安装还支持项目配置。[官方说明](https://www.codebuddy.cn/docs/workbuddy/From-Beginner-to-Expert-Guide/Function-Description/MCP-Guide) |
| Kimi Code | 自动管理 `~/.kimi/mcp.json`，解析 `KIMI_SHARE_DIR`。[数据路径](https://github.com/MoonshotAI/kimi-cli/blob/main/docs/en/configuration/data-locations.md) · [MCP](https://moonshotai.github.io/kimi-cli/en/customization/mcp.html) |
| MiniMax Code / MCode | 导出项目 `.mcp.json` 的同名 `mcpServers` 条目。该文件可能被多个工具共同读取。[项目配置](https://github.com/MiniMax-AI/minimax-code/blob/main/packages/local-runtime-v2/docs/project-mcp.md) |
| DeepSeek Harness | 每组一个稳定命名的 Cordis 文件，`--patch` 每份只引用一次。[DSH MCP 客户端](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/mcp/README.zh.md) |
| Pi | 按扩展说明安装 `pi install npm:pi-mcp-adapter`，合并到 `~/.pi/agent/mcp.json`。[适配器](https://pi.dev/packages/pi-mcp-adapter) |
| 智谱 ZCode | 合并 `~/.zcode/cli/config.json` 的 `mcp.servers`。[ZCode 配置](https://zcode.z.ai/cn/docs/mcp-services) |
| OpenClaw / OpenCode | OpenClaw 手动合并 `mcp.servers`。OpenCode V2 走单独的自动适配，V1 保留手动导出。[OpenClaw MCP](https://docs.openclaw.ai/tools/mcp) |
| Antigravity、CodeBuddy、Qoder | 分别按宿主配置合并 JSON。 [Antigravity](https://antigravity.google/docs/mcp/?tab=ide) · [CodeBuddy](https://www.codebuddy.cn/docs/cli/codebuddy-dir) · [Qoder](https://docs.qoder.com/user-guide/chat/model-context-protocol) |

## 外观与语言

Studio 按窗口宽度在多栏和逐级返回之间切换。支持浅色、深色、减少动态效果以及简体中文、英语、日语、韩语、德语、法语、西班牙语、巴西葡萄牙语。检查器的导航、图谱和来源说明会跟随 Studio 的语言与主题。部分高级工具和技术诊断保留英文。布局参考 [Apple 分栏设计指南](https://developer.apple.com/design/human-interface-guidelines/split-views)。

![深色模式](images/studio/studio-night.png)

## 追踪一条记忆

将 2.2.0 解压到新目录，首次打开 **Try Demo** 后，从侧栏进入**高级检查器**。图谱会展示“项目切换”这条决定和四条直接关联。点编号卡片或关系列表切换中心，用前进、后退按钮在看过的记忆之间切换。**返回 Studio** 回到对话。检查器只展示本次启动选中的数据库。更换 Studio 中的共享空间不会合并各库的关系。

下图使用另一份合成数据库，展示替代关系与已失效的旧版本。[完整界面和操作说明](inspector-ux-principles.md)

![高级检查器图谱](images/inspector/graph-zh.png)

[手机列表](images/studio/studio-list.png) · [手机对话](images/studio/studio-mobile.png) · [权限和回滚](agent-group-management.zh-CN.md)
