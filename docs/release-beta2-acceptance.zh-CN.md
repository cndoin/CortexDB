# CortexDB v2.0.0-beta.2 发布验收

本次面向 GitHub Release 测试发行，保留 V1 main，不把 beta 标成正式 GA、不自动向 npm/GHCR 发布。源代码候选基线 371c891e65e8225be834f3fdc3430f17b6dd65cc 已完成真实界面专项验收、精确远端 Git 树复核及 GitHub Actions；新版本以独立版本号、安装说明和发布门禁发布。所有测试使用合成记忆和临时配置，未读取真实用户记忆、未调用付费模型 API。

## 版本及发行策略

- 已存在的 v2.0.0-beta.1 不覆盖、不重新指向。新版本以 v2.0.0-beta.2 发行。稳定 v1.0.0 仍是 latest；不宣称 GA。
- GitHub Release 由新 tag 触发，必须先通过所指向提交的完整发布门禁（依赖审计、类型检查、完整 Node/Python/浏览器测试、README 一致性、实际安装包验证、双架构容器 smoke、VSIX 构建）。
- GitHub 发布后从远端下载每个文件、校验完整 SHA256SUMS、核对 tag 和预发布状态。npm、GHCR 外部包上传须按具体 tag 显式开启；默认关闭。任何失败不自动覆盖既有 release。

## Agent 接入证据等级

| 客户端 | 实际测试及版本 | 结果边界 |
|---|---|---|
| OpenAI Codex CLI | 0.172.0-alpha.2；真实 App Server MCP initialize、8 个核心工具、9 次调用，合成 DB 完整 | CLI 原生接入，非 ChatGPT 网页端已连接、自有账号或模型输出测试 |
| Claude Code | 2.1.358；官方 Linux CLI、原生 MCP，隔离本地 fixture 走完整工具链 | 本地模拟模型端点，无外部模型调用；不改用户信任或权限 |
| Gemini CLI | 0.74.1；真实 CLI mcp list 注册及工作区信任控制 | 首次并行复测有一次未成功建立目标库；发现旧正则会把 Disconnected 当成 Connected（数据库断言仍阻止假通过），改为精确状态行和完整诊断后两次独立复测通过。未确认该次断开原因，未发现可复现产品路径错误；勿将 Gemini CLI 当成 Antigravity 原生插件。 |
| Qwen Code | 0.33.1；真实 CLI mcp list Connected、工作区 Pending approval | 实际连接与权限状态；不绕过用户审批 |
| Hermes Agent | 0.19.0，Python MCP 1.26.0；原生 tools.registry 发现 23 工具，8 类工具 9 次调用 | 手工合并 mcp_servers 到自己的 YAML；不自动覆盖已有配置，不用真正模型 |
| OpenAI Agents SDK | 前一基线远端 0.30.0 / MCP 2.4.1，真实 stdio、HTTP、读写、只读、隔离、错误令牌、幂等 | SDK 接入，不代表所有 GPT 产品 UI |
| 其余配置与通用 MCP | 19 种导出从已装包起真实 stdio、核心工具列表、读写/重启；已验证 Linux/macOS/Windows/ARM CI | 未宣称 19 个原生客户端登录会话或 GUI 全覆盖 |

原生注册测试与 MCP 直接协议测试分开记录。要测试其他支持 MCP 的 Agent，可先运行 mcp-config，在真实客户端确认工具列表和权限。仅导出的配置格式不等于原生自动安装已经验证。

## 安装方式

    npm install -g --ignore-scripts https://github.com/cndoin/CortexDB/releases/download/v2.0.0-beta.2/cndoin-cortexdb-2.0.0-beta.2.tgz
    cortexdb --version
    cortexdb install --target codex --dry-run
    cortexdb install --target codex
    cortexdb doctor --target codex --probe

将 codex 换为 claude-code、gemini、qwen-code 等真正使用的 target。第一次注册数据库可能还未创建，诊断可返回 first_use；实际使用后再次诊断。Hermes 不自动改 YAML：cortexdb mcp-config --target hermes --core-tools 导出后合并。请使用当前受支持平台的预编译 SQLite 等依赖；首次安装需要访问依赖 registry 或缓存，不是完全离线包。不要改动其他 Agent 配置或开启全局工具自动批准。

有关完整安装、共享记忆、诊断状态和实际运行边界，参阅 [Agent 接入指南](agent-quickstart.zh-CN.md) 和 [安装包证据](installed-agent-smoke.md)。上轮界面功能的 107 个测试和 64 个截图状态详见 [Inspector 终验](inspector-interaction-audit-2026-12-28.zh-CN.md)。

原生 Gemini 可复现验收：先编译 CLI，再执行 node scripts/check-native-gemini-registration.mjs /absolute/path/to/gemini.js。脚本只在临时用户配置中校验信任、真正连接及 SQLite 完整性。

## 本地发行候选实测

