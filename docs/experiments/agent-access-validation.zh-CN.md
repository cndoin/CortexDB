# 交叉记忆与权限验收 · 2026-12-30

本轮基于 `feature/agent-memory-groups-20261229` 的 `1ec878d` 和本地未发布改动。测试环境为 Windows x64、Node.js 26.13.1、npm 11.20。安装包沿用 `2.0.0-beta.3` 字段，请通过源码和包的 SHA-256 区分。公开 beta.3 尚未包含本轮功能。首次上手请看[交叉记忆项目管理](../agent-group-management.zh-CN.md)。

## 从两个人的共同项目开始

让 Codex 在 modeling 中读写，Claude Code 在 modeling 中只读、在 research 中读写，再给 DeepSeek Harness 导出 research 的只读片段。页面能区分配置里已有的访问、草稿中的变动和必须手动导入的项目。Codex 与 DeepSeek Harness 此时没有直接共同组。Claude Code 可以把自己读到的内容主动转述给另一方。

![权限矩阵和共同组的深色界面](../images/agent-access/groups-dark.png)

[交互示例](../images/agent-access/groups-example.png) · [浅色桌面](../images/agent-access/groups-light.png) · [390 像素手机版](../images/agent-access/groups-mobile.png)。截图来自本地生产构建的 Chromium 页面，使用临时的 Codex 与 Claude Code 配置。图中变更处于草稿阶段。真实的预览、应用和回读由独立自动化测试覆盖。

## 这次验证了什么

| 环节 | 本机结果 | 实际范围 |
|---|---|---|
| 源码生产构建 | 通过 | CLI、Next.js、TypeScript、静态页和文件追踪。最后一次构建的前端编译阶段为 2.9 秒，类型检查另用 4.9 秒。该次构建可复用缓存 |
| Node 测试 | 1,922 通过，7 跳过，0 失败 | 1,929 项。Windows 跳过 POSIX 权限、符号链接及不可访问文件用例 |
| Chromium | 121 通过，0 失败 | 包括中英文页面、宽窄视口、管理深链、双组交互示例、草稿、权限变化、真实本机接口、成功回读和读取失败后的恢复 |
| Python SDK | 58 通过 | SDK 单元测试 |
| 独立安装 | 通过 | 将 tarball 用锁文件在临时目录全新安装，检查 Windows 命令入口、doctor JSON、分组、首次构建、普通和管理模式、停止服务 |
| 并发与重启 | 180.13 秒，516 轮，非预期失败 0 | 编译后真实 stdio 进程，峰值 4 个连接，3 个私库、2 个共享库，均通过 SQLite 快速检查和外键检查 |

独立安装的包大小为 17,465,480 字节，SHA-256 为 `849c39c3ba0a70370cdd16df24761b6207044bb43e2257faaab798e007ffbe10`。首次验证联网补齐了 npm 缓存。最终包在新的临时目录用锁定依赖离线安装并通过检查。

- **搜索 Worker 和本地 SDK**　额外检查了加密项目切换、写后可见性、重启后的时序修正、只读重新打开和取消操作。
- **角色切换**　读写成员可以写入。只读进程可以读到随后写入的内容。写入、删除和对应的兼容别名均受限制。另一个组仍可读写。新建只读连接要求库已经初始化。配置降权后，旧进程必须重启。
- **批量变更**　同一文件多项变更只备份和替换一次。第二份配置的锁冲突会在第一份改写前报告。跨文件仍可能部分成功。配置遭外部编辑时需重新读取、预览和确认。
- **界面与 MCP**　浏览器通过真实接口执行读写降级、读取配置、自检发现 5 项只读工具，再恢复读写。自检只验证工具发现，另有多进程测试实际调用工具。
- **稳定性**　180 秒运行完成 1,032 次修正、1,056 次幂等重放、2,340 次当前值读取、55 次历史读取、102 次预期冲突、7 次正常重启、7 次强制终止后重启、5 轮成员变化。未调用外部模型。

这些结果限于上述 Windows 环境和合成数据。此次没有登录第三方 Agent 运行真实模型任务，尚待本轮 Linux 和 macOS 回归。配置状态只代表本次找到的文件。文件权限和宿主工具审批仍由操作系统与客户端管理。

## 成员状态读取耗时

在同一机器、相同依赖和编译参数下，将 `1ec878d` 与当前工作树分别编译到等长路径，使用相同的 `scripts/measure-group-status.mjs`。每个版本启动五个测量进程，交替先后顺序。每个进程按规模预热一次，计时七次。下表取每格共 35 个样本的中位数。每次读取都会断言组数、成员数与匹配状态。

| 项目组 | 注册数 | 1ec878d | 本轮工作树 |
|---:|---:|---:|---:|
| 2 | 4 | 13.86 ms | 9.68 ms |
| 20 | 40 | 91.03 ms | 12.41 ms |
| 50 | 100 | 371.45 ms | 15.97 ms |

[下载原始样本](agent-access-status-2026-12-30.json)。配置为一份 Codex TOML 和一份含 64 KiB 无关历史的 Claude Code JSON。每次刷新只解析每份配置一次，用索引匹配各组。写入前仍会复核实际文件。测量排除创建数据与 Node 启动，未测模型延迟、向量检索或全页面加载速度。

## 如何复测

在包含本轮改动的源码目录安装锁定依赖。稳定性测试的输出目录应是一个新目录。浏览器测试需要已安装对应的 Playwright Chromium。

```powershell
npm ci --ignore-scripts
npm run build
node --import tsx --test --test-concurrency=4 --test-reporter=spec tests/*.test.ts
node node_modules/@playwright/test/cli.js test
python -B -m unittest discover -s sdk/python -p 'test_*.py'
node scripts/check-search-workers.mjs
node scripts/check-stdio-sdk.mjs
node scripts/measure-group-status.mjs
node scripts/verify-agent-group-stability.mjs . ../agent-access-check-01 180
npm run smoke:installed-agents -- --with-ui
# 已有完整缓存后可加 --offline 重跑最终安装
npm run smoke:installed-agents -- --offline --with-ui
```

## 实现依据

- 对工具发现和实际调用分别检查权限，旧名称解析后仍按最终操作校验。[MCP 工具规范](https://modelcontextprotocol.io/specification/2025-11-25/server/tools)
- SQLite 的 WAL 只读打开有额外条件。先用读写连接初始化数据库，测试时保留同目录的日志和共享内存文件。[SQLite WAL 文档](https://www.sqlite.org/wal.html)
- 权限矩阵使用表格行头、列头和带组名的控件名称。[W3C 双表头表格指南](https://www.w3.org/WAI/tutorials/tables/two-headers/)
- 排查生产构建时，将运行时本机目录与需要追踪的构建资源分开，限制样式扫描路径。[Next.js 构建内存指南](https://nextjs.org/docs/app/guides/memory-usage) · [Tailwind 类名检测](https://tailwindcss.com/docs/detecting-classes-in-source-files)
