# 跨系统与 Agent 适配验收 · 2026-12-28

基线：`255d5f6a4f385fe350f31e26eec2f25f65c8e8a9`；冻结的整合运行代码与包测试：`e05d9630ee3d1a3aa847f5db62c57015ea9e0bda`。随后只增加独立 Qwen 原生复现脚本和验收文档。工作区重置后从远端重新克隆，没有把未保存的历史工作当作已完成。

## 功能与边界

- 修复安装、配置导出、Inspector 从不同工作目录启动时，继承相对 `CORTEXDB_PATH` 可能选错数据库的问题。保留 `:memory:` 的继承语义和显式 `--db` 优先；不改变底层存储路径选择。
- Qwen Code、Kiro 新增全局与项目级安装目标，支持自定义配置目录；原有审批、禁用和其他配置项保留。无效显式 KIRO_HOME 拒绝而不回退改写其他配置。共 14 个自动安装目标、19 种配置导出格式。
- [OpenAI Agents SDK](https://github.com/cndoin/CortexDB/blob/fix/python-response-integrity-20261227/sdk/python/README.md) 新增可选 Python 工厂，支持 stdio 与 Streamable HTTP；本地默认只读，远程要求 HTTPS 和 bearer（本机 loopback 除外），不自动重试写入。
- CI 在 Node 22 的 Linux x64、Linux ARM64、Windows、macOS 真实安装 npm 包并检查 19 个命令、只读探测与持久化；Windows/macOS 另外检查实际安装版 Inspector 初次构建，Ubuntu 增加真实 OpenAI Agents SDK 探测。平台结果等待该提交的 GitHub Actions，非已通过声明。

## 实际验收

| 项目 | Linux x86_64（Node 24.24.0）观察 |
| --- | --- |
| 编译、类型检查 | 9 个编译产物，tsc --noEmit 成功 |
| Node 全量 | 1839/1839，0 失败、0 跳过，69.917 秒 |
| Python 原回归 | 57/57，22.269 秒 |
| 新独立 npm consumer | 218 包，离线锁定安装 38 秒；不复用源码 node_modules |
| 实测 tarball | 17,370,927 bytes；SHA256 `1beefede8b467a1617df50e5f69137bdf75dfcd8c320ad89f7d0dba2b48ea915` |
| 19种配置 | 全部从真实安装包启动独立数据库，8个 core 工具；不是19个真实模型会话 |
| doctor JSON | 11种报告，含实际POSIX权限拒绝；配置及DB字节未改 |
| 安装版 Inspector | 全新生产构建、HTTP root/数据库状态/唯一记录精确匹配，未在安装目录误建库 |
| 原生 Codex | 0.172.0-alpha.2；隔离配置，实际 App Server 8工具9调用，DB校验通过，模型请求0 |
| 原生 Qwen | 0.32.0；实际全局 Connected，项目 Pending approval；未绕过审批或创建项目DB，模型调用0 |
| OpenAI Agents SDK | 0.30.0 / MCP Python 2.4.1；stdio、HTTP、幂等重启写回执、只读约束、项目隔离、无效token拒绝均通过；模型调用0 |

Kiro 仅配置与直接 MCP 启动测试，未测试真实 Kiro GUI、审批或模型会话。Linux 实测不能替代 Windows、macOS、ARM 执行；没有将 Android/iOS 当成本机 SQLite/npm 支持平台。正常在线安装、用户实际电脑和真实生产数据未测试。本次未重跑完整浏览器 E2E；安装版 Inspector 的生产构建与真实 HTTP 查询已跑通。初次整合过程中曾以旧 tarball 加新版测试清单产生新增 target 拒绝，旧版不计入本轮通过；完整新 tarball 已重跑。

## 复现

```sh
npm ci --ignore-scripts
npm run build:cli
npm run smoke:installed-agents -- --with-ui
node scripts/check-native-codex-registration.mjs /absolute/path/to/codex
node scripts/check-mcp-client.mjs codex /absolute/path/to/codex
node scripts/check-native-qwen-registration.mjs /absolute/path/to/qwen/cli-entry.js
```

离线情况下可给 packed smoke 添加 `--offline`（需先备有锁定依赖缓存）。框架独立验证命令见 Python README。所有探测使用合成数据及独立用户目录，不登录付费模型。未经全部远端验收不合并或发版。

## 远端初轮失败及 npm 10 兼容修正

远端 [CI 52199578357](https://github.com/cndoin/CortexDB/actions/runs/52199578357) 的首次结果为 6/10：Linux x64/ARM Node 22 各 1839 项测试全过，Windows 1832 通过、7 个 POSIX 专属跳过、0 失败；Ubuntu 的真实 OpenAI Agents SDK 通过；三平台随后在新 packed smoke 的 JSON 解析处失败。macOS 运行器被取消，日志不可用。Python、文档、Inspector E2E、独立安装版 Inspector 以及双架构容器的成功结果保留。

原因：npm 10.9.9 在 `npm pack --ignore-scripts --json` 中仍执行 `prepare`，构建输出进入 stdout。npm 11 才将 pack 的 prepare 纳入该标记（[npm 官方变更日志](https://docs.npmjs.com/cli/v11/using-npm/changelog/#1100-pre0)）。修正只改验收脚本，不更改运行库、不提升 Node/npm 版本、不跳过测试：在空目录运行 pack、检查恰好一个普通 .tgz 文件，依真实 tarball 字节计算 SHA-512，锁定全新 consumer，并验证安装包名称、版本、bin 及三个编译入口；任何打包、安装或 MCP 检查异常仍使门槛失败。

在 Linux x64 重新安装实际 Node 22.24.0 / npm 10.9.9（非模拟），原脚本重现 `SyntaxError: Unexpected token 'b'`、退出 1；修正后新 consumer 安装 221 包，19 个真实安装包 MCP 命令与 11 个 doctor 报告通过，安装版 Inspector 首次生产构建、HTTP 根页面、数据库状态与唯一合成记录精确通过，整套退出 0。Node 24.24.0 / npm 11.21.3 的独立 consumer 安装 218 包，19 配置及 11 报告同样通过。两次 tarball 完全相同（17,370,927 bytes，SHA256 `1beefede8b467a1617df50e5f69137bdf75dfcd8c320ad89f7d0dba2b48ea915`）。仍需修正提交的 Windows、macOS、ARM 远端实际验收。

## 后续精确基线远端通过

提交 `392ea1eb054dc4365b6f2ba7763e0c49c1833115` 的 [CI 52215971487](https://github.com/cndoin/CortexDB/actions/runs/52215971487) 最终 10/10，通过 Python SDK 和严格文档工作流。macOS ARM64 使用 Node 22.24 实际安装 223 个包、1839/1839 测试、19 配置、11 诊断、安装版 Inspector 通过；Linux x64/ARM64 同样通过 19 配置和 11 诊断。Windows 首次 consumer npm ci 在 300 秒超时；同一提交只重跑该作业，实际安装 222 包（约 3 分钟）、1832 测试通过、7 个 POSIX 适用性跳过，19 配置、7 诊断、Inspector 完整通过。首次超时不是运行库已确认缺陷，也不是 Linux Git-origin CUDA 下载失败。保留原失败与重跑日志，不把两次运行合并计作不同平台数量。后续代码修订另见[六线终审](final-audit-2026-12-28.zh-CN.md)。
