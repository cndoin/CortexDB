# V2 验证状态

本文件只写实测结果。任何未经独立复跑的结论都标注为未验证；未完成项显式标注 **BLOCKED** 或 **EXPERIMENTAL**，不做降级表述。

## Phase 0 — 基线已冻结

- 发布分支基线 `d061c9e3dddd6d77af0ff8f2e5fa1fcfc3f92f1d`，在独立工作树复跑 261 项自动化测试及 510 条查询。
- 运行环境为 Linux x86-64、Node.js v24.22.3、Intel Xeon Platinum 8573C、进程可用并行度 9。模型为仓库内 `Xenova/all-MiniLM-L6-v2@q8`。
- 数据生成器 `src/benchmark/corpus.ts` SHA-256 为 `50f71f5b71faf47f7dacaa59583623a8997b1eb6787d3991d5aa531bdcb3a97a`。ONNX 模型 SHA-256 为 `afdb6f1a0e45b715d0bb9b11772f032c399babd23bfc31fed1c170afc848bdb1`。
- 复现入口为 `node --import tsx --test tests/*.test.ts` 和 `node --import tsx src/benchmark/cli.ts --suffix .v2-check`。语料固定种子 `0x5eed1234`，含 6,820 条记忆、1,950 条边及 510 个查询，使用 blended seeds 和内存 SQLite。

## Phase 1 — 可靠性增量已验证

代码提交 `361f6f67826b62a607aef7d2eb2202f9d29d6053`，验证工作树 `7062b30d91004a1360142cf90a96ec51f795db4b`。两者 Git tree 相同，均为 `dfd8d15c671efcd3984446d53e1b29e29f980d09`。

| 领域 | 已验证 |
|---|---|
| 并发与崩溃 | 三个独立进程竞争写入同一幂等键只有一次提交。进程在写入中途退出后，没有留下未提交的记忆、FTS 条目、审计或幂等记录 |
| 迁移与标识 | 旧版 V2 数据迁移，未来版本拒绝写入，撤销后旧 ID 仍保留，重复请求返回原始结果 |
| 运维 | SQLite 完整性、外键、FTS 条目结构及审计序列检查，WAL 检查点，在线一致性快照和恢复到新路径 |
| 权限与来源 | 进程级分库、MCP 只读数据库连接、未经确认的写入保留 AI 推断来源、推断规则不进入关键约束块 |
| 测试 | TypeScript 检查、CLI 和 Next.js 构建、271 项自动化测试、17 项浏览器 E2E、数据库维护命令实测 |

## Phase 2 — 时间感知引擎已验证

分支 `next/cortexdb-v2`，自 `ecc6d6d` 起的交付如下。全部为本机实测。

| 模块 | 交付 | 验证方式 |
|---|---|---|
| 02 双时间存储 | `valid_from`/`valid_to`（世界时间）与 `recorded_at`/`invalidated_at`（记录时间）分离；半开区间；`asOf`、`history`、`timeline`、`conflicts`；追溯修正与未来生效 | 28 项 `tests/temporal.test.ts`；迁移在已降级文件上幂等重跑 |
| 04 版本索引 | `memory_redirects` 持久化，路径压缩，循环拒绝，按有效时间定位历史重定向 | 17 项 `tests/redirect.test.ts` |
| 03 TC-SynPPR 2.0 | 五因子传播矩阵 `W = φ·C·R·T·U`；高斯消元精确参考解；谱收缩误差界 `2(dc)^k`；局部 BFS 传播；逐边权重进入矩阵 | 32 项 `tests/synppr2.test.ts`、7 项 `tests/matrix.test.ts`、`scripts/ablation.ts` |
| 06 查询路由 | 确定性意图分类、按意图分配候选路径、节点预算与跳数上限、成本上限降级、guardrail 无条件注入 | 28 项 `tests/router.test.ts` |
| 05 混合检索 | RRF 秩级融合（`k=60`）、确定性查询改写、可解释的无答案判定（覆盖率/间隔/绝对分） | 25 项 `tests/retrieval-mixed.test.ts` |
| 12 冲突治理 | 同一主体同一属性的不可共存断言；否定与数值（含单位换算）单独比对；不做自动合并 | 33 项 `tests/conflict.test.ts` |
| 14 策略层 | `ALLOW`/`DENY`/`REQUIRE_CONFIRMATION`/`UNDECIDED`；作用域匹配；绑定具体动作的确认令牌；与检索解耦 | 28 项 `tests/policy.test.ts` |
| 13 上下文编译 | 预算作用于**整个序列化响应**；证据链；可注入真实 tokenizer 并记录其名称；按声明顺序降级 | 16 项 `tests/compiler-v2.test.ts` |
| 09 记忆类型 | 六种生命周期（WORKING 1h / EPISODIC 7d / SEMANTIC 90d / PROCEDURAL 180d / CONSTRAINT 不衰减 / PORTRAIT 365d）；带类型的 supersession 强制 | 35 项 `tests/memory-types.test.ts` |
| 16 MCP 工具面 | 8 个核心工具 + 3 个维护工具 + 5 个废弃别名（转发而非并存） | 21 项 `tests/mcp-tools.test.ts`、`tests/mcp.test.ts` 走 stdio 传输 |

