# CortexDB

**[English](README.md) · [文档](docs/index.md) · [发行版](https://github.com/cndoin/CortexDB/releases) · [MIT 许可](LICENSE)**

**面向 AI Agent 的本地优先、版本可追溯记忆引擎。** CortexDB 使用 SQLite、MCP 和时间因果检索，让记忆修正保留历史与证据，而不是覆盖旧事实。

> **版本边界：** 已公开发布的是 **v2.0.0-beta.3**。下方独立默认库、多组交叉和本机管理界面属于[开发候选 `acabc72`](https://github.com/cndoin/CortexDB/commit/acabc72d3e6b0f0a06d07f711d944cd8bcdcd6e1)，尚未包含在 beta.3 安装包。请不要把候选参数与 beta.3 混用。两者均为测试阶段，实际跨平台状态以 [CI 运行与平台记录](https://github.com/cndoin/CortexDB/actions) 为准。

![当前已安装版 Inspector 深色总览：记忆活动热力图、趋势、提交规模](docs/images/inspector-2026-12-29/overview-dark.png)

*`acabc72` 精确安装包的真实生产界面，独立合成库 475 条记录、359 个持久提交。热力图展示提交、记录操作及活跃小时，并非模型调用量。[浅色总览](docs/images/inspector-2026-12-29/overview-light.png) · [截图来源与复现边界](docs/experiments/readme-refresh-2026-12-29.md)。*

<details><summary>浅色模式：同一合成记忆库</summary>

![Light Inspector](docs/images/inspector-2026-12-29/overview-light.png)

</details>

## 能做什么

- **修正而不覆盖：** 保留有效期、旧版本、替换关系，支持历史与当前检索。
- **检索和上下文：** 词法、关系图、替换链；受支持运行时可选本地神经嵌入。Token 预算不足、证据不足或规则不可判定时明确报告。
- **本地数据操作：** SQLite、可追溯提交、备份恢复、预览导入导出、MCP、REST 及 TypeScript/Python SDK。
- **开发候选：** Agent 类型默认独立，主动选择加入多个命名项目，可交叉组合、保留原有独立库。

CortexDB 保存 Agent 通过工具提交的事实和关系，不自动读取或融合 Claude、Codex、DSH 原始聊天记录，也不等同模型训练或操作系统安全沙箱。

## 一、安装已发布的 beta.3

Node.js **22+**；依赖安装需要 registry 或已有缓存，CortexDB 本身无需付费模型 API。使用固定 GitHub 发行包：

```bash
npm install -g --ignore-scripts https://github.com/cndoin/CortexDB/releases/download/v2.0.0-beta.3/cndoin-cortexdb-2.0.0-beta.3.tgz
cortexdb --version
cortexdb install --target codex --db ./codex-memory.db --dry-run
# 审查实际配置与数据库路径后再执行：
cortexdb install --target codex --db ./codex-memory.db
cortexdb doctor --target codex --db ./codex-memory.db
cortexdb ui --db ./codex-memory.db
```

保存配置后完全退出并重启对应 Agent。beta.3 默认仍是 `~/.cortexdb/memory.db`，示例特意指定 `codex-memory.db`；不同 Agent 请使用不同的长期保存绝对路径，若使用相对路径需从同一目录执行。候选版的新默认私库和命名组需要下方源码构建。项目内可选 `cortexdb init-rules`，先看看实际添加的说明。

Node SDK：`npm install --ignore-scripts https://github.com/cndoin/CortexDB/releases/download/v2.0.0-beta.3/cndoin-cortexdb-2.0.0-beta.3.tgz`，导入 `@cndoin/cortexdb` 或 `@cndoin/cortexdb/stdio`。

[发行文件与 SHA-256](https://github.com/cndoin/CortexDB/releases/tag/v2.0.0-beta.3) · [beta.3 验收](docs/release-beta3-acceptance.zh-CN.md) · [Agent 接入](docs/agent-quickstart.zh-CN.md)。

## 二、开发候选：默认独立，主动加入共享项目

**源码测试步骤，尚未发布新的安装包。** 请用精确候选：

```bash
git clone https://github.com/cndoin/CortexDB.git
cd CortexDB
git fetch origin acabc72d3e6b0f0a06d07f711d944cd8bcdcd6e1
git checkout --detach acabc72d3e6b0f0a06d07f711d944cd8bcdcd6e1
npm ci --ignore-scripts
npm run build
```

下方 `node dist/cli.js …` 从该源码目录运行；同版本安装完成后命令名为 `cortexdb …`。

### 1. 用户级默认独立，不跟随当前项目目录

```bash
node dist/cli.js install --target codex --isolated --dry-run
node dist/cli.js install --target codex --isolated
node dist/cli.js doctor --target codex --isolated
node dist/cli.js ui --target codex --isolated
```

| 记忆空间 | 候选版默认文件 |
|---|---|
| Codex 独立库 | `~/.cortexdb/agents/codex/memory.db` |
| Claude Code 独立库 | `~/.cortexdb/agents/claude-code/memory.db` |
| modeling 共享组 | `~/.cortexdb/shared/modeling/memory.db` |
| 旧全局库 | `~/.cortexdb/memory.db` |

`~` 指 Windows/macOS/Linux 当前系统用户 Home，而不是当前项目目录。默认隔离按 Agent 类型，不是同一类型不同账号/实例；后者需明确不同数据库。`--isolated` 忽略继承数据库覆盖设置。普通 `ui` 未指定库时仍打开旧全局库。Codex/Claude Code 组写入采用实际用户级配置，工作目录信任和宿主工具审批仍由宿主负责；通用 `.mcp.json` 可能被多个客户端读取，不能用作自动定向加入。Continue IDE 的组配置是工作区手动合并。

旧注册不会自动隔离；原来共用旧库的用户先备份、核验，再明确重新配置。切换不复制、融合或删除历史。

### 2. 多个项目可交叉加入

| 空间 | Codex | Claude Code | DeepSeek Harness |
|---|:---:|:---:|:---:|
| 独立库 | 独立 | 独立 | 独立 |
| modeling | ✓ | ✓ | — |
| research | — | ✓ | ✓ 手工 |

```bash
node dist/cli.js memory-group join modeling --target codex --dry-run
node dist/cli.js memory-group join modeling --target codex
node dist/cli.js memory-group join modeling --target claude-code --dry-run
node dist/cli.js memory-group join modeling --target claude-code
node dist/cli.js memory-group join research --target claude-code --dry-run
node dist/cli.js memory-group join research --target claude-code
node dist/cli.js memory-group status --json
node dist/cli.js ui --share-group modeling
```

每组新增独立命名 MCP 服务器 `cortexdb-group-<组名>`，不会替换原私有服务器。组名 1–17 个小写字母、数字或连字符，首位字母/数字且拒绝 Windows 保留名。同组成员可读、写、修正或删除组内记忆；两个组之间没有自动传递，跨组成员仍可主动转述其访问的内容。文件隔离不是 OS 安全沙箱。

退出先预览 `memory-group leave modeling --target claude-code --dry-run`，确认后应用并重启。只移除匹配的额外注册，保留私库、其他组和数据库；不能撤回已读内容。旧 `install --share-group` 是**切换一个默认库**，不是叠加加入。

组首次正常使用创建数据库后，可运行 `memory-group probe <组名> --target <agent>` 验证 5 项只读工具发现；不创建空库、不调用模型或写记忆。不是实际模型会话已使用工具的证明。

![实际交叉项目管理：独立记忆和多个共享组](docs/images/inspector-2026-12-29/agent-groups-light.png)

*真实合成注册状态：Codex 已加入两组，Claude 已加入一组、另一组待确认；DeepSeek Harness 仍是计划手工导出而非已安装。[手机布局（独立界面测试夹具）](docs/experiments/agent-groups-ui/mobile-zh.png)。*

### 3. 图形化管理（默认关闭本机写入）

```bash
node dist/cli.js ui --manage-agents
# 同时明确查看 Codex 独立库
node dist/cli.js ui --target codex --isolated --manage-agents
```

打开 Inspector「管理 → Agent 记忆互通」，主动输入本机终端显示的会话连接码。读取状态、创建组、选择加入/退出、预览、二次确认后应用，再刷新状态并重启 Agent。快照是本次解析的配置，不代表实时模型调用或全机扫描。

普通 `ui` 默认不启用配置写入，仍有离线草稿、状态导入、预览命令、批量计划下载。明确授权后管理仅限本机同源回环；连接码不存储，预览回执有时限且一次消费。最多 100 项/128 KiB 的原生批量操作**并非跨文件原子事务**；部分失败需刷新状态、重新预览剩余操作，不盲目重试。

![真正的本机授权预览：未确认、没有配置写入](docs/images/inspector-2026-12-29/agent-preview-light.png)

*真实认证后的预览针对合成配置；确认框未勾选，尚未应用。手工目标可单独下载片段。*

### 4. 24 种配置形态

- **13 个自动命名组目标：** Codex、Claude Code、Claude Desktop、Cursor、Windsurf、Devin、Cline、Roo Code、原生 GitHub Copilot CLI、Gemini CLI、Qwen Code、Kiro、OpenCode V2。
- **11 个手动命名组导出：** DeepSeek Harness、Hermes、OpenClaw、LangChain、Continue IDE、Continue CLI、OpenCode V1、Zed、Amp、LM Studio、旧编辑器托管 VS Code。Continue 普通私库仍可自动安装。

`node dist/cli.js memory-group export research --target deepseek-harness` 生成额外组片段，不覆盖私有注册。DSH 每组一个稳定命名 `cortexdb-group-<slug>.cordis.yml`，更新同一文件，每个 `--patch` 参数仅传一次，不能重复 append。PowerShell 需明确 UTF-8 输出。其他手动客户端按原生配置合并，本机管理可单独下载新片段（含必要本机路径），不要随意转发。

真实原生证据涵盖七客户端、层级不同：Codex App Server 0.172.0-alpha.2、Claude Code 2.1.358、DSH 0.4.0-rc.1、Qwen Code 0.34.0、Gemini CLI 0.74.1、OpenCode V2 2.6.7、Hermes 0.19.0（普通原生 MCP，**不是原生命名组验收**）。24 形态不代表 24 个登录模型实测；配置导入、原生注册发现、协议工具调用、实际模型调用和长期生产稳定性是不同证据。[适配清单与边界](docs/agent-compatibility-checklist.md) · [完整组管理](docs/agent-group-management.zh-CN.md)。

## 三、Inspector 与平台边界

普通 Inspector 可以查看概览热力图、图谱关系、检索对比、时间线、提交、上下文编译及规则校验；管理页包括导入导出、策略、候选审批、模型、Token 统计、数据库状态和候选 Agent 记忆互通。用 `cortexdb ui --port 4000` 更换本机端口。

![当前实际记忆关系图谱](docs/images/inspector-2026-12-29/graph-light.png)

*合成账单超时修正的真实关系图谱，旧记录虽已失效仍保留并可查，未调用模型。*

[12/28 旧版实际截图（合成数据）](screenshots/README.md) · [深浅色/手机图文验收](docs/inspector-ux-principles.md) · [候选组管理截图](docs/agent-group-management.zh-CN.md#实际界面演示)。

**候选版 Intel Mac（macOS x64）：** 锁定 ONNX Runtime 不支持本地神经嵌入，USearch 原生 HNSW 停用并使用精确范围扫描回退；模型面板明确运行时不支持而非缺文件。词法检索、关系图、本地 Token 计数和命名组不需要 ONNX。Token 默认估算；设置 `CORTEXDB_TOKENIZER_PATH` 指向对应本地生成模型分词器后可精确计算编译内容 Token，不能代表宿主完整模型提示词总开销。

## 四、接口、实测与限制

**2026-12-29 代码候选 `acabc72` 验收快照：** [CI](https://github.com/cndoin/CortexDB/actions/runs/52456986484) · [实际安装包 600 秒测试原始记录](https://github.com/cndoin/CortexDB/pull/4#issuecomment-8175783505) · [原生客户端证据](https://github.com/cndoin/CortexDB/pull/4#issuecomment-8175785958)。Linux x64/ARM64 各 1,924/1,924；Windows、Intel Mac 各 1,917 通过、7 个明确的平台条件跳过、0 失败；真实浏览器 118/118。记录时 CI 10/11 已通过、Apple Silicon 尚未获分配；文档和 Python SDK 另行通过。独立安装包 600 秒测试完成 2,712 次修正、2,785 次幂等重放、0 非预期异常，五库完整性通过；没有真实模型调用，不是生产性能保证。上述数字只属于该代码版本，不代表之后文档提交自动全绿。

- **MCP：** 8 个 canonical 工具，旧别名可兼容；组使用独立命名工具空间。
- **REST/SDK：** 共用核心处理器（健康检查+8个工具路由），`cortexdb serve --port 7399` 启动本机 REST。明确使用 `--db` 选择库；跨网络 HTTP 和租户凭证属于另一部署机制，本机共享组并不需要 HTTP。[项目隔离](docs/project-isolation.md)。
- **历史合成评测：** 510 条查询历史对照，Blended/Hybrid Recall@10 为 95.69%/93.14%，该测试已标注过期事实泄漏为 0%。这是过去的合成证据，不是当前候选新测结果或真实用户通用性能保证。[方法、逐查询及复跑](docs/benchmarks/retrieval-2026-12-10.md) · [完整报告](BENCHMARK_RESULTS.md)。历史英文表保留全部竞争结果与失败项。
- **实测分层：** [开发验证状态](DEVELOPMENT_STATUS.md)、[安装实测记录](docs/installed-agent-smoke.md)、[临时库修正重启演示](examples/README.md)。

## 五、开发与参考

```bash
npm run typecheck
npm test
npm run test:python
npm run e2e
```

[技术白皮书](WHITEPAPER.md) · [架构决策](docs/decisions/README.md) · [基准数据](BENCHMARK_RESULTS.json) · [消融结果](ABLATION_RESULTS.json) · [中文技术历史](TECHNICAL_REFERENCE.zh-CN.md) · [英文技术历史与负结果](TECHNICAL_REFERENCE.md) · [路线图](ROADMAP.md) · [变更日志](CHANGELOG.md) · [安全](SECURITY.md) · [贡献指南](CONTRIBUTING.md) · [行为准则](CODE_OF_CONDUCT.md) · [MIT 许可](LICENSE)
