# CortexDB v2.0.0-beta.3 验收记录

本轮从已发行的 `v2.0.0-beta.2`（`dd1c593967fd320f9833502c0813d836daded219`）独立推进，主要改善 Codex、DeepSeek Harness 和 Claude Code 的接入及配置安全。测试版保留旧 tag、稳定 v1 和 legacy main，GitHub 是本轮唯一发行渠道。不得将配置导出、真实 MCP 通信、原生客户端工具发现、真实登录模型会话或桌面 GUI 混为同一证据等级。

## 功能验收矩阵

矩阵对应本轮必须执行的测试范围与可复现入口；执行结果和具体未测边界另记，不能从 test 文件存在推断通过。

| 功能域 | 本轮验证入口与风险 |
|---|---|
| 记忆写入、纠错、幂等回执、历史、替换图 | `strict-replacement`, `historical-search`, `strict-replacement-sdk`, `storage-receipt-sprint`, `redirect-lifecycle-concurrency`；并发竞争仅一个成功，重试原样回执 |
| 检索、分词、向量、图传播和上下文编译 | `retrieval-mixed`, `engine`, `router`, `han-bm25`, `embedder-registry`, `solver-cache`, `compiler-v2`, `retrieval-comparison-receipt`；只读检索与历史一致性 |
| 数据库迁移、加密、备份恢复、完整性、删除 | `migration`, `storage-integrity-sprint`, `storage-legacy-integrity-sprint`, `backup-retention`, `key-rotation`, `erase`, `storage-privacy-audit`, `storage-whole-file-backup-sprint` |
| 权限、项目隔离、审计、安全边界 | `guardrails`, `policy`, `project-runtime`, `tenancy`, `rate-limit-wire`, `transport-origin`, `injection`, `project-audit-sprint` |
| 请求协议、SDK、HTTP/MCP、原始处理结果 | `mcp-stdio-contract`, `mcp-http`, `http-wire-json`, `unique-json-sdk`, `structured-errors-sdk`, `sdk`；Python live and transport |
| 导入、导出、捕获、人工审核、归档、同步 | `importers`, `markdown-roundtrip`, `capture-watch`, `document-import`, `review-queue`, `archive`, `consolidation`, `sync-merge` |
| Agent 安装、dry-run、升级、诊断、路径和只读工具 | `cli`, `project-hooks`, `path-comparison`, `portability`；已安装包 `smoke-installed-agents`, `smoke-installed-doctor-json`；独立专项原生客户端验证 |
| Inspector 交互、真实数据、错误/空状态、响应式布局 | 完整 Playwright E2E，包括 16 页 × 2 主题 × 2 屏幕状态；从实际发行包首次启动并读合成记录 |
| 发行、依赖、文档、平台兼容 | CI x64/ARM64 Linux、Windows、macOS ARM64；Node 22 与 24；Python、严格文档、发行依赖审计、x64/ARM64 容器、VSIX、精确 tarball 回读和安装 |

所有测试和压测只用合成数据；此矩阵不承诺涵盖所有第三方客户端版本、真实账户、系统组合、生产故障或真实长期负载。

## 三大 Agent 专项（集成后的真实原生验证）

- Codex CLI `0.172.0-alpha.2`：新装隔离 profile，保留复杂 TOML 中的其他设置与默认 profile；两次独立 App Server 进程、8 个核心工具、7 次调用；严格修正、重启幂等回执、当前值和历史值查询一致，恰好 2 次提交，SQLite schema 4、issues 空。无 provider 调用。复杂配置仍按保守扫描器边界拒绝，不强行写。
- Claude Code `2.1.358`：显式自定义 profile 注册、重复安装不改写；未信任工作区不创建 DB，授权合成工作区后两独立进程连接同一合成库；Doctor 只读发现及完整性通过。另用本地确定性模拟模型端点实际走原生 `server/discover`（2026-07-28）及 8 类核心工具 9 次调用；不是已登录真实模型会话。
- DeepSeek Harness：官方 `0.3.0-rc.5` 与 `0.4.0-rc.1` CLI 配置 dump、对应原生 MCP client/registry 分别发现 8 工具，写入→严格修正→重新装载客户端→精确重放→当前检索排除旧值→旧历史保留，原 profile 哨兵未改；零模型调用。0.4.0-rc.1 的宿主 Node 版本要求高于 CortexDB，Desktop GUI 尚未测试。
- Codex TOML 独立核验：混合引号、复杂路径、多行数组、Unicode 别名、重复/dotted/inline 冲突、日期与控制符共 72 个合成样本，以 Python 3 `tomllib` 独立判定。34 个合法布局通过且语义保持，7 个合法但不支持的布局明确拒绝，31 个非法布局全部拒绝；0 个无效文档接受。新增使用固定 `smol-toml 1.9.1`（BSD-3-Clause、无传递依赖）执行编辑前后整文档语法校验，原文仍按保守范围编辑，不做有损重序列化。现有 JSON 配置复用唯一键验证，拒绝普通或等价转义重复键以及非有限数值。

[原生实测及生产依赖审计机器可读记录](experiments/release-beta3-acceptance/native-and-audit.json) · [独立 TOML 证据](experiments/release-beta3-acceptance/toml-independent-oracle.json) · [可复现压测](runtime-stability-probe.md)。Windows/macOS 上实际 GUI、真实登录、所有主机版本和用户工作负载不在上述原生 Linux 测试范围。

## 本地源码回归与发布边界

- Linux x64 / Node 24.24.0，TypeScript 类型检查、CLI/MCP 9 个构建产物通过。完整 Node 回归最终 **1875/1875**（0 失败/跳过/取消），Python 23+6+29=58/58；README 基准一致性、严格文档构建与生产依赖审计通过，审计当时报告 0 个漏洞。
- 第一次全量运行将临时目录误设为源码 Git 工作树内，3 个 `import-git` 非仓库负例被 Git 的父目录发现机制影响（其余 1872 通过）；将测试临时目录移至独立非 Git 路径，未更改任何产品或断言，完整重跑全部通过。此处保留失败和复测原因，不隐去初次记录。
- 此报告记录集成源码实测，不预先宣称远端 CI 或已发布文件通过。GitHub 发布工作流必须重新验证与标签完全一致的源码和安装包，包括真实安装后 20 种配置、Doctor、首次 Inspector 启动、120 秒持续压测及备份恢复，发布后独立下载校验。平台安装与浏览器测试以该标签最终 Actions 日志为准。完整 600 秒本地安装包压测按独立证据记录。
