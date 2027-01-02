# Inspector 2.2.0 · 高级检查器

[Studio](studio.zh-CN.md) · [Quick start](quick-start.md) · [设备迁移](device-migration.md) · [本版验收记录](experiments/release-2.2.0.zh-CN.md)

Open **Inspector** from the Studio sidebar. The command `cortexdb ui --port 4000` starts both views. The printed link opens `/studio`. At the same address, `/` inspects the database selected at startup. Choose **Back to Studio** to return to your conversations.

从 Studio 侧栏选择**高级检查器**。检查器针对本次启动时选定的库。要检查另一份库，启动时显式传入 `--db`、`--target` 或 `--share-group`。切换 Studio 中的空间不会把多个项目合并到图谱中。

![Graph with four directly connected memories](images/inspector/graph-en.png)

## Follow a decision · 追踪一条决定

1. **Start with a connected memory.** The graph prefers a current record with many direct links. If no connected record exists, use **Browse memory relationships** or **Search memories**. No sample edges are added to your library.
2. **Follow a link.** The solid center is the selected memory. Green arrows point in and blue arrows point out. Select a card or the matching number in the list. The arrows above the map move back and forward through visited records.
3. **Check the evidence.** A dashed border means an invalidation or archive flag. A record with neither flag can still be scheduled or expired. Open **Timeline** to check validity.
4. **Find another starting point.** The inventory filter covers the current page of up to 50 records. Use the full ID field to look beyond the page. Each relationship page contains at most 40 edges. Larger groups switch to numbered nodes and a text list.
5. **Use a keyboard.** Press Ctrl or ⌘ with K to jump to a tool. Tab to a connection and press Enter to follow it. Zoom to 150% or 200% and use the arrow keys in the scrollable region. Reset to return to 100%.

![同一份数据库中的中文版图谱](images/inspector/graph-zh.png)

上图中，较早的账单超时设置被新版本替代，旧记录仍可查看。点编号 **1** 或关系列表里的旧记录，就能追到前一版。虚线表示已失效或归档。绿色箭头指向中心，蓝紫色箭头从中心指向其他记忆。点击**检索记忆**可以跳到问题输入框，向下查看排名、种子和历史重定向。

将 ZIP 解压到新目录后，选择 **Try Demo** 打开独立的中文示例。原目录升级会保留原有示例对话。“项目切换”这条决定连接了四条相关记忆。这个例子使用本地合成对话。文档中的账单示例使用另一份独立的测试库。

[深色图谱](images/inspector/graph-dark.png) · [手机图谱](images/inspector/graph-mobile.png) · [检索过程](images/inspector/retrieval-zh.png)

## Workspace and history · 工作台与历史

| View | What to check | 操作提示 |
| --- | --- | --- |
| [Overview · 概览](images/inspector/overview-zh.png) | Inspect database counts and the activity heatmap. | 选择小时查看提交与操作数。热力图按 UTC 汇总。 |
| [Graph · 图谱](images/inspector/graph-zh.png) | Trace direct relationships or retrieve by question. | 展开清单筛选本页，输入完整 ID 可跨页定位。 |
| [Context · 上下文](images/inspector/context-zh.png) | Set a token budget and review included and omitted evidence. | 核对预算、约束和被省略的内容，再复制输出。 |
| [Retrieval · 检索对比](images/inspector/comparison-zh.png) | Run two modes with the same query and reference time. | 比较返回顺序、重合项及实际执行路径。 |
| [Timeline · 时间线](images/inspector/timeline-zh.png) | Filter by ID, text or topic and inspect validity. | 核对当前、已失效、待生效、已过期和归档状态。 |
| [Commits · 提交](images/inspector/commits-zh.png) | Search loaded commits by message, hash or timestamp. | 可粘贴页面显示时间或 ISO 时间。预览回滚影响后再决定。 |
| [Diff · 对比](images/inspector/diff-zh.png) | Compare effective validity at two times. | 版本配对依赖已记录的替代关系。 |
| [Conflicts · 冲突](images/inspector/conflicts-zh.png) | Preview conflicts before changing aliases. | 修改草稿后重新扫描。预览与保存分开。 |
| [Guardrail · 规则检查](images/inspector/verify-zh.png) | Check a proposed command against configured rules. | 只匹配规则，命令不会执行。通过仅代表本次规则检查的结果。 |
| [Benchmark · 基准](images/inspector/benchmark-zh.png) | Read archived measurements and scope. | 当前机器的实际性能需要另行测量。 |

## Management · 管理

![Two named group drafts with one shared member](images/inspector/matrix-zh.png)

The draft above puts MiniMax Code and DeepSeek Harness in `design`, and DeepSeek Harness and Codex in `build`. The two libraries stay separate. Manually configured clients need their own configuration import. Review the plan before applying it. [Member access and verification](agent-group-management.zh-CN.md)

图中是离线草稿。DeepSeek Harness 在两个组中，两个项目各自保存记忆。MiniMax Code 与 Codex 没有因此获得对方项目的访问权。加入共享组也不会自动搬运历史对话。

