# Agent 交叉记忆项目管理

[Studio 2.2.0 操作指南](studio.zh-CN.md) · [接入核验清单](agent-compatibility-checklist.md) · [设备迁移与备份](device-migration.md)

## 第一次验证互通

1. 在记忆网络中选择「新建共享空间」。试用双人组合会把 Codex 设为读写、Claude Code 设为只读。按需增减其他成员。保存后先看「计划」。
2. 连接本机，打开「配置接入」，核对实例、组名、成员和权限。确认应用后读取实际状态。只对未完成项重新预览。手动客户端需独立合并配置，注意同一项目里的其他工具可能读取同一文件。
3. 「配置匹配」只显示已匹配的自动注册。重启实际客户端。若共享库尚未创建，请先通过读写成员在该组写一条无敏感信息的测试记忆。
4. 打开「验证记忆互通」，选择 2–8 个成员。检查会在临时目录创建相互独立的 MCP 进程，每个写方写一个随机标记，每个读方按方向读回。另测只读写入被阻止和无关组隔离。原项目不会留下这些验证消息。可从已安装的 CLI 单独运行角色验证。

```sh
cortexdb memory-group verify atelier --roles read-write,read-write,read-only
```

「已核验」只显示配置匹配、角色验证通过、且在已有库中发现 5 个只读工具的本机注册。结果只在本页保留 10 分钟，切换配置或重新连接后需要再次验证。独立测试不会启动模型。手动客户端仍需在实际应用中核对服务名、写入、读回与撤销。撤销时移除对应组的注册，重启客户端，检查该组的工具已消失，同时抽查私库和其他组。已有记忆独立保留。

## 区分同一个客户端的工作与个人配置

把下列示例保存到本机 `profiles.json`，将路径换成已存在的绝对目录。选项可按需省略。Codex 和 Claude Code 分别指向 `CODEX_HOME`、`CLAUDE_CONFIG_DIR`。Gemini CLI 指向包含 `.gemini` 的主目录。文件只放路径。

```json
{
  "work": {"codex": "D:/Agents/work/codex", "claude-code": "D:/Agents/work/claude", "gemini": "D:/Agents/work/google"},
  "personal": {"codex": "D:/Agents/home/codex"}
}
```

```sh
cortexdb studio --manage-agents --profiles ./profiles.json
```

在记忆网络切换实例后再预览。网页按别名选择，配置路径由本机启动进程解析。每个别名只管理列出的客户端，最多 12 个别名。同一浏览器的角色草稿分开保存。**同名共享组仍指向同一份记忆库**。需要隔离数据时使用不同组名或显式指定不同的私库路径。

## 谁能读到哪条记忆

假设 Codex 与 Claude Code 一起做建模，Claude Code 还要与 DeepSeek Harness（DSH）一起做研究。可以创建两个共享组，并让 Claude Code 加入两组。每组独立分配权限，同一个成员在不同组可以承担不同角色。

| 记忆空间 | Codex | Claude Code | DeepSeek Harness |
|---|---:|---:|---:|
| 自己的独立库 | ✓ 独立 | ✓ 独立 | ✓ 独立 |
| modeling | 读写 | 只读 | — |
| research | — | 读写 | 只读（手动） |

如果 Codex 将一条结论写入 `modeling`，Claude Code 可以从这个组读取。DSH 只加入了 `research`，不会从该组自动读到这条结论。Claude Code 仍能主动转述已读内容。如果三方都要持续访问相同的结论，可以再建一个三人组，或把选定内容复制到三方都加入的组。

- **私库**由默认的 `cortexdb` 注册访问。新安装在没有路径覆盖时按 Agent 类型区分，默认路径为 `~/.cortexdb/agents/<目标名>/memory.db`。同一类型的多个账号需要分别指定不同的配置文件和数据库路径。
- **共享组**新增 `cortexdb-group-<组名>` 注册，使用 `~/.cortexdb/shared/<组名>/memory.db`。同名组中可能已经有成员和数据。加入前请核对组名和访问范围。
- **旧记录**仍保留在原库或原客户端。加入、退出或修改权限不会自动复制私库、合并供应商的聊天历史或删除数据库。需要换机时请先[导出所选记忆库](device-migration.md)。

## 打开 Studio 和高级权限矩阵

