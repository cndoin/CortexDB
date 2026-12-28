# Inspector interaction and usability principles

This is a design rationale for the local CortexDB Inspector, not a claim that the product conforms to all accessibility standards. References below inform decisions; the Inspector uses its existing native HTML, React and CSS implementation. No third-party component code was copied or new UI dependency introduced for this pass.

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

### Reproduce the showcase with synthetic data

The activity screenshots use an intentionally simulated workload in a separate fileset, not real user memories, model requests, or production throughput. The script runs the genuine database bulk-write path with a controlled clock and verifies ledger totals and SQLite integrity.

From a source checkout, create a disposable directory, then choose a **new** database path:

```sh
mkdir -p /tmp/cortexdb-showcase
npx tsx scripts/create-inspector-activity-demo.ts /tmp/cortexdb-showcase/activity.db 30
npm run build
node dist/cli.js ui --db /tmp/cortexdb-showcase/activity.db
```

Use a different directory or filename for every run. This script refuses existing files (including dangling links and SQLite sidecars); it does not use your default memory database. A UTC anchor such as `2026-12-27T13:21:16Z` is optional, for comparing ledger events from repeated runs with the same time. The Inspector defaults to seven days and can switch to 30 days, log/linear/fixed scale, and numeric or pure-color cells. All displayed counts are derived from the simulated ledger rather than hardcoded chart values.

### Production Inspector showcase, 2026-12-27

The real local production build was exercised with the deterministic synthetic generator above (30-day ledger with 657 commits and 7,962 recorded operations at the chosen anchor); no user records or external model activity are represented. The images are browser captures of the implemented interface, not design mockups. Seven-day views show their own window totals; the top inventory covers the full database. The production capture context uses Asia/Shanghai to demonstrate the secondary local hour-start label while UTC dates and grouping stay unchanged. [Image checksums](images/inspector-showcase-2026-12-27/SHA256SUMS.txt).

| Preview | Open |
|---|---|
| Graphite dark mode | [Dark, seven days](images/inspector-showcase-2026-12-27/dark.png) |
| Neutral paper light mode | [Light, seven days](images/inspector-showcase-2026-12-27/light.png) |
| Dense activity window | [Thirty days, with daily trends and distribution](images/inspector-showcase-2026-12-27/thirty-days.png) |
| Color-only analytical view | [Numbers hidden, exact details remain accessible](images/inspector-showcase-2026-12-27/color-only.png) |
| Narrow touch view | [390px mobile](images/inspector-showcase-2026-12-27/mobile.png) · [Selected hour and local time](images/inspector-showcase-2026-12-27/mobile-detail.png) |

![Dark Inspector, simulated ledger](images/inspector-showcase-2026-12-27/dark.png)

Computed contrast (Chromium, controlled synthetic all-band fixture) for eight heat colors was at least **5.049:1** in both themes; the worst future hatch stripe was 7.328:1 in light and 8.162:1 in dark. The full accessible names preserve exact counts even if cell text is hidden; keyboard movement, touch-size targets and 320/390px containment were checked. Desktop 30-day horizontal scrolling keeps the first-column labels opaque. The combined production browser suite passed 100/100 at the final timezone-display runtime and corresponding source test snapshot; this does not imply conformance for every accessibility technology or a production load guarantee.

## Production Inspector validation captures, 2026-12-28

The same deterministic synthetic-ledger generator was rerun on baseline commit `0e83b8fe65f7cfd622b75ebab632fbce2c2dade9`, with anchor `2026-12-28T05:59:18.552Z`: **751 actual SQLite commits, 9,303 synthetic record operations**, and `quick_check=ok`. No personal data or real model usage. Chromium 158 rendered the real production build. The 7-day total (232 commits) matched the real API data; 7- and 30-day grids held 168 and 720 cells; a touch selection matched its API cell; the local hour uses Asia/Shanghai. The capture run recorded no page exceptions. This is a demonstration workload, not a production performance benchmark.

| View | Actual screenshot |
|---|---|
| Dark | [7 days](images/inspector-showcase-2026-12-28/dark.png) |
| Light | [7 days](images/inspector-showcase-2026-12-28/light.png) |
| Dense | [30 days](images/inspector-showcase-2026-12-28/thirty-days.png) |
| Colors only | [Hide numbers](images/inspector-showcase-2026-12-28/color-only.png) |
| Touch | [390px overview](images/inspector-showcase-2026-12-28/mobile.png) · [Exact hour details](images/inspector-showcase-2026-12-28/mobile-detail.png) |

[SHA-256 checksums](images/inspector-showcase-2026-12-28/SHA256SUMS.txt) · [Seven refreshed feature screenshots](https://github.com/cndoin/CortexDB/blob/fix/python-response-integrity-20261227/screenshots/README.md). Earlier screenshots are retained in the 2026-12-27 gallery as historical evidence.
