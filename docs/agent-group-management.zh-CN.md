# Agent 交叉记忆项目管理

> [Studio 2.0.0](studio.zh-CN.md) 支持同时加入多个共享组。升级后保留旧库和旧注册。跨设备时请先[备份和迁移记忆](device-migration.md)。

## 快速理解

- **独立记忆（默认）**：每种 Agent 的默认 `cortexdb` 注册使用自己的库。同一类型不同账号/实例若需隔离，使用单独的显式数据库路径；不要把它当作操作系统安全沙箱。
- **项目共享组（用户主动加入）**：新增单独的命名 MCP 服务器 `cortexdb-group-<项目名>`，使用该组独立 SQLite。一个 Agent 可以同时加入多个组，并继续保留私有库。
- **交叉而不自动传递**：例如 Codex + Claude Code 加入 `modeling`，Claude Code + DeepSeek Harness 加入 `research`。Claude 可选择三个独立工具空间（自己的私库及两个共享组）；Codex 的正常 CortexDB 连接不会自动读取 research，DSH 不会自动读取 modeling。任何同时有权限访问两组的 Agent 或用户仍可能主动转述内容，不是跨信息流强制保护。
- 这不合并客户端原始聊天历史，不自动在库之间复制既有记忆、迁移或删除任何数据库。读写成员可新增、修正和删除组内记忆，只读成员可查询已存在的组库。已有同名组可能已有成员与数据。组名是标签而非口令。

| 记忆空间 | Codex | Claude Code | DeepSeek Harness |
|---|---:|---:|---:|
| 自己的独立库 | ✓ 独立 | ✓ 独立 | ✓ 独立 |
| modeling | 读写 | 只读 | — |
| research | — | 读写 | 只读（手动） |

## 日常入口与高级权限矩阵

新版默认进入[Studio 对话与记忆网络](studio.zh-CN.md)。按项目选成员、看交叉关系和管理对话可直接在 Studio 操作。下文是同一服务保留的中英文高级权限矩阵。

已安装命令行的用户运行以下命令。便携版可直接打开 Open Studio。下文的 `cortexdb` 在源码构建后可替换为 `node dist/cli.js`。

```powershell
cortexdb studio --manage-agents
```

想先看效果，可在普通 Inspector 的「管理 → Agent 记忆互通 → 共享组」点击**试用双组示例**。角色变化会更新下方的写入方向。试着把 modeling 中两人都设为只读，再把其中一人设为读写。示例在关闭时清空，完全独立于配置草稿和真实注册。[查看示例截图](images/agent-access/groups-example.png)

1. 终端地址以 `/studio#network` 结尾，在同一主机和端口打开 `/#agent-memory` 进入矩阵。在页面输入本次连接码，读取已配置的成员。连接码仅用于当前本机会话，勿复制到聊天记录。
2. 选择共享组，新建或打开 `modeling` 和 `research`。表格每行是一位 Agent，桌面可并排看三组，手机切换组名即可。按上表选择访问方式。**移除草稿**只撤销计划，退出已加入的组需选“退出”。
3. 选中 Codex 和 Claude Code 查看直接共同组，再把 Claude Code 换成 DeepSeek Harness。按上表示例，前一对共享 modeling，后一对没有共同组。界面标明实际状态、计划变更和待手工导入的配置。
4. 用“只看成员与变更”逐项检查。预览前可撤销最近 20 步。预览后确认执行，页面重新读取配置并清除已核实的变更。结果不明时先刷新。手动项目单独下载并在宿主导入。
5. 彻底退出并重启涉及的 Agent。先让读写成员正常打开对应组，创建该组的数据库。再启动只读成员，并在本机管理区自检。切换角色、退出分组后，旧进程仍可能持有原连接。

本机管理只接受回环地址的同源请求，关闭管理进程会使会话失效。预览回执限当前会话、十分钟有效、使用一次即失效。页面不会代替宿主批准工具调用。

若不想启用本机写入控制，普通 `cortexdb ui` 同样提供离线选择、配置预览命令、批量计划下载、手动导出和状态快照导入。**草稿不是实际成员状态**；浏览器不自动读取或变更 Agent 配置。之前未选择的 Agent 保持原注册。

## 变更读写权限

新成员省略 `--access` 时默认读写。已有只读注册再次运行普通 `join` 会保留只读。下面示例把 Claude Code 在 modeling 中的身份设为只读，保留它对 research 的读写权限。恢复写入需明确传入 `--access read-write`，也应先预览。

```powershell
cortexdb memory-group join modeling --target claude-code --access read-only --dry-run
cortexdb memory-group join modeling --target claude-code --access read-only
cortexdb memory-group status --json
```

只读连接通过 MCP 限制工具调用，数据库以只读方式打开。它不会创建一个缺失的组库。同一系统账号下仍可主动打开本机文件。若组中只有只读成员且无人初始化，先安排一位读写成员。

## 原生 CLI：按组加入、退出