便携版直接打开 **Open Studio**。命令行用户运行下方命令。若使用便携版内置的 CLI，在首次启动完成后进入 `runtime` 目录，用 `npm run --silent cli --` 替换下文命令开头的 `cortexdb`。源码构建后可在项目根目录改用 `node dist/cli.js`。

```powershell
cortexdb studio --manage-agents
```

终端会显示以 `/studio#network` 结尾的本机地址。在 Studio 的「记忆网络」里新建或选择空间，添加成员并设置读写权限。保存草稿后，点击「连接本机」，输入本次连接码。核对预览并确认后，系统才会修改对应的自动注册。

要并排查看多个项目，点击 Studio 中的「高级检查器」，依次打开「管理 → Agent 记忆互通 → 共享组」。也可以在同一地址和端口打开 `/#agent-memory`。在高级检查器中输入本次连接码即可读取本机配置摘要。

![高级检查器的 Agent 记忆互通面板，右上角可切换到共享组](images/inspector/sharing-zh.png)

1. **先试用**。点击「试用双组示例」查看上表中的安排。试着把 `modeling` 的两位成员都设为只读，再恢复其中一人的写入权限。关闭示例即可清除这些试用操作，真实注册和草稿保持原样。
2. **安排成员**。回到实际草稿，按上表分别创建或打开 `modeling` 和 `research`。表格每行是一位 Agent，可并排查看最多三组。点击组名切换项目。
3. **检查交叉关系**。选中 Codex 和 Claude Code 可以看到共同的 `modeling` 组。将 Claude Code 换成 DSH 后，两者没有共同组。留意标为「手动」的成员，需要在原客户端中合并配置。
4. **核对再应用**。勾选「只看成员与变更」检查计划。草稿可撤销最近 20 次编辑。「移除草稿」只去掉计划，已有注册要选择「退出」。预览并确认后刷新本机状态，核对已保存的结果。
5. **重启和验证**。彻底退出受影响的客户端。先启动每组的一位读写成员，让它连接并创建该组数据库，再启动只读成员。打开「只读连接自检」复核自动注册。旧进程在关闭前仍可能保留原连接。

![按项目检查 Agent 访问权限的共享组矩阵](images/inspector/matrix-zh.png)

图中展示另一种组合。MiniMax Code 与 DSH 共享 `design`，DSH 与 Codex 共享 `build`。右侧列出一项本机配置和三项手工操作。此时仍是离线草稿，需逐项确认和接入。MiniMax Code、DSH 等手工目标的片段应在各自宿主中合并。

本机管理只接受回环地址的同源请求。连接码限本次本地服务使用，关停服务即失效。请勿把连接码写进聊天或工单。网页预览回执限当前会话，十分钟有效，确认时只能使用一次。界面不会代替客户端批准工具调用。

只想规划时，运行 `cortexdb studio` 或 `cortexdb ui`，从打印的 `/studio` 页面进入高级检查器。也可以在当前主机和端口直接打开 `/`。普通模式可以离线编辑草稿、生成终端命令、下载批量计划和导入状态快照。真实配置以用户确认后的写入和客户端重启结果为准。

## 变更读写权限

新成员省略 `--access` 时默认读写。已有只读成员再次执行省略权限的 `join` 会提示注册冲突，原配置保持只读。要恢复写入，需明确传入 `--access read-write`。下方示例只调整 Claude Code 对 `modeling` 的权限，保留它对 `research` 的访问。先单独运行预览，确认目标正确后再执行后两条命令。

```powershell
cortexdb memory-group join modeling --target claude-code --access read-only --dry-run
cortexdb memory-group join modeling --target claude-code --access read-only
cortexdb memory-group status --json
```

只读连接通过 MCP 限制工具调用，数据库以只读方式打开。它不会创建一个缺失的组库。同一系统账号下仍可主动打开本机文件。若组中只有只读成员且无人初始化，先安排一位读写成员。

## 在命令行加入和退出

可以用本节的命令代替网页操作。以下示例与前文的双组安排一致。只选择一种方式应用同一批变更。

### 先核对各自的私库

打开一次相应客户端，确认用户配置文件的位置。下表每条命令只预览一个目标。

