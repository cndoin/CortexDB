# 多 Agent 交叉记忆 · 平台验收证据与门禁

## 证据边界

本记录独立核对 2026-12-29 13:00（UTC+8）PR #4 的前一轮单组功能精确提交 `da5240e8bc2dc8d1234b7f36c261de8a96d6eb5d`。此提交不是新的重叠多组实现。旧发行版为 `v2.0.0-beta.3`。以下实际结果均来自相应 GitHub Actions 作业，不能代替新提交的运行，也不能将配置格式、真实 MCP 通信、客户端原生发现、真实登录模型会话、桌面 GUI 视为同一级证据。

## 单组基线的跨平台证据

[CI 52450927508 attempt 1](https://github.com/cndoin/CortexDB/actions/runs/52450927508)：8 项 success、1 项 failure、1 项 cancelled。 [文档 52450927488](https://github.com/cndoin/CortexDB/actions/runs/52450927488)：build 成功，deploy 跳过。

| 平台／门禁 | 观察到的结果 | 证据 |
|---|---|---|
| Linux x64 Node 22.24.0 | 1878/1878，0 失败／跳过。独立锁定 npm consumer、20 种导出配置实际 stdio、doctor 校验、真实 Hermes registry 8 工具 9 调用、Python SDK 58 tests、LangChain/OpenAI Agents SDK 及 CI 其他步骤成功。 | [job](https://github.com/cndoin/CortexDB/actions/runs/52450927508/job/162256570407) |
| Linux ARM64 Node 22.24.0 | 1878/1878，0 失败／跳过。独立锁定 npm consumer、Agent/doctor smoke 成功，UI 不在此 job 范围。 | [job](https://github.com/cndoin/CortexDB/actions/runs/52450927508/job/162256570271) |
| Linux x64 Node 24 | 作业成功；该 job 日志采用非 TAP 输出，基线状态可核，不与 Node22 重复计数。 | [job](https://github.com/cndoin/CortexDB/actions/runs/52450927508/job/162256570417) |
| Windows Node 22 | 1878 总数、1870 pass、7 平台专属 skip、1 fail；新增 3 项记忆组/隔离/CLI 测试通过。唯一失败为既有 REST 测试启动条件，尚未完成后续 packaged smoke。 | [job](https://github.com/cndoin/CortexDB/actions/runs/52450927508/job/162256570400) |
| macOS 15 Node 22 | cancelled，不存在已执行测试证据。Job metadata: runner_id=0、runner_name 空、steps=[]、日志下载 404 BlobNotFound。未获得 check-run annotations，不能断言取消具体原因。 | [job](https://github.com/cndoin/CortexDB/actions/runs/52450927508/job/162256570498) |
| Inspector E2E | Chromium 108/108、0 失败，新增单组面板测试实测通过。 | [job](https://github.com/cndoin/CortexDB/actions/runs/52450927508/job/162256570415) |
| Installed Inspector first run | 作业 success，实际安装后生产构建与初次启动验收成功。 | [job](https://github.com/cndoin/CortexDB/actions/runs/52450927508/job/162256569977) |
| Dependency audit | success | [job](https://github.com/cndoin/CortexDB/actions/runs/52450927508/job/162256570303) |
| Linux 容器 x64、ARM64 | 双作业 success | [x64](https://github.com/cndoin/CortexDB/actions/runs/52450927508/job/162256570660) · [ARM64](https://github.com/cndoin/CortexDB/actions/runs/52450927508/job/162256570376) |

两个 Node22 Linux 架构独立 consumer 测试的实际 tarball 均为 17,404,139 bytes、SHA256 `e9d86084cfba36af7078ca6944b5e45f14683806ee5a22f8aa0ce6705540969e`。该测试包版本字符串仍为 beta.3，不是已发布 beta.3 安装包，不能混用。

Windows 缺口具体为 `tests/write-contract-rest.test.ts:32`：等待子进程输出实际监听 URL 的 10,000 ms 截止条件未满足，错误 `REST did not start:`，stderr 空。未进入 REST 业务断言，不能认定 REST 业务失败；也不能仅凭超时认定无 bug。先在同一精确提交复跑，复跑仍失败再结合日志查明子进程冷启动、测试并发、环境、退出状态或真实异常，不直接放宽门槛或忽略测试。

## Agent 证据矩阵：旧验证与新验证必须分开

已发布基线报告：[beta.3](../release-beta3-acceptance.zh-CN.md)、[beta.2](../release-beta2-acceptance.zh-CN.md)、[跨平台验证](../agent-platform-validation-2026-12-28.zh-CN.md)。旧证据仅说明这些版本曾接入，不是新版重叠组通过。

| Agent／接入类 | 过去真实测试证据 | 新重叠组需要验证 |
|---|---|---|
| Codex CLI | 0.172.0-alpha.2 App Server，原生注册、发现 8 工具、写入修正与重启历史，零模型调用 | 私有与多个命名组共存；各命名服务器发现；配置退出后重新启动、保留无关 TOML |
| Claude Code | 2.1.358，可信合成 workspace，两独立进程、本地模拟模型端点、原生工具调用 | 多命名 MCP 服务器并存，JSON 其他字段／profile／审批不受影响 |
| DeepSeek Harness | 0.3.0-rc.5 / 0.4.0-rc.1 CLI dump 与原生 registry、8 工具写入修正及重新装载，宿主 Node 要求另外核对 | 独立 group overlay、不同服务器名/id、手工加入/退出不覆盖既有配置；真实 DSH GUI 尚未测 |
| Gemini CLI | 0.74.1 实际 MCP 注册、信任及连接；非 Antigravity | 新多个命名 server 真正连接，核实 Connected 而非 Disconnected |
| Qwen Code | 0.33.1 实际 CLI Connected 与 Pending approval | 多组注册、保持审批，不绕过 |
| Hermes Agent | 0.19.0 官方 registry 实际 MCP 8 工具 9 调用；手工 YAML | 新组导出多名前缀；可独立连接；手工合并不宣称已改本机 |
| 其余自动配置及手工导出 | 单组 PR 已装包 Linux 实际 stdio 配置形态 20 种：claude-code, codex, cursor, windsurf, devin, cline, roo-code, copilot, continue, claude-desktop, gemini, qwen-code, kiro, opencode, opencode-v1, openclaw, hermes, continue-cli, langchain, deepseek-harness | 对每种配置分别确认 host 对多命名 server 的支持；不支持者明确限制，不强行覆盖；原生客户端真实行为未证实者标记未测 |

## 新重叠多组版本：验收清单（待实际新提交执行）

- 私有默认与共享显式选择，A+B 的 alpha、B+C 的 beta 两独立组，B 能分别访问两个命名工具空间但不产生 A/C 跨组直接权限。非传递、不自动复制、无原始聊天导入。
- Native stdio 的当前库、历史、严格修正、幂等重放、并发、断开、重启、自选退出一个组后其他组及私有库保留；旧进程仍有效，必须重启才以新注册为准。
- CLI join/leave/status/export 的目标校验、命名冲突、无效参数、路径穿越、Windows 设备名、防误写 backup、dry-run 零写入、重复操作幂等、已有配置保护；读取实际配置与用户草稿不同。
- Linux x64/ARM64 Node22、Linux x64 Node24、Windows Node22、macOS15 Node22 各执行标准 CLI build/typecheck/full suite；用实际 npm tarball 的新 consumer 验证实际命令。不得将旧版通过带入新提交。
- Inspector E2E：默认独立、空/非法/重复组名、重叠矩阵、取消勾选、选择性退出、草稿/真实状态区分、复制/预览/应用与失败提示、手机窄屏及键盘交互。
- 既有功能不回退：SQLite 完整性、幂等/严格修正、写入与字段校验、REST/MCP/Python/TS SDK、检索/图谱、加密与备份恢复、权限/审计、安装包、容器、VS Code、严格文档、Python 框架适配、依赖审计、完整浏览器；按实际 CI job 与日志验收，未跑项目明确列出。
- 最终门槛：冻结精确 Git 树、核实 CI 各 job 的 pass/skip/fail/cancelled，运行取消不是通过。真实 Windows/macOS 用户电脑、真实模型/账户及未运行的客户端 GUI 保留未验证。基线使用文档中的模板和合成数据，不登录真实模型，不改用户原配置，不擅自合并／发行。

## 新重叠组 Linux x64 独立实际包复测

2026-12-29（UTC+8），在开发中的重叠组工作树完成 CLI 编译后，独立运行 `node scripts/agent-group-platform-check.mjs`：Linux x64、Node 24.24.0，source 标记；group status／两组重叠注册／dry-run 零写／重复加入幂等／选择退出／手工导出／私有注册及无关配置保留均通过。该脚本检查配置文件与状态，未以真实客户端登录代替协议测试，未创建共享数据库，不调用模型。

随后隔离真实 HOME、空 npm 缓存、空 consumer，`npm pack --ignore-scripts`、以当前候选 lockfile 重建 consumer lock，`npm ci --omit=dev --ignore-scripts --no-audit --no-fund` 实际网络安装 219 个包，耗时约 1 分钟；不是复用源码 node_modules。候选 tarball 17,442,289 bytes、SHA256 `533838d15b1597ed89c5a36f28f2050e63289c72f1a917af4f72ad8dd8eb969e`，文件名版本仍为 beta.3，但非已发行包。它是当时工作树快照，不是最终冻结提交的保证。

用该实际安装包分别复跑：

| 脚本 | 结果 |
|---|---|
| `agent-group-platform-check.mjs <installed-package-root>` | 退出 0，packageKind=installed；CLI group status、交叉注册/选择退出、预览、幂等、DSH/Hermes 导出和私有及其他注册保留均通过 |
| `smoke-installed-agents.mjs <installed-package-root>` | 退出 0；20 种真实配置导出启动 stdio，8 核心工具，重启回放/检索，5 只读工具，数据库字节未变，拒绝越权 probe；实际 bin 链接及选库均通过 |
| `smoke-installed-doctor-json.mjs <installed-package-root>` | 退出 0；11 readiness reports，POSIX 有效读写拒绝实际复现，DB/配置字节保持不变 |

以上所有实测 modelCalls=0，真实三平台 GUI 未测。最终冻结候选仍须在新提交远端 CI 重跑；这次 Linux 结果不能替代 macOS、Windows 或 Linux ARM64 新版验证。

## macOS 双架构 CI 备选（官方依据，不计作实测）

GitHub [标准运行器文档](https://docs.github.com/en/actions/how-tos/write-workflows/choose-where-workflows-run/choose-the-runner-for-a-job) 列出 `macos-15-intel`（Intel、4 CPU、14 GB RAM、14 GB SSD）与 `macos-15`（M1 arm64、3 CPU、7 GB RAM、14 GB SSD）；另有 macOS 26 两种架构标签。公开仓库使用标准运行器免费，私有仓库使用包含分钟及后续费率。无需付费 large/xlarge；实际排队容量不保证。建议新增独立 Intel Node22 matrix 作业，保留 ARM64，两个平台分别验证源码、真实安装包、Inspector 及记忆组；不可把 Intel 成功记作 ARM 通过。若采用当前 CI 的 `--with-ui` 条件，应覆盖新增 Intel 标签，确认日志实际 `process.arch`。

官方 [2026-12-03 runner-images 退役计划](https://github.com/actions/runner-images/issues/15456) 正文指出 macOS 15 的 Intel 和 ARM64 计划于 2027-08-02 开始弃用，2027-11-29 退役；当前仍是支持中的标准标签，届时需重新核实并迁移。本文只记官方标签与建议，不宣称新 runner 已分配或已执行。

### Overlapping-group sustained probe (intermediate frozen candidate)

[Raw 180-second JSON](agent-groups-preliminary-soak-2026-12-29.json): Linux x64 Node 24.24.0, four concurrent real local stdio connections, two overlapping groups and three private stores. Actual timed 180.036 seconds, 492 rounds, 984 corrections, 1,008 exact replays, 2,236 current reads, 55 history reads, 98 expected conflicts, seven post-commit hard kills/reopens, seven graceful restarts, five leave/rejoin cycles; zero unexpected failures. All five SQLite quick/foreign-key checks and exact counts passed. Dist-tree SHA-256 e5fc0fc8b6b1bd9ccb3bd57f50702433ee447f4ab5b774bd056fc901b0df758e is recorded with individual source hashes. This is an **intermediate frozen candidate**, not an assertion that an unreleased later commit or every OS has been tested. Reproduce with a compiled source or installed candidate: `node scripts/verify-agent-group-stability.mjs <package-root> <new-output-dir> 180`. No external model calls requested or native authenticated account/power-failure testing.
