# CortexDB

CortexDB 是面向 AI Agent 的本地优先记忆引擎。仓库使用 SQLite 和 MCP，支持事实替换、事务回滚、中文全文检索和带 Token 上限的上下文编译。TC-SynPPR 结合记忆衰减、语义相关性和图上的因果关系。

## 2.0 引擎的实际行为

以下几点是当前分支上已实现并有测试的行为，与 1.x 的差别值得单独说明：

- **两个时钟分开记录。** `valid_from`/`valid_to` 说的是事实在世界中何时成立，`recorded_at`/`invalidated_at` 说的是引擎何时知道它。因此「11 点变了、14:05 才记录」是可表示的，`asOf` 能回答历史问题，未来的事实可以先写入而不提前生效。
- **被替换的事实不会被删除。** 它保留在库里、保留审计，只是不再出现在当前答案里；用旧词表提问仍能通过 `REPLACED_BY` 找到新事实。
- **上下文预算针对整个响应。** 不是只算记忆正文：证据、块结构、省略提示都算在内，因此交付的字节数确实不超上限。若预算装不下必须遵守的规则，返回 `INFEASIBLE` 并给出缺口，而不是悄悄丢掉规则。
- **无答案会被明确报出。** 检索返回 `ANSWERABLE` / `WEAK` / `INSUFFICIENT`，并列出语料里缺失的词。低分与「勉强相关」在分数上无法区分，因此这是独立判定而不是一个阈值。
- **规则不衰减，也不能被替换。** 规则的半衰期为「不衰减」，替换规则会被写入路径拒绝并给出原因，因为静默替换规则等于静默停止执行它；要停用请显式失效，那是可审计的动作。
- **MCP 工具面是 8 个核心工具。** `memory_record`、`memory_recall`、`memory_related`、`memory_timeline`、`memory_conflicts`、`memory_check_action`、`memory_history`、`memory_stats`。旧的 `memory_compile_context` 等名称仍可用，会转发到对应核心工具。

未完成和受限的部分如实列在 [开发及验证状态](DEVELOPMENT_STATUS.md)：多语言与向量索引缺少可对照的第二份权重，混合检索尚未在 510 条查询上做对照，因此都不声称收益。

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
