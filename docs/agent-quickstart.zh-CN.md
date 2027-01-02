# Agent 接入：从第一次安装到可核验的共享记忆

[Studio 2.2.0 安装与导入](studio.zh-CN.md) · [设备迁移](device-migration.md) · [交叉记忆管理](agent-group-management.zh-CN.md)

配置保存、MCP 握手、Agent 实际调用是三个独立检查点。先用独立测试库走通流程，再连接真实项目。

Windows x64 可直接使用[离线版](windows-studio.md)。要在同一个客户端切换个人和工作配置，参见[多实例和验证步骤](agent-group-management.zh-CN.md)。先用 `cortexdb memory-group verify atelier --roles read-write,read-only` 检查临时角色，再在重启后的实际客户端读回测试消息。

## 一、准备工作

- Windows、macOS 或 Linux 上安装 Node.js 22 及以上。
- 安装固定 GitHub 发行包：`npm install -g --ignore-scripts https://github.com/cndoin/CortexDB/releases/download/v2.2.0/cndoin-cortexdb-2.2.0.tgz`。从源码开始则见 [Quick start](quick-start.md)。不依赖 npm 上的无作用域同名包。
- 下面的命令在 PowerShell 和常用 POSIX shell 中都可以执行。路径包含空格时使用引号。
- 完整安装包含 Inspector 界面、神经模型等依赖，独立 Linux 缓存安装实测依赖占用约 1.05 GiB，不代表所有平台或版本的安装大小。[实测记录](installed-agent-smoke.md)

## 二、先连接一个 Agent（以 Codex 为例）

在已经安装 CortexDB 的终端运行：

```powershell
node --version
cortexdb --version
cortexdb install --target codex --db "./memory.db" --dry-run
cortexdb install --target codex --db "./memory.db"
cortexdb doctor --target codex --db "./memory.db" --json
```

第一条安装命令只预览，不写配置；确认输出的路径与选择的数据库都正确后，再执行真实注册。工具会合并已有配置，备份修改文件；不认识的配置结构拒绝覆盖。重复安装一致配置不会重写。

如果配置不存在，先打开目标 Agent 完成它自己的初始化，再重新预览。在 Agent 的配置目录已存在并确认需要创建文件时才使用 `--create --dry-run`，审核后去掉 `--dry-run`。

完成安装后，重启目标 Agent。通过其原生 MCP 工具列表确认 CortexDB 出现，然后用无敏感信息的测试事实做一次写入和检索。

## 三、选择正确的接入方式

| 类别 | target | 接入方式 |
|---|---|---|
| CLI / 编辑器 | `claude-code`, `codex`, `cursor`, `gemini`, `qwen-code`, `kiro` | 自动注册；支持仅当前项目配置 |
| 编辑器 / 工作流 | `copilot`, `continue`, `opencode` | 自动注册；支持仅当前项目的对应原生格式 |
| 其他原生配置 | `windsurf`, `devin`, `cline`, `roo-code`, `claude-desktop` | 自动注册已存在/确认创建的配置路径，先预览 |
| 仅导出 | `opencode-v1`, `openclaw`, `hermes`, `continue-cli`, `langchain`, `deepseek-harness`（别名 `dsh`） | 生成配置片段，按各客户端文档手工合并；不自动覆盖 |

Claude Code 默认读取 `~/.claude.json`，非空 `CLAUDE_CONFIG_DIR` 则使用其指定目录的 `.claude.json`（相对路径以当前工作目录解析）；非法路径拒绝回退，用户原有配置保持不变。Codex 尊重 `CODEX_HOME`，支持常见多行数组、引号包裹的项目路径；复杂或无法无歧义处理的 TOML 仍拒绝写入。两者均保持应用自身信任及工具授权。