- beta.2 独立源码安装：锁定依赖 231 项；TypeScript、9 个实际 CLI 构建产物、Node 24 的 1,862/1,862 项回归（0 失败、0 跳过），Python SDK 23+6+29=58/58。普通及可选加密 SQLite 模块均能实际开启内存库。生产依赖审计 0 个当时已报告漏洞；不代表未来不会出现漏洞。
- beta.2 本地打包文件 17,383,739 字节，SHA-256 cfdf1d81ea3fc1eff6459925d61835b6234442e302fc9ace0868e81e69964b2d，包含编译的 CLI/MCP 和捆绑模型的 Apache-2.0 许可证、归属说明。来自本次本地构建，锁文件生产依赖 SBOM 286 项；SBOM 不是用户进行未锁定解析时的所有实际依赖。最终远端构建产物以 Release 的完整 SHA256SUMS 为准。
- 实际独立全局安装：Linux x64 Node 24.24.0/npm 11.21.3，220 项依赖（真实 registry 解析非锁定；Next.js 16.5.3），全新隔离 prefix 下的命令入口返回 2.0.0-beta.2；19 种真实配置直连、核心 8 工具、重启回放检索、只读 5 工具及字节不变、Doctor 11/11 通过。未使用默认安装钩子、不宣称所有平台原生 GUI/真实帐号已测试。
- 前一精确 371c891 基线的同路径独立全新 Linux 全局包首次启动 Inspector 实际 webpack / TypeScript 编译 102s / 54s，真实 HTTP 页面及合成记录读取通过。beta.2 已安装包未重复完整 UI 冷启动，源码生产构建成功，真实 Chromium 107/107 全部通过（3.9 分钟，含四组 16 页深浅色／桌面手机布局，共 64 状态，0 失败）。最终远端发行门禁另行验证。
- 文档严格构建、本版 README 基准一致性和规定安装版本均通过；将中文说明的 tarball 人为改为旧 beta.1 作负例时，检查拒绝了错误版本。
- Release 工作流 YAML 与 21 段 Bash 语法通过；隔离模拟 gh 路径成功，现有发行版、文件篡改和改变稳定 latest 三个反例均被拒绝。真正远端发布由 tag 工作流验证，不将模拟视为实际发布。

[原生接入与实际安装机器可读记录](experiments/release-beta2-acceptance/native-and-install.json)（均为合成测试）。

## 连续稳定性：真实双进程四客户端压测

独立测试精确 371c891 安装包（SHA-256 c4506ed09118afc36f75f49a9b8acde82fac77c14726f66a810ce7342596ea69）：实际将 tarball 解包至独立安装布局并沿用相同锁文件已经安装的依赖。单独的全新锁定安装尝试在并行任务下被终止（exit 137），不计为通过；beta.2 的新鲜全局安装另行验证通过。本轮 beta.2 相对于该压测基线没有改变运行时核心源代码。

605.257 秒合成持续测试，四条独立事实链并发跨 REST 与 MCP 竞争：

| 验证项 | 结果 |
|---|---:|
| 严格并发修正竞争 | 1,152 组；每组 1 成功 + 1 明确拒绝 |
| 幂等原样回执重放 | 1,200（含重启后 48） |
| 仅当前记忆检索 | 1,152 |
| 服务重启（REST/MCP 各 12） | 24 |
| 健康检查 | 288 |
| 未预期失败 | 0 |
| SQLite 完整性 / 外键 | quick_check ok；无外键违规 |
| 最终记录 / commit / 请求回执 | 1,156 / 1,156 / 1,156 |
| 替换边 / 当前记录 | 1,152 / 4 |

RSS Linux 采样 596 次，REST 峰值约 256.2 MiB、MCP 峰值约 100 MiB。跨进程重启且数据库在增长，不能据此断言不存在内存泄漏；检索延迟 p50/p95/max 108.8/540.73/2169.37 ms。本机合成小负载、并行其他测试，非生产性能承诺。

[精确原始结果](experiments/release-beta2-acceptance/soak-result.json) · [过程记录](experiments/release-beta2-acceptance/soak-progress.txt) · [独立复现方法](experiments/release-beta2-acceptance/soak-reproduce.md) · [复现脚本](experiments/release-beta2-acceptance/soak.mjs) · [SHA256](experiments/release-beta2-acceptance/SHA256SUMS.txt)


## 发布平台门禁复检

首次 9a58a6e 的远端 CI 中，Windows 新鲜消费者安装在 300 秒超时后未完成门禁；独立重验 1855/1862（7 项平台跳过，0 失败），19 配置、doctor 和实际已装 Inspector 启动均成功。macos-latest 三次排队后取消，均无步骤或测试日志，未把取消算通过，也未跳过平台。GitHub [官方运行器文档](https://docs.github.com/en/actions/how-tos/write-workflows/choose-where-workflows-run/choose-the-runner-for-a-job)列出 macos-15 为标准 ARM64 运行器；固定这个受支持的镜像重新运行完整 CI，保留原有安装版 Inspector 测试，不改变任何产品运行代码。