| 客户端 | 配置文件 | 预览独立注册 |
| --- | --- | --- |
| Codex | `~/.codex/config.toml` 或 `$CODEX_HOME/config.toml` | `cortexdb install --target codex --isolated --dry-run` |
| Claude Code | `~/.claude.json` 或 `$CLAUDE_CONFIG_DIR/.claude.json` | `cortexdb install --target claude-code --isolated --dry-run` |
| WorkBuddy | `~/.workbuddy/mcp.json` | `cortexdb install --target workbuddy --isolated --dry-run` |
| Kimi Code | `~/.kimi/mcp.json` 或 `$KIMI_SHARE_DIR/mcp.json` | `cortexdb install --target kimi-code --isolated --dry-run` |

`--isolated` 会忽略继承的 `CORTEXDB_PATH` 和 `CORTEXDB_NAMESPACE`。如果已配置旧版共享默认库，请先备份并决定是否需要切换。只有打算写入私库注册时才去掉 `--dry-run`。缺少配置文件时，可先加 `--create` 预览。若 `KIMI_SHARE_DIR` 指向 `~/.workbuddy`，两种客户端会解析到同一个文件。请先分开配置路径，再重新预览。

### 预览所需成员

```powershell
cortexdb memory-group join modeling --target codex --access read-write --dry-run
cortexdb memory-group join modeling --target claude-code --access read-only --dry-run
cortexdb memory-group join research --target claude-code --access read-write --dry-run
```

核对无误后，逐条移除 `--dry-run` 执行。DSH 的配置按下文「手工客户端」处理。用 `cortexdb memory-group status --json` 查看当前用户配置中的自动注册，再重启对应客户端。该命令反映配置文件状态，正在运行的客户端可能尚未重载。要直接查看建模组库，可运行 `cortexdb ui --share-group modeling`，再从 Studio 进入高级检查器。

组名长度为 1–17 个字符，可用小写英文字母、数字和连字符，首位须为字母或数字。请避开 Windows 保留设备名。生成的服务器名最长 32 个字符。旧命令 `install --share-group <name>` 仍会切换默认库。若默认注册已指向相同组，系统会阻止重复注册。请先核对旧库，确定需要切换后再显式恢复独立默认注册。

### 退出单个组

先看预览，确认后执行退出，再检查状态。其他组和私库保留原样。

```powershell
cortexdb memory-group leave modeling --target claude-code --dry-run
cortexdb memory-group leave modeling --target claude-code
cortexdb memory-group status
```

### 验证仍保留的连接

组库创建成功后，可以对仍是成员的 Codex 做一次只读 MCP 工具发现。

```powershell
cortexdb memory-group probe modeling --target codex
```

将示例组名换成实际组名。自检仅对精确匹配的原生注册运行，发现 5 项只读工具，不调用记忆工具、不创建数据库、不发起模型请求；未知配置、自定义环境、缺失数据库或手工目标需要原生客户端核验。与真实 Agent 的工具批准、运行时登录仍是两回事。

原生写入器支持的目标应使用其主动选择的真实用户级配置；命名组不是随当前工作目录自动切换的项目隔离策略。Agent/用户必须明确选择正确的具名 MCP 工具空间。通用 `.mcp.json` 可能由多客户端读取，不能用于自动定向成员注册；需要时按宿主官方文档手工管理。未知、禁用、自定义覆盖或与当前精确生成配置不同的同名注册全部拒绝覆盖/删除，须手工审查。配置写入备份原文件并用原子方式发布；锁冲突、外部编辑、特殊文件系统不支持等失败不会伪装为成功。若需处理残留锁，先确认无其他配置写入进程再按本机诊断人工检查。

## 批量计划（本机 CLI 或界面）

高级检查器可下载批量计划。也可以把下面的内容保存为 UTF-8 文件 `plan.json`。计划只列出自动配置的目标，手工目标需在客户端中单独处理。

```json
{
  "schema_version": 1,
  "operations": [
    {"action": "join", "group": "modeling", "target": "codex", "access": "read-write"},
    {"action": "join", "group": "modeling", "target": "claude-code", "access": "read-only"},
    {"action": "join", "group": "research", "target": "claude-code", "access": "read-write"}
  ]
}
```

在包含计划文件的目录执行预览。PowerShell 会等你输入回执。确认计划后，仅粘贴 `Preview receipt` 行中的摘要值。若需修改计划，按 Ctrl+C 取消并重新预览。

```powershell
cortexdb memory-group batch --plan ./plan.json --dry-run
if ($LASTEXITCODE -eq 0) {
    $receipt = Read-Host "核对计划后输入预览回执"
    cortexdb memory-group batch --plan ./plan.json --confirm $receipt
}
```