### 510 条查询对照

| 提交 | Recall@10 | NDCG@10 | 规则 Recall@10 | 已知过期泄漏 | 单次运行 P95 |
|---|---:|---:|---:|---:|---:|
| Phase 0 `d061c9e` | 96.67% | 70.57% | 75.00% | 0% | 40.61 ms |
| Phase 1 `361f6f6` | 96.67% | 70.57% | 75.00% | 0% | 35.58 ms |
| Phase 2 当前 | 96.67% | 70.57% | 75.00% | 0% | 见下文说明 |

Phase 2 的 510 条查询**质量指标逐项不变**：TC-SynPPR Recall@10 96.67%、NDCG@10 70.57%、MRR 0.619；BM25-Filtered 46.08%；Static-Graph-PPR-Filtered 86.27%；Dense-Neural-Filtered 42.75%；两个未过滤基线 43.73% 与 40.00%。跨七个模块（双时间、版本索引、矩阵、路由、冲突、策略、编译、类型）与一次 schema 迁移后仍精确复现，这是本次交付最强的一致性证据。

P95 延迟在同一份代码上多次运行落在 12–35 ms 区间。该数值受机器负载影响，**不作为性能验收**，也不与 Phase 0/1 的 40.61/35.58 ms 直接比较；性能对照需要固定机器与重复采样，本阶段未做。

### 消融实验结果，含负结果

`ABLATION_RESULTS.json` 记录了十种配置。**结论不是"每个因子都有用"**：

- **φ（关系类型）有可测贡献**：在一个 hub 上放一条单位权重的 `CONSTRAINED_BY` 与一条 1.4 倍权重的 `SUPPORTS`，有 φ 时要求排在相似性之前，关掉类型权重后反过来。偏好断言 1/1 对 0/1。
- **C、T、R、U 无可测贡献**，本数据模型下如实记录。原因不是缺陷：置信度、有效期和相关性**已经在节点层**生效（`alpha` 缩放活跃度、`isTrueAt` 硬门槛、种子向量编码查询相关性），再乘进转移矩阵等于把节点自身的质量重加权一遍，而不是在"质量往哪流"上做新决策。
- 因此 `DEFAULT_CONFIG` 保持 v1 矩阵，`FULL_WEIGHTS` 作为可选配置保留；默认开启一个无法证明有益的因子是不诚实的。

这个实验本身也产出了三个关于**评测方法**的负结果，同样记录在案：

1. 510 条查询语料**无法**测量权重矩阵：它的 1,100 条边中每条都是其源节点的唯一出边，行归一化恒为 1.0，五个因子精确抵消。十种配置产生到小数点后两位完全相同的结果。
2. 只有分支语料仍不够：当答案与问题共享词表时，答案由种子向量直接命中，图根本没有运行。
3. Recall@10 在 17 条事实、K=10 时先饱和，看不到因子真正改变的东西——兄弟节点之间的**顺序**。因此场景改为断言有序偏好对。

## 准入与未完成项

- Phase 1 部分完成。精确隐私删除与备份副本生命周期、共享服务细粒度身份授权、物理断电验证仍待完成。旧批量提交的缺失审计明细无法自动补齐，涉及这些历史写入的精确回滚需要旧快照。
- **BLOCKED** 模块 07（Embedding 插件化与量化校验）：仓库内只有 `Xenova/all-MiniLM-L6-v2@q8` 一个模型。多语言模型、GPU 可选路径和向量索引（模块 08 的 ANN/量化/增量倒排）没有可对照的第二份权重，无法验证，也不做无依据的实现。
- **BLOCKED** 模块 08（向量与图索引）：精确检索参考实现存在并通过测试；过滤式 ANN、量化与热冷缓存需要真实规模数据做失效与重建验证，本机不可得。
- **EXPERIMENTAL** 模块 10/11（自动捕获与可验证经验）：候选区、证据与强化可追溯，但去重、有界强化和跨 Agent 复用尚无独立评测数据。
- **EXPERIMENTAL** 混合检索（模块 05）：RRF 融合与无答案判定已单测，但未在 510 条查询上做与单路径的对照实验，因此不声称质量提升。
- **未验证** 模块 15（多 Agent 接入）、17（性能与资源验收）、18（隐私与生命周期）、19（Inspector 新面板）、20 的跨平台 CI。中文本地化、长时间稳定性、完全隔离的权限测试以及目标规模下的性能验收均无结果。
- 两个持续的评测 LOSS 必须保留，不得隐藏：`guardrail Recall@10`（对 Dense-Neural-Filtered，margin −8.33）与 `migration_old_vocab Recall@10`（对 Static-Graph-PPR-Filtered，margin −2.00），以及延迟对比。
