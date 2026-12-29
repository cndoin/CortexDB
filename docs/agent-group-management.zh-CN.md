# Agent 交叉记忆项目管理

> 这是开发分支的功能，尚未包含在已发布的 beta.3。已有注册、旧记忆库与发行版不自动修改。

## 快速理解

- **独立记忆（默认）**：每种 Agent 的默认 `cortexdb` 注册使用自己的库。同一类型不同账号/实例若需隔离，使用单独的显式数据库路径；不要把它当作操作系统安全沙箱。
- **项目共享组（用户主动加入）**：新增单独的命名 MCP 服务器 `cortexdb-group-<项目名>`，使用该组独立 SQLite。一个 Agent 可以同时加入多个组，并继续保留私有库。
- **交叉而不自动传递**：例如 Codex + Claude Code 加入 `modeling`，Claude Code + DeepSeek Harness 加入 `research`。Claude 可选择三个独立工具空间（自己的私库及两个共享组）；Codex 的正常 CortexDB 连接不会自动读取 research，DSH 不会自动读取 modeling。任何同时有权限访问两组的 Agent 或用户仍可能主动转述内容，不是跨信息流强制保护。
- 这不合并客户端原始聊天历史，不自动在库之间复制既有记忆、迁移或删除任何数据库。加入后可读、写、修正、删除组内记忆。已有同名组可能已有成员与数据。组名是标签而非口令。

| 记忆空间 | Codex | Claude Code | DeepSeek Harness |
|---|---:|---:|---:|
| 自己的独立库 | ✓ 独立 | ✓ 独立 | ✓ 独立 |
| modeling | ✓ | ✓ | — |
| research | — | ✓ | ✓（手动） |

## 推荐操作界面

