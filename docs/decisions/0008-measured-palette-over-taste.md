# ADR-0008: The Inspector palette is measured, not chosen

**Status:** accepted

## Context

Module 19 asks for 深色和浅色模式 (dark and light modes). The Inspector had neither: it was hard dark, and it used Tailwind's
slate scale directly in 135 class names. That is not a themeable design — the same `text-slate-500` measures 5.9:1 against
`#0a0c11` and 4.55:1 against `#f8fafc`, so **one class name cannot serve both surfaces**. Adding a light mode on top of
those classes would have produced a pale page with grey text that passes nothing.

The second problem is that colour choice is usually made by looking at it. Looking is unreliable: a border that reads fine
on a bright monitor is invisible on a dim one, and nobody notices a 4.1:1 label until it is printed.

## Decision

Colours live in a TypeScript module (`app/theme.ts`) as named roles, are emitted as CSS custom properties, and the class
names were migrated to semantic tokens (`text`, `muted`, `faint`, `line`) so the four visual levels the slate scale carried
are preserved rather than flattened. The palette switches with one `data-theme` attribute on `<html>`, dark as the default
and light as an override — a page painted before its preference is read must look like the product, not like a mistake.

**Every pair is measured, and the measurements are asserted.** `tests/theme.test.ts` re-derives each ratio from the WCAG
relative-luminance formula, so a colour edited without re-measuring fails the build. Thresholds: 4.5:1 for body text, 3:1
for a non-text boundary (WCAG 1.4.11) — which is what a border is.

## Consequences

**Makes easy:** adding a third theme is a table of eight values plus its measurements; a reviewer can check a colour claim
instead of trusting it.

**Makes hard:** a colour cannot be tweaked for aesthetic reasons without the numbers moving, which is the point.

**What this found, which is the real justification for the record.** Writing the test exposed three defects in the dark
theme that had shipped with the Inspector since it was written:

| Element | Old | Measured | Now |
|---|---|---|---|
| border `--line` | `#1f2633` | **1.29:1** on ink, **1.19:1** on panel — an invisible divider | `#57667f` (3.36 / 3.11) |
| `faint` label | `#64748b` | **4.11:1** on ink, under the 4.5 a small label needs | `#7c8ba1` (5.65) |
| my own comment | — | claimed 7.4:1 for `muted`; measured **7.06:1** | corrected |

**Checked by:** `tests/theme.test.ts` (19 tests: every role pair in both palettes, the resolver, and the CSS emitter) and the
E2E case that flips the toggle and compares the **computed** colours, in both directions, at or above 4.5:1.

## Rejected alternatives

**Keep the slate classes and add `dark:` variants.** Doubles every class list, and the light values would still have been
chosen by eye. It also leaves the levels implicit in whichever shade was typed.

**Inline styles on `<body>`.** Works for one surface and does not reach the scrollbars, the form controls or
`color-scheme`, which is why `color-scheme` is set per theme: without it a light page keeps dark scrollbars.

**A CSS framework's theme tokens (`@theme` with a media query).** The `prefers-color-scheme` query removes the ability to
override, and a manual toggle is a requirement. Hence the attribute plus an explicit preference.

## A measured caveat about the toggle

Wiring the toggle took four attempts and each failure is recorded in the code: two effects raced (a `MutationObserver`
showed `dark → light → dark` on one click), a `useRef` latch did not survive a remount because a new instance gets a fresh
ref, and one lazy initialiser fixed it structurally. Then the *test* was wrong three times, and its third self-inflicted bug
hid a real one: a regex written through a shell heredoc arrived as `/\\d+/` and matched no digits, so both luminances were
zero and every ratio was 1.0. The theme was correct; the measurement of it was not. That is why this record's numbers come
from `tests/theme.test.ts`, which is TypeScript, and not from an ad-hoc shell probe.