Qwen Code 读取 `~/.qwen/settings.json` 或 `QWEN_HOME` 指定的目录；项目配置位于 `.qwen/settings.json`。
Kiro 读取 `~/.kiro/settings/mcp.json` 或项目 `.kiro/settings/mcp.json`；CLI V3 可使用合法的绝对 `KIRO_HOME` 路径。安装器对不合法的显式 Kiro 路径拒绝写入，不自动退回默认配置。两者均不会设置工具自动批准；客户端自己的信任、审批和禁用状态仍然有效。下一次启动后在客户端检查 MCP 列表。[Qwen 官方 MCP 文档](https://qwenlm.github.io/qwen-code-docs/en/users/features/mcp/) · [Kiro 官方 MCP 文档](https://kiro.dev/docs/mcp/configuration/)。

仅当前工作区注册，避免修改其他项目的用户级配置：

```powershell
cortexdb install --target codex --project-only --db "./memory.db" --dry-run
cortexdb install --target codex --project-only --db "./memory.db"
cortexdb doctor --target codex --project-only --db "./memory.db" --json
```

自定义配置文件使用单一目标 `--config "绝对路径"`，不能同时使用 `--project-only`。如果客户端只支持手动配置：

```powershell
cortexdb mcp-config --target hermes --db "./memory.db"
```

将输出合并到客户端原生配置中的正确位置，不替换整个文件。参阅 [各客户端原生路径和格式](local-operations.md#install-in-a-single-project-or-print-a-configuration)。

### DeepSeek Harness（DSH）

CortexDB 为 DSH 提供独立 Cordis overlay，使用 DSH 原生 MCP 客户端。**不会自动改写 DSH 的用户或 profile patch，更不会改变信任/批准策略。** 建议先使用临时数据库、紧凑核心工具：

```powershell
# PowerShell 5/7：显式使用 UTF-8 文本写入
cortexdb mcp-config --target deepseek-harness --db "./dsh-test.db" --core-tools |
  Set-Content -Encoding utf8 ./cortexdb.cordis.yml
dsh web --patch "$PWD/cortexdb.cordis.yml" --dump-config
dsh web --patch "$PWD/cortexdb.cordis.yml"
```

Linux/macOS 上可用普通重定向：`cortexdb mcp-config --target dsh --db ./dsh-test.db --core-tools > cortexdb.cordis.yml`。输出是可被 DSH YAML 加载器读取的普通 JSON 数据，不需要执行 YAML 表达式。若 Windows PowerShell 5，不要使用其默认 UTF-16 重定向；使用 `Set-Content -Encoding utf8`。

在启动的 DSH 里等待出现 `mcp__cortexdb__memory_write` / `mcp__cortexdb__memory_search`，写入虚构测试事实，修正后重启并检查当前与历史值。长期启用时按 [DSH 官方记忆 MCP 指南](https://deepseek-harness.github.io/deepseek-harness/guide/mcp-memory) 合并唯一 `insert` patch，或在支持 MCP 设置的 Web/Desktop 版本中按导出的 `command`、`args`、`env`、`cwd` 注册。不应覆盖已有 patch 或同时重复挂载同名服务器。已用官方 DSH CLI 及原生 MCP 客户端 0.3.0-rc.5 和 0.4.0-rc.1（后者要求 Node ^24.22.3 或 >=26.13.1）分别验证配置组成、发现八个工具、写入修正、重启检索与历史保留（无模型调用）；并非 Desktop 界面、真实账户或模型行为验证。

## 四、诊断与实际连接是两回事

| `doctor --json` 状态 | 含义 | 下一步 |
|---|---|---|
| `first_use` | 配置匹配，但数据库/父目录尚未创建 | 通过目标 Agent 完成一次正常使用 |
| `ready` | 静态注册、运行时和普通数据库路径检查符合预期 | 重启 Agent，核对它的工具列表 |
| `not_ready` | 一个或多个必要检查不匹配 | 看 `checks[].reason`，改正确路径/权限后重试 |

已有数据库时，使用相同的安装参数追加只读本地探测：

```powershell
cortexdb doctor --target codex --db "./memory.db" --json --probe
```

探测在匹配普通注册且数据库存在时限时启动正确的本地 MCP 命令，读取工具列表，不调用模型、不写记忆或创建文件。普通 SQLite 查询仍可能涉及 journal/shared-memory sidecar。自定义加密、tenant/project 或高级环境设置须由原生客户端验收；本地探测不代替它的信任对话和权限审批。批量自动化脚本必须读取 JSON 中的 `status`，不要仅依赖退出码；全局无指定目标的诊断可以在没有 Agent 注册时仍退出 0。

## 五、如何让多个 Agent 共用一份记忆

运行 `cortexdb studio --manage-agents` 并连接本机，选择共享组，逐个选择 Agent 的读写权限。可用 `cortexdb memory-group join studio --target claude-code --access read-only --dry-run` 预览只读加入。新组先由读写成员初始化。应用后彻底重启客户端。详见[交叉记忆项目管理](agent-group-management.zh-CN.md)。

### 兼容模式 · 切换单个默认库

**2.2.0 的默认路径**随 Agent 类型区分。没有指定数据库时，每种 Agent 使用 `~/.cortexdb/agents/<agent>/memory.db`，默认互不读取。对于已安装的 beta.3，更新程序本身不会覆盖注册或迁移 `~/.cortexdb/memory.db`，旧库仍保留。先备份，停止有关 Agent，检查每份配置，然后选择下列方案。

| 选择 | 操作 |
|---|---|
| 保持隔离 | `cortexdb install --target codex --isolated --dry-run`，检查后去掉 `--dry-run` |
| 两个 Agent 互通 | 分别对 Codex 和 Claude Code 使用 `--share-group studio`，先预览、再应用 |
| DSH / Hermes 加入 | `cortexdb mcp-config --target deepseek-harness --share-group studio --core-tools`（Hermes 换成 `hermes`），主动合并对应原生配置 |
| 退出共享组 | 结束进程，重新用 `--isolated` 配置并重启；原独立库和共享库都保留 |
| 查看具体库 | `cortexdb ui --target codex --isolated` 或 `cortexdb ui --share-group studio` |

上表中的 `install --share-group` 会切换当前库，不是同时读取独立和共享库，也不是融合客户端的原始完整聊天记录。每个组内是同一个本机 SQLite 文件，成员都可读、写、修正或删除组内记忆；不同组、未加入的 Agent 不会通过其正常 CortexDB 连接读取该组。组名只允许小写字母、数字、下划线和连字符，不能使用 Windows 设备保留名。组名是标签，不是口令或身份认证。同一 OS 用户下的进程仍可能直接访问其他文件，不能称为恶意 Agent 安全沙箱。

普通 Inspector 可以编辑离线草稿。已显式启用并连接的本机管理会话还支持读取配置、预览、确认和应用后核对。DSH 和 Hermes 需手动导入。旧进程可能沿用旧配置，重启后再做连接自检。

只分享部分对话时，在 Studio 中选择消息并转发到目标空间。迁移整库前先备份。命令 `cortexdb db-export export.json --db ./source.db` 会把该库的可导出记录写入明文 JSON 文件，使用 `.jsonl` 后缀可导出 JSONL。请在私有目录中使用新的文件名，核对所有记录是否适合共享。先运行 `cortexdb db-import export.json --db ./destination.db --dry-run`，检查目标路径、数量和冲突，确认后再去掉 `--dry-run`。共享组开关本身不会执行导入。设备迁移请优先使用 [Studio 的加密迁移包](device-migration.md)。

不同账号或不同工作区使用显式独立 `--db` 路径，默认隔离是按 Agent 类型，不按账号或实例。已有 `CORTEXDB_PATH` / `CORTEXDB_NAMESPACE` 环境变量继续作为显式兼容覆盖，`--isolated` 忽略它们；`--db` 与 `--share-group` 不能同时使用。通用 `.mcp.json` 可被多个客户端读取，必须选择显式路径或共享组，不能自动暴露某个 Agent 的私有库。

启动前对每个目标分别预览和验证。多个进程共用本地 SQLite 不等于分布式数据库；跨项目、租户、角色或网络访问请使用 [project isolation](project-isolation.md)，不要公开暴露本地 Inspector 或绕过 Agent 的授权机制。

## 六、打开 Inspector 界面

运行 `cortexdb ui --db "./memory.db"`，打开终端显示的 Studio 地址。选择侧栏的**高级检查器**，或在同一端口打开根路径 `/`。[图谱、检索和管理页操作说明](inspector-ux-principles.md)

首次安装后的实际启动会在本机编译界面，应预留一两分钟以上并看终端进度；后续使用同一构建时无需再次编译，启动更快。实际耗时因硬件、依赖和安装缓存而变。独立 Linux 缓存安装后的已装包测试：首次到 HTTP 就绪约 99.6 秒；复用同一构建后两次分别 1.67 秒和 1.24 秒；完整浏览器验收见 [安装版界面实测](experiments/installed-inspector-browser-2026-12-27.md)。含时区辅助显示的另一全新包，在并行测试负载下冷启动 136.3 秒、复用构建后 1.77 秒，精确跨日验收见 [最终时区安装版实测](experiments/installed-inspector-shanghai-2026-12-27.md)。

## 七、现在实际验证到哪里

- beta.2 实际全局安装的 19 种配置导出形态都通过了真实 stdio 连接测试及数据库选择；这不是 19 个原生 AI 客户端实际会话。Codex、Claude Code、Hermes 原生工具调用及 Gemini/Qwen 原生 discovery 的精确版本和测试边界见 [beta.2 发行验收](release-beta2-acceptance.zh-CN.md)。
- 此前独立 Linux 验收的真实 Codex CLI 原生 App Server，协议握手后发现 8 个核心工具并完成 9 次真实工具调用，未调用外部模型。
- 三种生成配置对应的真实 MCP stdio 服务共用同一个合成 SQLite 数据库，完成了独立 12 分钟读写、严格修正、重启及日志对账。[共享记忆实测](experiments/shared-memory-soak-eb8fe8e/README.md)。另有 79 组三服务同前驱并发竞争测试，每组只有一个成功，158 个失败请求没有留下回执。[并发修正实测](experiments/strict-correction-race-eb8fe8e/README.md)；这仍不是三个登录 AI 会话。
- 此前完整包测试验证了本地只读诊断、重复注册、配置文件安全、有效权限及机器可读状态；其他客户端的新原生版本、真实 Windows 桌面交互、权限弹窗与云端模型行为仍需各自验收。
- 如需逐条追溯版本和命令，请查阅 [安装包实测](installed-agent-smoke.md) 和 [MCP compatibility](mcp-compatibility.md)。

遇到问题先使用预览、诊断和本地测试库；不要为了“连接成功”删除其他 Agent 的原有配置或跳过授权。

- TOML 安装采用保守的有限语法校验和文本修改；某些合法但无法安全识别的高级布局（例如复杂转义表名）会被拒绝，原文件不变。不要为了强制安装而删掉已有配置；先查看 dry-run 提示，必要时按配置导出结果手动调整。
- Git 直装与锁定 tarball consumer 的验证不同，Git 指定提交也不自动冻结全部外部依赖。开发预览分支与未合并的草稿 PR 是不同代码；实际候选的验证和边界可参见[六线终审](final-audit-2026-12-28.zh-CN.md)。