单个计划最多 100 项、128 KiB。同一组与目标最多出现一次。回执绑定操作、解析的配置路径、配置指纹和实际生成的启动参数/数据库。不同 HOME、配置内容或计划会使回执失效。同一文件的多项变更先在内存合并。按固定顺序获取所有变更文件的锁并核对指纹，再逐文件备份和原子替换，每份文件最多改写一次。跨多个配置文件不是一个原子事务；一旦中途出现错误，停止并报告已完成项，不能盲目重复执行或覆盖用户自己的编辑。刷新状态并重新预览剩余操作。

## 手工客户端

以下命令输出新的配置片段，按实际客户端选用。第一条用于上文示例中的 DSH 只读成员。第二条演示向 Hermes 导出另一份读写成员配置。

```powershell
cortexdb memory-group export research --target deepseek-harness --access read-only
cortexdb memory-group export research --target hermes
```

若按图中的 `design` 和 `build` 草稿接入，预览 Codex 后再决定是否应用。其余三条命令仅打印手动合并所需的配置。

```powershell
cortexdb memory-group join build --target codex --access read-write --dry-run
cortexdb memory-group export design --target minimax-code --access read-write
cortexdb memory-group export design --target deepseek-harness --access read-write
cortexdb memory-group export build --target deepseek-harness --access read-write
```

DSH 使用一个组一个稳定命名的 Cordis overlay 文件，原生加载时每个文件仅传一次。重新导出应替换原文件，**不能在 patch 列表重复 append 同一个 insert**。退出时停止受影响客户端，去掉该组的 overlay/注册后重启。Hermes 需在原生 config 中合并 `mcp_servers` 的命名条目；不能覆盖整个文件。Continue、OpenClaw、LangChain、Continue CLI、旧 OpenCode、Zed、Amp、LM Studio 与 VS Code editor-managed 形态同样按对应官方配置手工合并。详见 [接入核验清单](agent-compatibility-checklist.md)。

本机管理已连接时，用户也可以逐项下载手工目标的全新生成配置片段。片段包含连接所需的本机路径，但不读取原有配置，不改宿主文件。不要随意转发片段；按照宿主指南合并同名注册。手工客户端不自动探测或撤销注册；只有实际原生配置和重启后的工具验证才能说明已加载。CortexDB 的默认注册、已安装包、MCP 协议测试、原生客户端 registry 和真实登录模型会话是不同层次的证据。

## 数据安全边界

命名组启动绑定组名和固定的绝对数据库路径；拒绝异常路径、受管理数据库的软/硬链接别名与误继承 HTTP/tenancy 开关，读写连接提供 8 个标准 MCP 工具，只读连接提供 5 个且限制管理操作。Inspector 与组配置不替代宿主的权限、信任、操作系统隔离或加密设置。同一用户进程可主动访问其他文件，且历史上已阅读的共享内容无法撤回。

需要共享已有内容时，先分别备份源库与目标库，只选择可以共享的记录。如果使用 `cortexdb db-export` 导出整个库，请保护好产生的明文文件。例如，用 `cortexdb db-import ./memory.jsonl --db ./target.db --dry-run` 预览导入结果，确认目标路径与数据范围后再决定是否导入。避免直接复制运行中的 SQLite 文件。跨设备迁移可使用 [Studio 加密归档](device-migration.md)。

## 核对接入结果

| 想确认的内容 | 核验方法 |
| --- | --- |
| 真正写入了哪些配置 | 比较备份与当前注册，运行 `cortexdb memory-group status --json` |
| 本机能否启动连接 | 由读写成员初始化库后，用 `cortexdb memory-group probe modeling --target codex` 核验已匹配的自动注册 |
| 宿主是否已加载 | 在原客户端确认具名 MCP 服务器和对应工具列表，手工目标尤其需要这一步 |
| 某条记忆是否可见 | 在独立测试组写入一条无敏感内容、带唯一标记的测试记忆，再从相应成员的组工具读取，分别检查未加入的组和私库 |

[客户端适配范围](agent-compatibility-checklist.md) · [历史权限与并发测试](experiments/agent-access-validation.zh-CN.md) · [历史安装包实测](experiments/readme-refresh-2026-12-29.md)