先按 [README 的开发候选步骤](https://github.com/cndoin/CortexDB/pull/4) 构建相应源码；以下 `cortexdb` 指已安装的同一候选版，本地源码 checkout 可换成 `node dist/cli.js`。不要用已发布 beta.3 运行这些新命令。打开本机 Inspector：

```powershell
cortexdb ui --manage-agents
```

在终端看到本次会话的私有连接码（不要分享），打开「管理 → Agent 记忆互通」。默认 Inspector **不启用**本机配置管理；启用后仍须主动输入连接码。页面可以读取当前解析到的 Agent 配置摘要、创建多组草稿、明确勾选加入或退出，预览实际变更、确认后执行，再刷新状态。应用仅本机 loopback 同源、短期会话凭证授权；不上传配置内容，不修改原始私有记忆库，不替用户批准宿主工具。关闭管理进程使该会话连接码失效。预览回执仅在本次会话有效、10分钟过期、一次性消费；同一时刻只允许一次应用，失败或结果不明后先刷新真实状态。

若不想启用本机写入控制，普通 `cortexdb ui` 同样提供离线选择、配置预览命令、批量计划下载、手动导出和状态快照导入。**草稿不是实际成员状态**；浏览器不自动读取或变更 Agent 配置。之前未选择的 Agent 保持原注册。

完成保存后请完全退出并重启受影响的 Agent，旧 MCP 进程尚未重启时仍可能访问旧组。状态显示的是**本次解析的配置**，不是模型调用、进程在线状态或其他工作区/配置文件的全机扫描。

## 原生 CLI：按组加入、退出

下列示例先准备各自独立私库并预览配置（已有私库保持不变，若是旧模式的共享默认入口，应先备份并明确选择是否切换）：

```powershell
cortexdb install --target codex --isolated --dry-run
cortexdb install --target claude-code --isolated --dry-run

cortexdb memory-group join modeling --target codex --dry-run
cortexdb memory-group join modeling --target codex
cortexdb memory-group join modeling --target claude-code
cortexdb memory-group join research --target claude-code

cortexdb memory-group status --json
cortexdb ui --share-group modeling
```

命名项目组 slug 需为 1–17 个小写字母、数字或连字符；首位须为字母或数字，拒绝 Windows 保留设备名。这样生成的服务器名长度不超过 DSH 的 32 字符限制，并为宿主 MCP 工具前缀留出空间。原有单库选择 `install --share-group <name>` 保持兼容，但它**切换默认库**，不是本功能的叠加加入方式。若默认注册已经指向同一个组，加入会拒绝重复注册；先审查，再明确恢复独立默认库。

退出单个组（其他组和私库不变）：

```powershell
cortexdb memory-group leave modeling --target claude-code --dry-run
cortexdb memory-group leave modeling --target claude-code
cortexdb memory-group status
```

组完成首次正常使用并创建数据库后，可以做一次**只读 MCP 连接自检**：

```powershell
cortexdb memory-group probe modeling --target codex
```

将示例组名换成实际组名。自检仅对精确匹配的原生注册运行，发现 5 项只读工具，不调用记忆工具、不创建数据库、不发起模型请求；未知配置、先进环境、无库或者手工目标需要原生客户端核验。与真实 Agent 的工具批准、运行时登录仍是两回事。

原生写入器支持的目标应使用其主动选择的真实用户级配置；命名组不是随当前工作目录自动切换的项目隔离策略。Agent/用户必须明确选择正确的具名 MCP 工具空间。通用 `.mcp.json` 可能由多客户端读取，不能用于自动定向成员注册；需要时按宿主官方文档手工管理。未知、禁用、自定义覆盖或与当前精确生成配置不同的同名注册全部拒绝覆盖/删除，须手工审查。配置写入备份原文件并用原子方式发布；锁冲突、外部编辑、特殊文件系统不支持等失败不会伪装为成功。若需处理残留锁，先确认无其他配置写入进程再按本机诊断人工检查。

## 批量计划（本机 CLI 或界面）

界面可以生成以下格式的 JSON（手工目标只提供导出，不进入自动批次）：

```json
{
  "schema_version": 1,
  "operations": [
    {"action": "join", "group": "modeling", "target": "codex"},
    {"action": "join", "group": "modeling", "target": "claude-code"},
    {"action": "join", "group": "research", "target": "claude-code"}
  ]
}
```

```powershell
cortexdb memory-group batch --plan ./plan.json --dry-run
cortexdb memory-group batch --plan ./plan.json --confirm <刚刚返回的预览回执>
```

最多 100 项、128 KiB；拒绝重复或冲突操作。回执绑定操作、解析的配置路径、配置指纹和实际生成的启动参数/数据库。不同 HOME、配置内容或计划会使回执失效。全体操作先预检；发布每份配置都单独备份、复核。跨多个配置文件不是一个原子事务；一旦中途出现错误，停止并报告已完成项，不能盲目重复执行或覆盖用户自己的编辑。刷新状态并重新预览剩余操作。

## 手工客户端

```powershell
cortexdb memory-group export research --target deepseek-harness
cortexdb memory-group export research --target hermes
```

DSH 使用一个组一个稳定命名的 Cordis overlay 文件，原生加载时每个文件仅传一次。重新导出应替换原文件，**不能在 patch 列表重复 append 同一个 insert**。退出时停止受影响客户端，去掉该组的 overlay/注册后重启。Hermes 需在原生 config 中合并 `mcp_servers` 的命名条目；不能覆盖整个文件。Continue、OpenClaw、LangChain、Continue CLI、旧 OpenCode、Zed、Amp、LM Studio 与 VS Code editor-managed 形态同样按对应官方配置手工合并。详见 [接入核验清单](agent-compatibility-checklist.md)。

本机管理已连接时，用户也可以逐项下载手工目标的全新生成配置片段。片段包含连接所需的本机路径，但不读取原有配置，不改宿主文件。不要随意转发片段；按照宿主指南合并同名注册。手工客户端不自动探测或撤销注册；只有实际原生配置和重启后的工具验证才能说明已加载。CortexDB 的默认注册、已安装包、MCP 协议测试、原生客户端 registry 和真实登录模型会话是不同层次的证据。

## 数据安全边界

命名组启动绑定组名和固定的绝对数据库路径；拒绝异常路径、受管理数据库的软/硬链接别名与误继承 HTTP/tenancy 开关，只提供 8 个 canonical MCP 工具。Inspector 与组配置不替代宿主的权限、信任、操作系统隔离或加密设置。同一用户进程可主动访问其他文件，且历史上已阅读的共享内容无法撤回。

如需真正融合已有记忆，请先分别备份源库，选择有权共享的内容，使用 `db-export`、`db-import --dry-run` 审查后再导入明确的共享组；不是自动操作。不要直接复制运行中的 SQLite 文件。

## 实际界面演示

[查看 12 月 29 日真实安装包的交叉组和授权预览截图](experiments/readme-refresh-2026-12-29.md)：真实 API 和独立合成 CLI 注册，预览未应用。下方为较早生产构建在真实 Chromium 中渲染的**合成演示数据**。配置状态与预览内容为专门的 UI fixture，不是用户真实配置，也不代表已经在截图中写入文件。另有真实本机 API 与浏览器写入/回读验收用例，见跨平台验收记录。

![桌面：两项目及交叉成员总览](experiments/agent-groups-ui/desktop-zh.png)

[手机：交叉成员总览与筛选](experiments/agent-groups-ui/mobile-zh.png) · [本机管理：手动片段下载与预览确认](experiments/agent-groups-ui/local-preview-zh.png)