| Panel | Purpose | 操作提示 |
| --- | --- | --- |
| [Import & export · 导入导出](images/inspector/portability-zh.png) | Work with the selected library and preview imports. | 带密码的跨设备多库迁移请使用 [Studio 迁移](device-migration.md)。 |
| [Policies · 策略](images/inspector/policies-zh.png) | Edit a rule and review its scope. | 停用其他规则会保留正在编辑的草稿。 |
| [Candidate review · 候选审批](images/inspector/candidates-zh.png) | Review pending entries and confirm irreversible actions. | 切换状态，逐条核对候选记忆。 |
| [Models · 模型](images/inspector/models-zh.png) | Check local files, runtime support and active model. | 选择模型后核对是否已启用。 |
| [Token usage · Token 统计](images/inspector/tokens-zh.png) | Review locally compiled context and budgets. | 统计口径是本机编译，外部模型账单以服务商为准。 |
| [Database status · 数据库状态](images/inspector/database-zh.png) | Inspect storage, process and project activity. | 只读库仅查询，停用写入历史采样。 |
| [Agent memory sharing · Agent 记忆互通](images/inspector/sharing-zh.png) | Start private or [draft overlapping groups](images/inspector/matrix-zh.png). | 预览、应用、核对分开执行。手动项目需导入配置。 |

## Appearance and capture · 外观与截图

Studio supports eight languages. Inspector navigation, graph controls and evidence follow that choice. Some specialist tools and diagnostics use English. Switching between English and Chinese in Inspector also updates Studio. Both views share the light and dark theme.

桌面侧栏可折叠。窄屏使用顶部导航，图表和长表格在各自区域滚动。手机图来自 Chromium 的 390 像素视口。

The [Inspector manifest](images/inspector/manifest.json) and [Studio manifest](images/studio/manifest.json) record file dimensions, SHA-256 and package version. For a fresh capture on a development checkout with Playwright Chromium installed, run `npm run build` followed by `node scripts/capture-inspector.mjs`. For Studio use `node scripts/capture-studio.mjs 3334` with a disposable **Try Demo** instance of the same release. Run `node --import tsx scripts/verify-readme.ts` to check both galleries. Keep personal databases and client configuration out of captures.

## Information hierarchy

- Put the user's practical question first: what memory exists, what does it mean, and what can I do next?
- Start with identity, content and current state; provide metrics, relationships and technical identifiers as supporting detail. Distinguish a current fact from a storage inventory flag, stale query results, a planned change and an acknowledged write.
- Distinguish loading, empty database, no matching rows, unavailable data and error. Give the next relevant action where appropriate, such as retry, clear the current-page filter or import. Do not display zero to hide a failed request.
- Keep controls next to the data they affect. If a filter or count covers the currently loaded page only, label that scope; never imply a global result. Do not add expensive full-database calculations just to populate a visual badge.
- Use familiar layouts consistently; avoid requiring SQL or exposing raw JSON just to read a memory. Keep raw information accessible for verification when relevant.
- Match interaction friction to consequence. Read-only navigation should be direct; write or destructive actions should preserve their existing preview, confirmation and error semantics.

## Human factors and acceptance

- Keyboard focus should be visible on ordinary controls, links, disclosure summaries and focusable regions. Use a solid accent outline, not a faint shadow. Check actual browser styles against both themes, and preserve the system's forced-colors highlight.
- On small coarse-pointer viewports, favor 44 CSS-pixel button dimensions and control heights where practical. Do not equate a larger target with complete WCAG conformance. Table cells and inline text links should retain their own appropriate layout.
- Keep text readable, use generous line spacing in prose, let long uninterrupted words wrap, and preserve explicit table/code scrolling.
- Respect reduced-motion preferences; information and busy status should not depend on animation.
- Test with real browser keyboard navigation, 320/390 CSS-pixel mobile-sized viewports, both themes, and relevant empty/error cases. Synthetic browser emulation is not physical-phone or screen-reader testing.

## Reference projects and standards

These are primary project and standards sources reviewed for design patterns, rather than a ranking or an endorsement of each dependency.

