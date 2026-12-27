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
