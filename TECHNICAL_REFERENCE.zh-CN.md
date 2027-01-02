# CortexDB 2.2.0 中文技术参考

[安装指南](README.zh-CN.md) · [英文技术参考](TECHNICAL_REFERENCE.md) · [设备迁移](docs/device-migration.md) · [开发及验证状态](DEVELOPMENT_STATUS.md)

本文的安装、接入和界面说明对应 2.2.0。历史评测保留各次实验的版本、语料和适用范围。查看实际支持的客户端与验证层级，请参阅[接入核验清单](docs/agent-compatibility-checklist.md)。

CortexDB 用 SQLite 保存本地长期记忆，通过 MCP 供 Agent 调用。每条事实都能记录有效期和修订历史。编译上下文时，系统独立处理规则，并报告预算不足造成的约束缺口。在高级检查器的图谱里，可以沿着关系查看事实的来源和后续修订。

![CortexDB 2.2.0 高级检查器中的记忆图谱](docs/images/inspector/graph-zh.png)

## 开始使用

[Windows x64 离线包](https://github.com/cndoin/CortexDB/releases/download/v2.2.0/CortexDB-Studio-2.2.0-windows-x64.zip)内置 Node.js 和已构建的界面。[安装与回退](docs/windows-studio.md) · [多实例与权限验证](docs/agent-group-management.zh-CN.md)

通用 ZIP 和命令行需要 Node.js 22 或更高版本及 npm。首次安装需访问依赖仓库或已有缓存。安装方式依赖当前平台支持的预编译组件。CortexDB 本身不需要模型 API 账号。

- **使用界面**。将 [Studio 2.2.0 ZIP](https://github.com/cndoin/CortexDB/releases/download/v2.2.0/CortexDB-Studio-2.2.0.zip) 解压到可写、长期保留的目录。用 **Try Demo** 体验独立示例库，用 **Open Studio** 打开正式工作区。各平台也可在 `runtime` 目录运行 `npm run demo` 或 `npm run studio`。首次启动会在本机安装依赖、构建界面。
- **使用命令行**。安装 GitHub 发行页中的固定版本，按 [SHA256SUMS](https://github.com/cndoin/CortexDB/releases/download/v2.2.0/SHA256SUMS) 核对下载文件。发行包已包含编译好的 CLI。命令中的 `--ignore-scripts` 会跳过依赖安装脚本和可选加速器下载。npm 上名为 `cortexdb` 的无作用域包属于其他项目。

```bash
npm install -g --ignore-scripts https://github.com/cndoin/CortexDB/releases/download/v2.2.0/cndoin-cortexdb-2.2.0.tgz
cortexdb --version
cortexdb install --target codex --isolated --dry-run
```

最后一条命令只预览 Codex 的配置。核对路径后，再按下文步骤安装。便携版首次启动完成后，可在 `runtime` 目录把命令开头的 `cortexdb` 替换成 `npm run --silent cli --`。使用相对路径时，请注意当前工作目录。

**从源码验证记忆修订**。运行 `npm run build:cli` 后执行 `python examples/temporal-recovery.py`，用独立临时数据库验证当前与历史检索、重启和幂等重试。[查看演示说明](examples/README.md)

## 为什么不用一个向量库

向量检索回答「哪段文本和问题像」。Agent 需要回答的是另外几个问题，而这些问题向量距离答不上：

| Agent 真正会问的 | CortexDB 的回答方式 |
|---|---|
| 上次那个配置是什么？现在改成什么了？什么时候改的？ | 双时钟：事实的有效期与引擎的记录时间分开 |
| 这条规则还适用吗？ | 规则有独立生命周期，**不衰减、不能被静默替换** |
| 这件事发生过吗？还是我编的？ | 无答案判定返回 `ANSWERABLE` / `WEAK` / `INSUFFICIENT` 并列出缺失的词 |
| 我记得的和我现在看到的不一致，哪个对？ | 冲突并存保留，带来源与严重度 |
| 我说过不要这么做 | 安全策略独立于检索，**不依赖召回** |
| 这条记忆是从哪来的？能撤回吗？ | 每次写入有 commit、hash 与可预览的回滚 |

---

## 记忆的有效期、修订与来源

下列 TypeScript 片段使用已连接的 `CortexClient`，连接方法见下文「在代码中调用」。

### 两个时钟分开

`valid_from`/`valid_to` 说的是事实在**世界中**何时成立；`recorded_at`/`invalidated_at` 说的是引擎**何时知道**。
因此「11 点就变了，14:05 才被记录」是可表示的。

```ts
// 记录一条从 2025 年起有效的事实
await cortex.write({ content: "the region is Tokyo", valid_from: "2025-01-01T00:00:00Z" });

// 记录一条从 2027 年起有效的事实
await cortex.write({ content: "the region is Osaka", valid_from: "2027-01-01T00:00:00Z" });

// 历史问题：2025 年 6 月时用的是什么？
await cortex.search("region", { at: "2025-06-01T00:00:00Z" });
```

区间是**半开** `[start, end)`。这一点有专门测试：若写成闭区间，一个在 `T` 结束、另一个在 `T` 开始的两条事实
会在 `T` 同时为真。

**为什么重要**：闭区间会让「迁移完成的瞬间」同时属于旧库和新库，而这个问题没有正确答案可给。

### 被替换的事实不会被删除

`replaces` 关闭前驱的有效期并建立 `REPLACED_BY` 边，旧事实仍在库里、仍在审计里，只是不再出现在当前答案中。
用**旧词表**提问仍能找到新事实——这是图上语义，不是字符串匹配。

实测（`tests/path-comparison.test.ts`）：问题 `events bucket store`，活答案
`the audit stream retains records for thirty days`，两者不共享任何实词。

| 检索路径 | 结果 |
|---|---|
| `lexical` | 空 |
| `graph` | **找到答案**（经 `REPLACED_BY`） |
| `hybrid` | 找到答案 |
| `auto` | 找到答案（无事实命中时，按可追溯的替换链补查） |

### 规则不衰减，也不能被替换

规则的半衰期是「不衰减」，替换一条规则会被写入路径拒绝并给出原因——静默替换规则等于静默停止执行它。
要停用请**显式失效**，那是可审计的动作。

**关键**：规则的可见性**不经过检索排序**。路由在同一请求里无条件注入规则路径。一条没被召回的安全规则
就是一条不存在的安全规则，而这个失效是静默的。

### 上下文预算针对整个响应

不是只算记忆正文：证据、块结构、省略提示都算在内，默认按估算 Token 预算（不是字节）；配置匹配的本地 tokenizer 后可精确计算对应输出 Token。装不下必须遵守的规则时
返回 `INFEASIBLE` **并给出缺口**，而不是悄悄丢掉一条规则。

### 无答案会被明确报出

检索返回 `ANSWERABLE` / `WEAK` / `INSUFFICIENT`，并列出语料里**缺了哪个词**。低分与「勉强相关」在分数上
无法区分，所以这是独立判定，不是一个阈值。

### 规则来源和执行权限

将文本存进记忆库不会赋予它执行权限。进入约束块需要满足来源、规则标签和内容检查。MCP 写入按 `AI_INFERRED` 记录。需要确认用户规则时，请在高级检查器中操作。

下面是 TypeScript SDK 的调用片段。示例只检查候选动作，并把裁决交给调用方。遇到 `UNDECIDED` 或 `REQUIRE_CONFIRMATION` 需要进一步复核，`DENY` 表示阻止执行。

```ts
const check = await cortex.verify("reorder the imports in main.ts");
console.log(check.verdict, check.interpretation);
```

### 擦除与备份

`op=erase` 会处理当前数据库中的节点、按选项指定的版本链、全文索引、审计台账中的正文和相关向量缓存。外部备份与导出的副本仍需分别管理。审计记录中的 `audit_digest` 用标识、长度与删除时间生成，避免保留原文的直接摘要。

## 连接单个 Agent

打开客户端一次，让它建立配置目录。下表中的命令各自只预览一个目标。若配置文件尚不存在，确认目录正确后可在预览命令中加 `--create`。

| 客户端 | 用户配置位置 | 预览命令 |
| --- | --- | --- |
| Codex | `~/.codex/config.toml` 或 `$CODEX_HOME/config.toml` | `cortexdb install --target codex --isolated --dry-run` |
| Claude Code | `~/.claude.json` 或 `$CLAUDE_CONFIG_DIR/.claude.json` | `cortexdb install --target claude-code --isolated --dry-run` |
| WorkBuddy | `~/.workbuddy/mcp.json` | `cortexdb install --target workbuddy --isolated --dry-run` |
| Kimi Code | `~/.kimi/mcp.json` 或 `$KIMI_SHARE_DIR/mcp.json` | `cortexdb install --target kimi-code --isolated --dry-run` |

`--isolated` 把默认注册指向 `~/.cortexdb/agents/<目标名>/memory.db`，忽略继承的 `CORTEXDB_PATH` 和 `CORTEXDB_NAMESPACE`。同一类客户端下的不同账号若需隔离，请分别指定独立配置和 `--db` 路径，使用 `--db` 时移除 `--isolated`。若 `KIMI_SHARE_DIR` 指向 `~/.workbuddy`，两者会共用同一份配置，安装器会报错并保留原文件。

确认预览后移除 `--dry-run`。下面以 Codex 为例。

```bash
cortexdb install --target codex --isolated
cortexdb doctor --target codex --isolated --json
```

修改前会备份已有配置。安装器遇到格式异常、路径碰撞或并发修改会提示复核。彻底重启受影响的客户端，再查看 MCP 工具列表。数据库首次创建后，可运行 `cortexdb doctor --target codex --isolated --probe` 测试本地只读工具发现。自动化程序还要核对 `--json` 输出中的 `ready`、`first_use` 或 `not_ready`。客户端授权与登录后的模型调用需要另行验证。

部分目标支持 `--project-only`，单目标可通过 `--config` 指定配置文件。通用 `.mcp.json` 可能被多个客户端读取，需明确指定数据库或组。原生 Cline 使用嵌套的 `transport` 配置，OpenCode V2 使用 `mcp.servers`。其他客户端的路径见[英文技术参考](TECHNICAL_REFERENCE.md#private-registrations)。

### 多个 Agent 交叉共享

`cortexdb studio` 和 `cortexdb ui` 默认打印以 `/studio` 结尾的本地地址。点击 Studio 的「高级检查器」，或在同一主机和端口打开 `/`。用 `--target codex --isolated` 选 Codex 的私库，用 `--share-group modeling` 选指定共享库。

需要管理本机配置时，运行 `cortexdb studio --manage-agents`，打开终端显示的 `/studio#network` 地址，点击「连接本机」并输入本次连接码。高级权限矩阵位于同一服务的 `/#agent-memory`。保持连接码私密，停止进程后它会失效。

![高级检查器中的共享组权限矩阵](docs/images/inspector/matrix-zh.png)

图中是尚待应用的两组草稿。MiniMax Code 和 DeepSeek Harness 加入 `design`，DeepSeek Harness 和 Codex 加入 `build`。右侧列出了需要本机配置和手动处理的变更。

每个组有独立的 `cortexdb-group-<组名>` 注册和 `~/.cortexdb/shared/<组名>/memory.db`。例如 Claude Code 可以只读访问 `modeling`，同时读写 `research`。这两组的其他成员只获得各自被授予的访问权限。跨组成员仍可能主动转述信息。加入和退出不会自动合并聊天记录或迁移数据库。

```bash
cortexdb memory-group join modeling --target codex --access read-write --dry-run
cortexdb memory-group join modeling --target claude-code --access read-only --dry-run
cortexdb memory-group join research --target claude-code --access read-write --dry-run
cortexdb memory-group export research --target deepseek-harness --access read-only
```

逐项确认后去掉加入命令的 `--dry-run`。先让读写成员启动并初始化组库，再连接只读成员。用 `cortexdb memory-group status --json` 核对自动注册。手动导出的片段需要在对应宿主中合并，重启后确认工具是否已加载。

DeepSeek Harness 每组使用一个单独的 Cordis overlay，已有 patch 应保留。Hermes 需将生成的 `mcp_servers` 条目合并进原 YAML 配置。详见[交叉记忆项目管理](docs/agent-group-management.zh-CN.md)和[中文接入指南](docs/agent-quickstart.zh-CN.md)。换设备时先[迁移所选记忆库](docs/device-migration.md)，再按新路径重新核对客户端注册。

### 在代码中调用

在项目目录安装 SDK。

```bash
npm install --ignore-scripts https://github.com/cndoin/CortexDB/releases/download/v2.2.0/cndoin-cortexdb-2.2.0.tgz
```

在两个终端里设置同一个私密的 `CORTEXDB_HTTP_TOKEN`。下面的 Bash 命令在第一个终端启动本机 MCP HTTP 服务。请在独立目录使用新的示例数据库。

```bash
CORTEXDB_HTTP_PORT=7777 cortexdb mcp --db ./sdk-example.db
```

在第二个终端运行以下模块。

```ts
import { CortexClient } from "@cndoin/cortexdb";

const token = process.env.CORTEXDB_HTTP_TOKEN;
if (!token) throw new Error("请先设置 CORTEXDB_HTTP_TOKEN");
const cortex = new CortexClient({ url: "http://127.0.0.1:7777/mcp", token });
try {
  await cortex.write({ content: "the billing timeout is ninety seconds", topic: "billing" });
  const hits = await cortex.search("billing timeout", { topK: 10 });
  const packed = await cortex.context("billing timeout", { maxTokens: 800 });
  const check = await cortex.verify("publish billing changes");
  console.log(hits, packed, check.verdict, check.interpretation);
} finally {
  await cortex.close();
}
```

- `ToolError` 表示工具执行出现问题。先查看返回的结果状态和恢复建议。
- `TransportError` 表示传输失败。写入可能已提交，核对结果后对相同请求重用原请求键。
- `ProtocolError` 表示响应或回执异常，需复核实际结果。

HTTP 服务支持本机多客户端连接。单个共享令牌未区分各用户身份。如需按项目区分角色、凭证和数据库，请查看[项目隔离](docs/project-isolation.md)。

---

## MCP 工具面

标准 MCP 接口提供 **8 个核心工具**。安装时可加 `--core-tools` 限制工具发现列表。命名组使用核心工具配置，读写连接显示 8 项，只读连接显示 5 项，并限制 `memory_manage` 的操作。

| 工具 | 功能 |
|---|---|
| `memory_search` | 统一检索 |
| `memory_write` | 写入或修正记忆 |
| `memory_context` | 编译任务上下文 |
| `memory_history` | 历史版本与证据 |
| `memory_link` | 建立知识关系 |
| `memory_feedback` | 提交执行反馈 |
| `memory_verify` | 安全策略验证 |
| `memory_manage` | 授权后的管理操作 |

在 MCP `memory_search` 或 REST `POST /v1/search` 传入
`{"query":"为什么部署失败？","mode":"routed"}` 即可启用多路检索。返回的
`route.execution` 列出各路径的执行状态、候选数和耗时。两个入口的上下文编译
接口同样支持该模式。使用 `CORTEXDB_NEURAL=1` 加载本地模型后，路由可运行稠密向量路径。
省略 `mode` 会沿用原有默认配置。[510 条查询对照与复现](docs/benchmarks/routed-retrieval-2026-12-10.md)。

另有 15 个兼容别名，默认工具发现可以列出这些名称。代码中的 `forwardsTo` 标明它们对应的核心操作。

`memory_verify` 的四种裁决里，`UNDECIDED` **不是通过**。它专用于「可能阻止了某个动作」的散装规则——
无法判定时必须让调用方看到「我不知道」，而不是一个看起来像批准的返回值。

---

## 数据库

```bash
cortexdb db-check --db ./memory.db      # 完整性检查（只读）
cortexdb db-backup ./backup.db --db ./memory.db   # 新建快照文件
cortexdb db-restore ./backup.db --db ./restored.db
cortexdb db-export ./memory.jsonl --db ./memory.db  # 导出明文文件
cortexdb db-import ./memory.jsonl --db ./restored.db --dry-run  # 预览目标库中的冲突
cortexdb md-export ./memory.md --db ./memory.db  # 生成供人工复核的明文视图
```

备份和恢复需要新的目标文件及支持硬链接的文件系统。上面以恢复出的副本演示导入预览，因此重复记录会被跳过。导出的 JSON、JSONL 和 Markdown 文件含明文，请使用新的文件名并妥善保管。迁移多库时参阅 [Studio 设备迁移](docs/device-migration.md)。

schema 迁移是**按列存在性**驱动的，不是按版本号：它读取 `table_info` 并补齐缺的列。因此手工改过或半迁移的
文件仍会收敛，而版本计数器会直接跳过它。旧版本的文件能打开，比当前版本新的会被**拒绝**而不是猜测。

---

## 开发与评测

```bash
git clone --branch v2.2.0 https://github.com/cndoin/CortexDB.git
cd CortexDB
npm ci --ignore-scripts
npm run build
npm test
npm run typecheck
npx playwright install chromium
npm run e2e
npm run coverage      # 在实际环境重新计算覆盖率
npm run benchmark     # 510 条查询 + 公平基线
```

安装使用随依赖提供的 SQLite 预编译文件。显式构建完成后，可用
`node dist/cli.js ui` 启动 Studio 和高级检查器，或用 `node dist/cli.js serve` 启动 REST。
`node dist/cli.js install --target codex --isolated --dry-run` 可以预览 Codex 配置。

### 历史 510 条查询对照（2026-12-10 复现记录）

同一批查询和本地 MiniLM q8 模型下，Blended / Hybrid 的整体 Recall@10 为 95.69% / 93.14%，
规则类为 66.67% / 88.33%，已知过期事实泄漏均为 0%。Blended 继续作为默认配置。
中文词法检索 9/9，中英混合检索 2/2，双时间 9/9。[复跑命令和逐查询原始结果](docs/benchmarks/retrieval-2026-12-10.md)。

### 历史质量快照

| 提交 | Recall@10 | NDCG@10 | 规则 Recall@10 | 已知过期泄漏 |
|---|---:|---:|---:|---:|
| 基线 `ecc6d6d` | 96.67% | 70.57% | 75.00% | 0% |
| 按类型遗忘接入后 | 96.67% | **70.60%** | 75.00% | 0% |

按类型遗忘接入后，历史快照中的整体检索召回相同，NDCG@10 上升了 0.03 个百分点。

**延迟不在该结论内。** 同一份代码在同一台机器上不同轮次的 p95 落在 8–46 ms，所有基线在同一轮里一起变快
或变慢，说明是机器负载而非代码回归。因此不比较延迟，也不作性能验收。

### 历史评测中落后的两项指标

[BENCHMARK_RESULTS.json](BENCHMARK_RESULTS.json) 记录的同组最佳基线与 TC-SynPPR 差距如下。

- 规则类 Recall@10 比 Dense-Neural-Filtered 低 **16.66 个百分点**。
- 旧词表迁移 Recall@10 比 Static-Graph-PPR-Filtered 低 **2.00 个百分点**。

完整分组、样本和延迟见[历史基准报告](BENCHMARK_RESULTS.md)。

---

## 当前功能边界与后续验证

以下说明 2.2.0 的适用范围。历史试验与逐项状态见[开发及验证状态](DEVELOPMENT_STATUS.md)。

- **检索与模型**：本地词法、时间/关系图、多路混合和可选本地嵌入已实现。默认小型英文编码器不代表全部语言语义性能；可插拔模型、中文路线和公平对照见[本地操作与评测](docs/local-operations.md)。历史基准保留失败项。
- **Agent 适配**：JSON/TOML 配置写入、备份、原子替换、幂等保护；真实客户端版本与协议实测范围见 [MCP 兼容性](docs/mcp-compatibility.md)。生成配置、客户端能解析、协议握手、实际模型调用是四个不同层级，不能混为一谈。正式使用前先 dry-run 和 doctor。
- **MCP / REST / SDK**：stdio、HTTP、REST 数据 API 和 TypeScript/Python SDK 已实现，包含持久化幂等回执；传输失败可能是未知结果，必须重用同一请求键。可选严格修正拒绝过期/缺失前驱，普通替换保留并存冲突的语义。
- **稳定性与数据保护**：在线备份、恢复、保留策略规划、显式归档和可选加密已实现及有测试；全库 SQLite 加密需要对应可选原生驱动。见 [本地操作](docs/local-operations.md) 和 [独立压力验证](docs/benchmarks/operational-recovery-2026-12-27.md)。独立备份不会被本库擦除自动删除；Linux 强杀不是物理断电测试。
- **安全策略**：显式规则路径不依赖排名。预算不足、缺失相关项目/环境/主体信息或不可机械判定的策略必须报告不完整或未知，不是安全证明。
- **外部评测**：已有 LongMemEval、LoCoMo、MemoryAgentBench、HaluMem 等准备与评测流程，原数据须依作者渠道和许可另行取得。合成证据检索不等于真实场景的端到端模型问答，不能把不同口径结果混合。
- **有界重定向补查**：词法路线没有事实命中且最强种子是有明确有效后继的退役术语时，补查已解析终点。不保证解决任意同义词，也不代替真实语义编码器。

跨版本升级和长期运行仍需结合目标项目、语言、模型及硬件独立验证。
---

## 算法

**TC-SynPPR** 是时间-因果个性化 PageRank。转移概率是五因子矩阵：

```
P_ij(q,t) = W_ij(q,t) / Σ_k W_ik(q,t)
W_ij = φ_ij · C_ij · R_ij(q) · T_ij(t) · U_ij
```

φ 是关系类型权重（`CAUSED_BY:1.0`、`SUPPORTS:1.0`、`CONSTRAINED_BY:1.5`、`REPLACED_BY:2.0`）。

提供**高斯消元精确解**作为参考实现，谱收敛给出误差界 `2·(damping·contraction)^k`。

### 消融实验：只有 φ 有可测贡献

`ABLATION_RESULTS.json` 记录十种配置。结论**不是**「每个因子都有用」：

- **φ 有可测贡献**（偏好断言 1/1 对 0/1）
- **C、T、R、U 无可测贡献**，如实记录

原因不是缺陷：置信度、有效期、相关性**已在节点层**生效，再乘进转移矩阵只是把节点自身的质量重加权一遍。
因此 `DEFAULT_CONFIG` 保持 v1 矩阵。

实验过程本身产出三条方法学负结果，写在这里因为它们比结论更有用：

1. 510 条查询语料是**函数图**（出度恒为 1，五个因子精确抵消），无法测权重矩阵
2. 分支语料仍不够——答案共享词表时图根本不运行
3. Recall@10 先于偏好饱和，看不见排序变化

---

## 文档

- [English README](README.md)
- [技术白皮书](WHITEPAPER.md) — 算法、架构与实测结果
- [架构决策记录](docs/decisions/README.md) — 每条决策的取舍、被否决的方案，以及由哪个测试保证它仍然成立
- [向量缓存加密与密钥轮换](docs/local-operations.md#protect-an-existing-vector-cache)
- [CortexDB 路线图](ROADMAP.md)
- [开发及验证状态](DEVELOPMENT_STATUS.md) — 已实测与未实测，逐项标注
- [基准报告](BENCHMARK_RESULTS.md)
- [变更日志](CHANGELOG.md)
- [安全与恢复](SECURITY.md)
- [贡献指南](CONTRIBUTING.md)

## 许可

CortexDB 代码采用 MIT 许可证。随附的嵌入模型采用 Apache-2.0；见[模型归属说明](models/Xenova/all-MiniLM-L6-v2/ATTRIBUTION.md)与[模型许可证](models/Xenova/all-MiniLM-L6-v2/LICENSE)。
