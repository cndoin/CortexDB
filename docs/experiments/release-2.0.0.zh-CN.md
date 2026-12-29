# CortexDB 2.0.0 发行验证

2026-12-30 · Windows x64 · Node.js 26.13.1 · npm 11.20 · Chromium

[安装与操作](../studio.zh-CN.md) · [换机迁移](../device-migration.md) · [本机测试记录](release-2.0.0.windows.json) · [远端 CI](https://github.com/cndoin/CortexDB/actions/workflows/ci.yml) · [发行流程](https://github.com/cndoin/CortexDB/actions/workflows/release.yml)

## 本机检查

| 范围 | 结果 |
| --- | --- |
| 生产构建 | CLI、Next.js、TypeScript 通过。`npm audit --omit=dev` 报告 0 个已知漏洞。 |
| Node 测试 | 1,955 项，1,948 通过，7 项平台条件跳过，0 失败。 |
| 浏览器 | Chromium 131 项通过，包含 9 项 Studio 交互与 1 项独立双设备迁移流程。 |
| Python SDK | 58 项通过。合成检索结果核对、搜索工作进程和 stdio SDK 检查通过。 |
| 发行包 | 同一份 2.0.0 tarball 在临时目录安装。CLI、诊断、跨组、只读、首次构建、高级检查器和本机管理通过。ZIP 解压后使用离线缓存，验证并发首次启动、示例隔离、便携命令、端口冲突、升级失败保护、重启持久化和退出。 |

以上结果来自本机代码与打包文件，本机包的指纹仅用于复现。GitHub 在 Linux 上重新打包，下载附件请使用[正式发行页](https://github.com/cndoin/CortexDB/releases/tag/v2.0.0)里的 `SHA256SUMS`。云端工作流会校验 ZIP 内嵌的 tarball 与独立发布的文件逐字节相同。

## 用户流程与修复

- **首次使用**。配置缺失时显示初始化和预览步骤。路径冲突时阻止两个客户端将不同私库写到同一配置。保护原有 JSON 大整数、其他注册和并发修改。
- **对话**。测试中文空间名、窄屏导航、键盘、只读模式、连接前取消选择的导入条目、251 条消息跨页导出，以及浏览器存储写入失败。更改窗口尺寸后可继续操作。
- **迁移**。两个独立服务和用户目录验证加密导出、错误密码、预览、恢复、重启后读取与已有库保护。存储测试还覆盖文件损坏、预览回执复用、并发写入、归档、收藏、实体别名、待审核记录、修订历史、循环重定向与失败回滚。已验证空别名表的首次保存。
- **数据隔离**。同一会话和请求号在不同共享库中互相独立。只读打开不会创建缺失的密钥。换密钥时包含 Studio 对话标题。明文库后续开启加密时阻止新增明文全文索引记录，已有明文历史需按[运维说明](../local-operations.md)另行处理。

## 两轮安装包稳定性测试

| 入口 | 负载 | 结果 |
| --- | --- | --- |
| `verify-runtime-stability.mjs` | 配置 180 秒，636 次写入，632 次修订，676 次重放，20 次重启 | 0 次非预期失败。原库、备份和恢复库均有 636 节点、632 条关系及 4 条当前记录，完整性检查通过。 |
| `verify-agent-group-stability.mjs` | 配置 180 秒，4 个并发连接，547 轮，1,094 次修订，1,118 次重放，7 次正常和 7 次强制重启 | 0 次非预期失败。3 个私库与 2 个组库的 quick_check 和外键检查通过。 |

这些是同一台机器上的合成负载和提交后重启。测试时并发运行了其他验证任务，耗时数据仅供排查。Windows 记录中的 RSS 零值不用于评估内存占用。未模拟写入中途断电、长期真实用户负载或多机器并发同步。

## 客户端证据

- Codex CLI 0.180.0-alpha.5.1 的本机 App Server 发现 3 个注册和 24 个工具，完成 8 次 MCP 调用。重启后只读组显示 5 个工具，验证私库隔离和数据持久化。
- DeepSeek Harness 0.3.0-rc.5 使用本机桌面包的客户端代码，识别 3 个独立注册和 24 个工具。只写入 alpha，其他两个库维持隔离，重复导出同名文件，原配置未动。
- 33 项为接入选项，包含手动导出和通用格式。测试使用临时配置，无外部模型调用。部分浏览器只读、便携模式与导航分支通过模拟响应覆盖。其他客户端见[按版本核验的兼容性清单](../agent-compatibility-checklist.md)。

## 复现入口

```sh
npm ci --ignore-scripts
npm run build
npm run typecheck
node --import tsx --test --test-concurrency=4 tests/*.test.ts
npm run test:python
npx playwright install chromium
npm run e2e
node --import tsx scripts/verify-readme.ts
npm run smoke:installed-agents -- --with-ui
```

稳定性脚本分别接受已安装的包目录和全新输出目录，运行时脚本另需版本参数。把下列路径替换成解压并启动后的实际路径，输出目录应尚未创建。

```sh
node scripts/smoke-studio-bundle.mjs ./CortexDB-Studio-2.0.0
node scripts/verify-runtime-stability.mjs ./CortexDB-Studio-2.0.0/runtime/node_modules/@cndoin/cortexdb ./run-runtime 2.0.0 180
node scripts/verify-agent-group-stability.mjs ./CortexDB-Studio-2.0.0/runtime/node_modules/@cndoin/cortexdb ./run-groups 180
```

界面截图来自生产构建的隔离示例服务。运行 `node scripts/capture-studio.mjs 3334` 可重拍示例图。桌面视口为 1440 × 960，窄屏列表为 390 × 844，对话为 390 × 960。示例对话是预置内容。
