# Studio 本地候选版验证 · 2026-12-30

本轮以 `feature/agent-memory-groups-20261229` 的 `1ec878d` 为基线，版本字段为 `@cndoin/cortexdb@2.0.0-beta.4`。测试环境为 Windows x64、Node.js 26.13.1，报告时间为本地日期。安装与界面说明见 [Studio 指南](../studio.zh-CN.md)，关键工具输出见 [JSON 记录](studio-beta4-evidence.json)。

| 层次 | 结果 |
| --- | --- |
| 类型、构建 | TypeScript、CLI、Next.js 生产构建通过 |
| Node | 1,936 项，1,929 通过，7 项平台条件跳过，0 失败 |
| 浏览器 | Chromium 124 项通过，包括原有检查器与 Studio 三项新增流程 |
| Python SDK | 23 + 6 + 29 共 58 项通过 |
| 真实安装包 | 独立消费者按锁文件离线安装，测试 CLI 命令入口、MCP、首次 UI 构建、管理模式和 Studio 的跨库读写 |
| 便携 ZIP | 在中文及空格路径解压，使用隔离目录与本机 npm 缓存安装。浏览器打开示例库能看到 8 段对话、3 个空间，DeepSeek 有两条直接关系。使用启动器参数关闭自动弹浏览器，由 Playwright 访问 |
| 稳定性 | 解压安装后的同一 tgz，4 个并行 MCP 会话，180.03 秒，660 轮，1,320 次修正，1,344 次幂等重放，132 次预期冲突，7 次正常重启和 7 次提交后强制终止重启。3 个私库与 2 个组库 quick_check 全部为 ok，外键无错误，非预期失败为 0 |

7 项 Windows 跳过涉及 POSIX 权限、符号链接、umask 及无读取权限的测试环境。示例库均为合成数据。重启测试在提交完成后结束进程，未模拟写入中断电，也未测量生产负载能力。打包后另增加示例入口，重测了启动器，安装的 tgz 内容和 SHA-256 保持一致。

## 原生客户端和连接器

- Codex CLI 0.180.0-alpha.5.1 的原生 App Server 用独立配置启动 3 次，私库和 2 个命名组共发现 24 个工具，实际调用 8 次。重启后检索结果保留。将一组调整为只读后，该组仅暴露 5 个工具，仍可检索之前写入的内容。
- DeepSeek Harness 桌面版所带 0.3.0-rc.5 的原生配置合成、MCP 客户端、工具注册和调用流水线均已运行。私库及两组共 24 个工具。写入一组后，另一个组和私库都查不到该条。额外使用桌面 CLI 的配置转储核对只读组环境变量。
- MiniMax Code 与 DeepSeek 共用 A，DeepSeek 与 Codex 共用 B。由实际生成的启动参数拉起 4 个 stdio 进程，在共享库中测试写入、会话过滤、交叉隔离和 Studio 读写。MiniMax Code 这一项验证的是导出的本地 MCP 启动参数。
- WorkBuddy 和 Kimi Code 在独立用户目录检查配置合并与角色，其他新增导出适配验证字段和路径。33 项为配置目录数量，包含通用 MCP JSON。其余原生宿主、本轮跨平台安装、语言母语审校和已登录模型端到端对话均待核验。测试没有发送模型请求或改动日常使用的配置。

## 界面和存储

在真实 Next 生产服务上操作两组交叉、四位成员、共同空间比较、读写角色和确认回读，核对预览时原文件保持不变。验证重命名、置顶、归档、移入回收站、恢复、逐项导入、仅复制指定消息和下载 JSON。测试切换 8 种语言、主题保留及 320 到 1440 像素的代表性窗口宽度。后端另测畸形导入整体回滚、过期编辑冲突、未授权组读写、加密标题重开、1,121 条同时间戳消息的游标分页。

## 复现

先安装锁定依赖。打包和 CLI 原生核验均在构建完成后执行。浏览器回归需要已安装的 Playwright Chromium。离线安装测试需要预热的 npm 缓存。脚本使用独立测试目录。

```sh
npm ci --ignore-scripts
npm run typecheck
npm run build
node --import tsx --test --test-concurrency=4 --test-reporter=spec tests/*.test.ts
npm run e2e
npm run test:python
npm run smoke:installed-agents -- --offline --with-ui
node --import tsx scripts/verify-readme.ts
npm pack --ignore-scripts
node scripts/bundle-studio.mjs cndoin-cortexdb-2.0.0-beta.4.tgz CortexDB-Studio
node scripts/verify-agent-group-stability.mjs CortexDB-Studio/runtime/node_modules/@cndoin/cortexdb new-qa-output 180
```

最后一行需先在生成的 runtime 中运行过启动器并完成安装。原生检查分别见仓库内 `scripts/check-native-codex-groups.mjs` 与 `scripts/check-native-dsh-groups.mjs` 的参数说明。JSON 内记录 tgz、ZIP 及编译树校验值。
