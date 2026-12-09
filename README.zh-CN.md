# CortexDB

CortexDB 是面向 AI Agent 的本地优先记忆引擎。仓库使用 SQLite 和 MCP，支持事实替换、事务回滚、中文全文检索和带 Token 上限的上下文编译。TC-SynPPR 结合记忆衰减、语义相关性和图上的因果关系。

## 本地启动

需要 Node.js 22 或更新版本。在克隆的仓库中运行：

```bash
npm ci
npm run build
node dist/cli.js install --dry-run
node dist/cli.js install
node dist/cli.js ui
```

安装完成后，重启要连接的 Agent。使用自定义配置的客户端可以运行 `node dist/cli.js mcp --db ./memory.db`，通过 stdio 接入。

## 管理数据库

```bash
node dist/cli.js db-check --db ./memory.db
node dist/cli.js db-backup ./backup.db --db ./memory.db
node dist/cli.js db-restore ./backup.db --db ./restored.db
```

恢复会创建新文件。启用项目级物理分库可设置 `CORTEXDB_NAMESPACE`。对只需读取记忆的 MCP 客户端设置 `CORTEXDB_READ_ONLY=1`。

## 开发与评测

- [English README](README.md)
- [CortexDB 2.0 路线图](ROADMAP.md)
- [开发及验证状态](DEVELOPMENT_STATUS.md)
- [原始项目基准报告](BENCHMARK_RESULTS.md)
- [安全与恢复](SECURITY.md)