| Project | Design pattern used for comparison | Source and license |
|---|---|---|
| Grafana | Overview-to-detail grouping; explain each metric; align interaction friction with risk. | [Dashboard practices](https://grafana.com/docs/grafana/latest/visualizations/dashboards/build-dashboards/best-practices/), [design principles](https://developers.grafana.com/ui/latest/iframe.html?id=docs-overview-design-principles--docs&viewMode=docs), [repository licensing](https://github.com/grafana/grafana/blob/main/LICENSING.md) (default AGPL-3.0-only, documented exceptions); conceptual reference only. |
| PatternFly | Different empty states and recovery actions; toolbar grouping; compact responsive pagination. | [Empty state](https://www.patternfly.org/components/empty-state/design-guidelines/), [toolbar](https://www.patternfly.org/components/toolbar/design-guidelines/), [pagination](https://www.patternfly.org/components/pagination/design-guidelines/), [MIT license](https://github.com/patternfly/patternfly-react/blob/main/LICENSE). |
| shadcn/ui | Keep reusable components consistent; expose filtering, sorting and pagination close to tabular results. | [Project](https://github.com/shadcn-ui/ui), [data-table documentation](https://ui.shadcn.com/docs/components/data-table), MIT repository license. |
| React Aria / React Spectrum | Keyboard and focus management; restore focus when closing an overlay. | [Dialog documentation](https://react-aria.adobe.com/Modal/useDialog.html), [Apache-2.0 repository license](https://github.com/adobe/react-spectrum/blob/main/LICENSE). |
| Datasette | A browsable database with labeled facets and filtered counts; maintain scope and avoid expensive unnecessary facet requests. | [Facets](https://docs.datasette.io/en/latest/facets.html), [Apache-2.0 package declaration](https://github.com/simonw/datasette/blob/main/pyproject.toml). |
| DB Browser for SQLite | Familiar visual table interaction rather than mandatory SQL. | [Project](https://github.com/sqlitebrowser/sqlitebrowser), [MPL-2.0 or GPL-3.0-or-later](https://github.com/sqlitebrowser/sqlitebrowser/blob/master/LICENSE); conceptual reference only. |

[WCAG 2.2](https://www.w3.org/TR/2023/REC-WCAG22-20231005/) informs the baseline, especially keyboard focus visibility, non-text contrast and target sizing. [Minimum target size guidance](https://www.w3.org/WAI/WCAG22/Understanding/target-size-minimum) describes the 24 CSS-pixel AA criterion and spacing exceptions and compares it with the stricter 44 CSS-pixel criterion. This pass selects larger touch controls as a product usability preference; it does not claim every criterion has been audited.

## Activity overview

The heatmap uses the selected database's persisted commit timestamps and ledger operation counts. It shows seven or thirty UTC calendar days (including the present partial day), with one cell per hour. Empty elapsed cells and future hours have different marks; errors replace the grid instead of showing zero counts. This is not search volume, API traffic, or actual model usage, and it includes retained rollback history. Counts include the full in-range ledger, not just the recent list. The read-only endpoint transfers no commit text or memory content. The fixed purple–blue–cyan–green–yellow–orange–red spectrum uses numeric annotations as well as color; no quantile rescaling changes the meaning of a count. The mobile table scrolls inside its labeled focusable region. Daily commit trend and daily ledger operation charts use the very same snapshot; today is a partial UTC day. Neutral charcoal surfaces, minimal decoration and compact metric tiles are inspired by the Grafana dashboard reference, while the underlying DOM and controls remain original and keyboard-accessible.

The hourly chart additionally supports a relative-to-window-peak scale (explicitly labeled) alongside fixed bins, and one keyboard tab stop with arrow navigation and exact selection details; the synthetic display does not convert zero or future hours into activity. The daily commit-size matrix groups actual operation counts per commit, uses a separate fixed legend, and explicitly reconciles invalid timestamps, future-dated entries and entries outside the window. Both snapshots carry their own sample timestamps and can differ if a write occurs between requests. Touch targets enlarge with a coarse pointer while chart scrolling is contained. Daily trends mark the present partial UTC date to avoid treating an unfinished day as a decline.

### Activity color / precision

Hourly cells default to a logarithmic, relative-to-window-peak scale so low activity remains legible beside rare bursts. Linear peak and fixed integer bands remain available. The legend displays the actual inclusive integer ranges, including unused levels; colors never substitute for a count. The optional value toggle hides cell text in both heatmaps without removing the accessible name, exact selection details, and future-hour hatch. The selected hour retains its UTC start as the primary timestamp and optionally shows the same instant in the viewer’s local time zone with its numeric UTC offset, including days that cross midnight or offsets that include minutes. Charts and daily totals remain grouped in UTC. Theme and metric changes update fill and contrast-safe text together. Commit-size distributions intentionally use a stable fixed count scale so the same counts retain the same colors across dates. These charts reflect persisted ledger events, not fabricated service calls or AI token usage.

## Inspect a decision / 追溯决定

Open a memory’s source and validity panel. Compare its original author, effective interval and previous revision. The graph separates ranked evidence from context inclusion. It cannot determine whether a model relied on that context. Return to the conversation where available.

在直接关联中按关系、方向、状态或年份筛选。统计覆盖全部直接关联，列表分批加载。候选排名、是否进入上下文和模型是否采纳是不同问题。对话来源可定位时，从来源面板返回 Studio。更正只对完整正文生效，大库里的冲突条目先按 ID 定位到时间线。右上角的库标签显示当前检查范围。

## Archived evidence

### Production Inspector showcase, 2026-12-27

[Historical measurements and captures](https://github.com/cndoin/CortexDB/blob/v2.0.0/docs/inspector-ux-principles.md#production-inspector-showcase-2026-12-27) belong to the original test revision.

### Production Inspector validation captures, 2026-12-28

[Archived gallery and original checksums](https://github.com/cndoin/CortexDB/blob/v2.0.0/docs/inspector-ux-principles.md#production-inspector-validation-captures-2026-12-28) remain available with the earlier build.
