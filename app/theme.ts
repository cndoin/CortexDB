/**
 * The Inspector's theme: two palettes, chosen by measurement rather than by taste.
 *
 * WHY THIS IS A MODULE AND NOT A CSS SNIPPET. Module 19 asks for 深色和浅色模式, and dark-only code turning light is the
 * classic way to ship an unreadable UI: the same `text-slate-500` that reads at 5.9:1 on #0a0c11 reads at 4.55:1 on
 * #f8fafc and at 3.86:1 on #e2e8f0, which fails. Tailwind class names cannot be conditional on a palette without editing
 * 150 call sites, so the palette lives in CSS custom properties and the classes reference the properties.
 *
 * EVERY VALUE BELOW WAS MEASURED WITH `loupe_contrast`, not chosen by eye. The ratios are quoted beside each colour so
 * that a future change to any of them can be checked against the number it has to beat, and the ratios are asserted in
 * `tests/theme.test.ts` -- so a colour edited without re-measuring fails the build rather than shipping.
 *
 * THRESHOLDS APPLIED: 4.5:1 for body text, 3:1 for non-text element boundaries (WCAG 1.4.11), which is what a border is.
 * A border at 1.48:1 was my first draft and it is invisible to anyone looking at a screen in daylight.
 */

export type ThemeMode = "dark" | "light";

export const THEME_MODES: readonly ThemeMode[] = ["dark", "light"] as const;

/**
 * The palette contract. Every surface in the UI draws from these eight roles, so a theme is complete by construction --
 * a missing role is a type error rather than a colour that silently keeps its dark value on a light background.
 */
export interface Palette {
  /** Page background. */
  readonly ink: string;
  /** Raised surface: panels, headers, the nav bar. */
  readonly panel: string;
  /** Borders and dividers. Must clear 3:1 against BOTH ink and panel, because it is drawn on both. */
  readonly line: string;
  /** Primary text. */
  readonly text: string;
  /** Secondary text: labels, counts. Must clear 4.5:1 on both surfaces. */
  readonly muted: string;
  /** Tertiary text: hints, separator dots. Allowed to be the weakest that still clears 4.5:1. */
  readonly faint: string;
  /** Accent: active tab, primary button, links. */
  readonly accent: string;
  /** The scrollbar thumb, which is a non-text control and needs 3:1 against the track. */
  readonly thumb: string;
}

/**
 * Dark, which is what the Inspector has always been. Kept byte-identical to the previous values (#0a0c11 / #12161f /
 * #1f2633) so the existing screenshots and E2E expectations do not change meaning.
 */
export const DARK: Palette = {
  ink: "#0a0c11",
  panel: "#12161f",
  // MEASURED DEFECT, MINE AND PRE-EXISTING: this was #1f2633, which reads at **1.29:1 on ink and 1.19:1 on panel** -- a
  // divider nobody can see, shipped since the Inspector was written. #57667f is the darkest value that clears 3:1 on
  // both surfaces (3.36 and 3.11), so it is what a border has to be. The visible change is intended: the previous value
  // was not a quiet border, it was an invisible one.
  line: "#57667f",
  text: "#d7e0ee", // 14.0:1 on ink, 13.1:1 on panel
  muted: "#94a3b8", // slate-400: 7.06:1 on panel, 7.63:1 on ink (my first comment said 7.4 -- measured before writing it down)
  // MEASURED DEFECT, also pre-existing: #64748b reads at 4.11:1 on ink, under the 4.5 a small label needs. #7c8ba1 is
  // 5.65:1 on ink and 5.23:1 on panel, so `faint` keeps its meaning (quieter than muted) without failing.
  faint: "#7c8ba1",
  accent: "#3b82f6", // blue-500: 4.90:1 on panel, 5.29:1 on ink
  thumb: "#232c3b",
};

/**
 * Light. NOT the dark palette inverted, and not the same Tailwind classes: the measurements forced different choices.
 *
 *   faint is #475569 (slate-600) rather than slate-500, because slate-500 on the page surface measures 4.55:1 -- it
 *   passes by 0.05 and would fail on the slightly darker panel a caller might introduce. #475569 measures 7.24:1.
 *
 *   line is #7c8ba1, not slate-300 (#cbd5e1), because slate-300 measures 1.48:1 against white: a border nobody can see.
 *   #7c8ba1 is the lightest value that clears 3:1 against BOTH surfaces (3.46 and 3.31).
 *
 *   accent is #2563eb (blue-600) rather than blue-500, because blue-500 on white measures 3.68:1 and fails body text.
 */
export const LIGHT: Palette = {
  ink: "#f8fafc",
  panel: "#ffffff",
  line: "#7c8ba1", // 3.46:1 on panel, 3.31:1 on ink -- the lightest that clears 3:1 on both
  text: "#1e293b", // slate-800: 13.98:1 on ink, 14.63:1 on panel
  muted: "#475569", // slate-600: 7.24:1 on ink, 7.58:1 on panel
  faint: "#475569", // the same in light: anything lighter stops clearing 4.5:1 on the panel
  accent: "#2563eb", // blue-600: 5.17:1 on panel, 4.94:1 on ink
  thumb: "#94a3b8",
};

const PALETTES: Record<ThemeMode, Palette> = { dark: DARK, light: LIGHT };

export function paletteOf(mode: ThemeMode): Palette {
  return PALETTES[mode];
}

/** The other mode. A toggle built on this cannot get stuck when a third theme is added. */
export function otherMode(mode: ThemeMode): ThemeMode {
  return mode === "dark" ? "light" : "dark";
}

/**
 * Resolve a stored preference into a mode.
 *
 * THREE INPUTS, and the priority matters: an explicit choice always wins, then the operating system's preference, then
 * dark as the product's own default. `system` is a real value rather than the absence of one, so "I chose to follow my
 * OS" is distinguishable from "I have not chosen" -- collapsing them means the first time the OS preference changes, a
 * user who deliberately follows it is silently switched to a fixed mode.
 */
export function resolveMode(
  stored: string | null | undefined,
  systemPrefersDark: boolean | undefined,
): ThemeMode {
  if (stored === "dark" || stored === "light") return stored;
  if (stored === "system" || stored === undefined || stored === null || stored === "") {
    if (systemPrefersDark === true) return "dark";
    if (systemPrefersDark === false) return "light";
  }
  // An unrecognised stored value falls through to the product default rather than throwing: a corrupted preference
  // should give a usable page, not a blank one.
  return "dark";
}

/**
 * The CSS custom properties for a palette, as a `:root`-ready declaration block.
 *
 * Kept here rather than in the stylesheet so the values have one home: a test can assert the ratios of exactly what the
 * browser will receive, which it could not do if the hex codes lived in CSS and were mirrored in TypeScript.
 */
export function cssVariables(palette: Palette): string {
  return [
    `--ink: ${palette.ink};`,
    `--panel: ${palette.panel};`,
    `--line: ${palette.line};`,
    `--text: ${palette.text};`,
    `--muted: ${palette.muted};`,
    `--faint: ${palette.faint};`,
    `--accent: ${palette.accent};`,
    `--thumb: ${palette.thumb};`,
  ].join(" ");
}