下列示例先准备各自独立私库并预览配置（已有私库保持不变，若是旧模式的共享默认入口，应先备份并明确选择是否切换）：

```powershell
cortexdb install --target codex --isolated --dry-run
cortexdb install --target claude-code --isolated --dry-run

cortexdb memory-group join modeling --target codex --dry-run
cortexdb memory-group join modeling --target codex
cortexdb memory-group join modeling --target claude-code --access read-only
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

将示例组名换成实际组名。自检仅对精确匹配的原生注册运行，发现 5 项只读工具，不调用记忆工具、不创建数据库、不发起模型请求；未知配置、自定义环境、缺失数据库或手工目标需要原生客户端核验。与真实 Agent 的工具批准、运行时登录仍是两回事。

原生写入器支持的目标应使用其主动选择的真实用户级配置；命名组不是随当前工作目录自动切换的项目隔离策略。Agent/用户必须明确选择正确的具名 MCP 工具空间。通用 `.mcp.json` 可能由多客户端读取，不能用于自动定向成员注册；需要时按宿主官方文档手工管理。未知、禁用、自定义覆盖或与当前精确生成配置不同的同名注册全部拒绝覆盖/删除，须手工审查。配置写入备份原文件并用原子方式发布；锁冲突、外部编辑、特殊文件系统不支持等失败不会伪装为成功。若需处理残留锁，先确认无其他配置写入进程再按本机诊断人工检查。

## 批量计划（本机 CLI 或界面）

界面可以生成以下格式的 JSON（手工目标只提供导出，不进入自动批次）：

```json
{
  "schema_version": 1,
  "operations": [
    {"action": "join", "group": "modeling", "target": "codex"},
    {"action": "join", "group": "modeling", "target": "claude-code", "access": "read-only"},
    {"action": "join", "group": "research", "target": "claude-code"}
  ]
}
```

```powershell
cortexdb memory-group batch --plan ./plan.json --dry-run
cortexdb memory-group batch --plan ./plan.json --confirm <刚刚返回的预览回执>
```

最多 100 项、128 KiB；拒绝重复或冲突操作。回执绑定操作、解析的配置路径、配置指纹和实际生成的启动参数/数据库。不同 HOME、配置内容或计划会使回执失效。同一文件的多项变更先在内存合并。按固定顺序获取所有变更文件的锁并核对指纹，再逐文件备份和原子替换，每份文件最多改写一次。跨多个配置文件不是一个原子事务；一旦中途出现错误，停止并报告已完成项，不能盲目重复执行或覆盖用户自己的编辑。刷新状态并重新预览剩余操作。

## 手工客户端

```powershell
cortexdb memory-group export research --target deepseek-harness --access read-only
cortexdb memory-group export research --target hermes
```

DSH 使用一个组一个稳定命名的 Cordis overlay 文件，原生加载时每个文件仅传一次。重新导出应替换原文件，**不能在 patch 列表重复 append 同一个 insert**。退出时停止受影响客户端，去掉该组的 overlay/注册后重启。Hermes 需在原生 config 中合并 `mcp_servers` 的命名条目；不能覆盖整个文件。Continue、OpenClaw、LangChain、Continue CLI、旧 OpenCode、Zed、Amp、LM Studio 与 VS Code editor-managed 形态同样按对应官方配置手工合并。详见 [接入核验清单](agent-compatibility-checklist.md)。

本机管理已连接时，用户也可以逐项下载手工目标的全新生成配置片段。片段包含连接所需的本机路径，但不读取原有配置，不改宿主文件。不要随意转发片段；按照宿主指南合并同名注册。手工客户端不自动探测或撤销注册；只有实际原生配置和重启后的工具验证才能说明已加载。CortexDB 的默认注册、已安装包、MCP 协议测试、原生客户端 registry 和真实登录模型会话是不同层次的证据。

## 数据安全边界

命名组启动绑定组名和固定的绝对数据库路径；拒绝异常路径、受管理数据库的软/硬链接别名与误继承 HTTP/tenancy 开关，读写连接提供 8 个标准 MCP 工具，只读连接提供 5 个且限制管理操作。Inspector 与组配置不替代宿主的权限、信任、操作系统隔离或加密设置。同一用户进程可主动访问其他文件，且历史上已阅读的共享内容无法撤回。

如需真正融合已有记忆，请先分别备份源库，选择有权共享的内容，使用 `db-export`、`db-import --dry-run` 审查后再导入明确的共享组；不是自动操作。不要直接复制运行中的 SQLite 文件。

## 实际界面演示

生产构建连接独立合成配置。图中包括待应用计划，不代表手动客户端已经导入。可在[本轮实测记录](experiments/agent-access-validation.zh-CN.md)查看真实写入、回读、重启和并发测试的执行范围。

![桌面权限矩阵与共同项目](images/agent-access/groups-light.png)

[深色模式](images/agent-access/groups-dark.png) · [手机版](images/agent-access/groups-mobile.png) · [12 月 29 日历史安装包](experiments/readme-refresh-2026-12-29.md)
