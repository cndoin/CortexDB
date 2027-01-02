# CortexDB

[![Release](https://img.shields.io/badge/release-v2.2.0-19744c)](https://github.com/cndoin/CortexDB/releases/tag/v2.2.0)
[![CI](https://github.com/cndoin/CortexDB/actions/workflows/ci.yml/badge.svg)](https://github.com/cndoin/CortexDB/actions/workflows/ci.yml)
[![License](https://img.shields.io/badge/license-MIT-5856d6)](LICENSE)

**把不同 Agent 的对话和记忆留在自己的电脑上。** 每个 Agent 都有独立记忆库。你可以按项目决定谁能读取、谁能写入，也可以只把对话里的几句话带到另一个项目。

**[下载 Windows x64 离线版](https://github.com/cndoin/CortexDB/releases/download/v2.2.0/CortexDB-Studio-2.2.0-windows-x64.zip)** · [通用版 2.2.0](https://github.com/cndoin/CortexDB/releases/download/v2.2.0/CortexDB-Studio-2.2.0.zip) · [English](README.md) · [图文教程](docs/studio.zh-CN.md) · [换机迁移](docs/device-migration.md) · [全部附件和校验值](https://github.com/cndoin/CortexDB/releases/tag/v2.2.0)

![在记忆网络中安排多个 Agent 的项目与权限](docs/images/studio/studio-map.png)

## 第一次打开

**Windows 10/11 x64** 推荐使用[离线版](docs/windows-studio.md)。解压后直接双击 `Try Demo.cmd`。安装包内含运行环境和界面，可跳到第 2 步。升级前先备份，使用 `Check Clients.cmd` 查找仍引用旧安装的配置。

1. 使用通用包时，安装 **Node.js 22 或更高版本和 npm**。把 [Studio ZIP](https://github.com/cndoin/CortexDB/releases/download/v2.2.0/CortexDB-Studio-2.2.0.zip) 解压到可写、长期保留的目录。首次启动会安装锁定版本的依赖并在本机构建界面，缺少缓存时需要联网。
2. Windows 双击 **Try Demo.cmd** 体验示例，正式使用双击 **Open Studio.cmd**。macOS 使用同名的 **.command** 文件。Linux 或其他平台在 `runtime` 目录运行 `npm run demo` 或 `npm run studio`。
3. 保持终端开启，浏览器未打开时点击终端中的本机链接。管理其他库或修改客户端配置时，点击「连接本机」，输入这次启动的连接码。先预览再应用，完成后重启对应 Agent。按 **Ctrl+C** 停止。

示例对话位于独立目录。实际模型由各客户端运行，Studio 负责本机记忆和对话管理。Studio 可切换简体中文、英文、日语、韩语、德语、法语、西班牙语和葡萄牙语。高级检查器的导航和图谱会跟随所选语言，部分高级诊断保留英文。

## 哪些记忆互通，由你决定

| 空间 | MiniMax Code | DeepSeek Harness | Codex |
| --- | --- | --- | --- |
| 创意设计 | 读写 | 读写 | 未加入 |
| 产品研发 | 未加入 | 只读 | 读写 |

这种组合下，DeepSeek 可以查看两个项目。MiniMax 和 Codex 没有直接共享的库。若要三方共同记住一项决定，可把三者加入同一空间，也可以仅复制选中的消息。跨项目的 Agent 仍可能在回复中转述其他项目的内容，请按需设置权限。

在「记忆网络」新建空间，选择两个、三个或更多成员，分别设置权限。草稿只保存在当前浏览器。自动接入需要预览并确认，手动接入请合并对应条目。多个客户端的配置可能部分成功，遇到错误先刷新实际状态。重启后检查客户端工具列表并做一次读写验证。

切换**计划、配置匹配、已核验**，可以看清设想与本机实际配置的差异。「验证互通」会在临时库里测试读回、只读限制和跨组隔离。已匹配的本机连接还会检查工具发现。客户端重启后的实际调用需单独核对。[多实例配置与验证步骤](docs/agent-group-management.zh-CN.md)

## 找到一句话，修正它，保留来龙去脉

- 按 **Ctrl+K** 或 **⌘K** 跨已打开的库搜索正文，按作者、收藏或日期筛选。点结果回到原话。
- 在对话中选择修正或定时生效，保留版本、原作者和收藏。从检查器返回时可以接着写草稿。
- 暂停检索后，对话里的普通记忆退出后续检索。归档和回收站只整理视图。彻底删除前请核对受影响记录。
- 复制到另一个空间后，打开来源可对照变化。确认更新时只改目标副本。源库中的其他内容仍由原权限控制。

| 整理对话 | 更换电脑 |
| --- | --- |
| ![查看对话](docs/images/studio/studio-chats.png) | ![选择要迁移的记忆库](docs/images/studio/studio-transfer.png) |
| 挑选消息导入，收藏结论，置顶、归档或从回收站恢复对话。 | 导出有密码保护的 `.cortexdb` 文件，在新设备预览。已有数据的库默认跳过，也可另存到新库。 |

**升级前先备份旧库，单独保留密钥。** 升级程序、变更成员或重配客户端都会保留原来的记忆文件。跨设备迁移、加密库和大库恢复详见[换机迁移](docs/device-migration.md)。

## 高级检查器

在 Studio 侧栏打开**高级检查器**。点图上的编号卡片或右侧关系列表就能沿线追踪，上方的前进和后退按钮可以回到刚才看的记忆。图中的旧超时时间指向新版本，虚线标出失效或归档记录。

![图谱中的账单超时设置、历史版本和三条相关记忆](docs/images/inspector/graph-zh.png)

- **浏览记忆关系**可用完整 ID 定位。筛选直接关联支持类型、方向、状态和年份，覆盖未展开的页。「查看来源和有效期」可追溯原话和版本。**检索记忆**会跳到问题输入框。
- **时间线**按内容、主题或 ID 查找记忆。**提交**按说明、哈希或时间检索，回滚前可以预览影响。
- **管理**集中处理导入导出、策略、候选审批、模型、Token 统计、数据库状态和 Agent 记忆互通。

[完整图文指南](docs/inspector-ux-principles.md) · [深色图谱](docs/images/inspector/graph-dark.png) · [手机布局](docs/images/inspector/graph-mobile.png)。截图来自 2.2.0 生产构建，使用独立的合成示例。ZIP 的 Try Demo 另有一组中文对话，可直接体验图谱。

## 安装命令行

```sh
npm install -g --ignore-scripts https://github.com/cndoin/CortexDB/releases/download/v2.2.0/cndoin-cortexdb-2.2.0.tgz
cortexdb --version
cortexdb studio --manage-agents
```

只管理当前库可运行 `cortexdb studio`。已用 ZIP 启动过的用户也可以在 `runtime` 目录运行 `npm run --silent cli -- --version`。安装器使用绝对路径注册，请保留安装目录。

```sh
cortexdb install --target codex --isolated --dry-run
cortexdb install --target codex --isolated
cortexdb doctor --target codex --isolated
```

第一条预览，第二条确认安装，第三条核对路径。按需运行 `cortexdb init-rules`。`cortexdb ui --port 4000` 会打印 Studio 地址，同一端口的根路径 `/` 即为检查器。Node SDK 可在项目目录执行 `npm install --ignore-scripts https://github.com/cndoin/CortexDB/releases/download/v2.2.0/cndoin-cortexdb-2.2.0.tgz`。

| 记忆库 | 默认位置 |
| --- | --- |
| Codex 私库 | `~/.cortexdb/agents/codex/memory.db` |
| Claude Code 私库 | `~/.cortexdb/agents/claude-code/memory.db` |
| design 共享空间 | `~/.cortexdb/shared/design/memory.db` |
| 未指定目标的默认库 | `~/.cortexdb/memory.db` |

独立库按系统用户下的客户端类型划分。同一客户端的多个账号需要分别指定不同路径。`--isolated` 忽略继承的数据库路径。

## 33 个接入选项

- **自动配置共享组的 15 项**包括 WorkBuddy、Kimi Code、Codex、Claude Code、Claude Desktop、Cursor、Windsurf、Devin、Cline、Roo Code、GitHub Copilot CLI、Gemini CLI、Qwen Code、Kiro、OpenCode V2。
- **手动合并的 18 项**包括 MiniMax Code、Pi（需适配器）、智谱 ZCode、Antigravity、CodeBuddy、Qoder、通用 MCP JSON、DeepSeek Harness、Hermes、OpenClaw、LangChain、Continue IDE、Continue CLI、OpenCode V1、Zed、Amp、LM Studio 和旧版 VS Code 配置。

接入选项包含通用格式。配置写入、工具发现、实际工具调用和登录后的模型调用分别记录。[逐个客户端说明](docs/agent-compatibility-checklist.md) · [接入教程](docs/agent-quickstart.zh-CN.md) · [权限与共享](docs/agent-group-management.zh-CN.md) · [2.2.0 验收](docs/experiments/release-2.2.0.zh-CN.md)

## 接口和研究记录

- **MCP：** 8 个 canonical 工具，旧别名可兼容；组使用独立命名工具空间。
- **REST/SDK：** 共用核心处理器（健康检查+8个工具路由），`cortexdb serve --port 7399` 启动本机 REST。明确使用 `--db` 选择库；跨网络 HTTP 和租户凭证属于另一部署机制，本机共享组并不需要 HTTP。[项目隔离](docs/project-isolation.md)。
- **并发写入与恢复**　REST 和 MCP 执行写操作时最多等锁 15 秒。收到结构化 `database_busy` 表示这次写入尚未开始。连接中断时先核对结果，有请求 ID 时用**原 ID 和原内容**重放。[恢复步骤和长测方法](docs/runtime-stability-probe.md)
- **历史合成评测：** 510 条查询历史对照，Blended/Hybrid Recall@10 为 95.69%/93.14%，该测试已标注过期事实泄漏为 0%。这是过去的合成证据，适用范围见原始报告。[方法、逐查询及复跑](docs/benchmarks/retrieval-2026-12-10.md) · [完整报告](BENCHMARK_RESULTS.md)。历史英文表保留全部竞争结果与失败项。
- **实测分层：** [开发验证状态](DEVELOPMENT_STATUS.md)、[安装实测记录](docs/installed-agent-smoke.md)、[临时库修正重启演示](examples/README.md)。

## 开发与参考

```bash
npm run typecheck
npm test
npm run test:python
npm run e2e
```

[技术白皮书](WHITEPAPER.md) · [架构决策](docs/decisions/README.md) · [基准数据](BENCHMARK_RESULTS.json) · [消融结果](ABLATION_RESULTS.json) · [中文技术历史](TECHNICAL_REFERENCE.zh-CN.md) · [英文技术历史与负结果](TECHNICAL_REFERENCE.md) · [路线图](ROADMAP.md) · [变更日志](CHANGELOG.md) · [安全](SECURITY.md) · [贡献指南](CONTRIBUTING.md) · [行为准则](CODE_OF_CONDUCT.md) · [MIT 许可](LICENSE)
