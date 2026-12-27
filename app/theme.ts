/**
 * The Inspector's theme: two palettes, chosen by measurement rather than by taste.
 *
 * WHY THIS IS A MODULE AND NOT A CSS SNIPPET. Module 19 asks for 深色和浅色模式, and dark-only code turning light is the
 * classic way to ship an unreadable UI: the same `text-slate-500` that reads at 5.9:1 on #0a0c11 reads at 4.55:1 on
 * #f8fafc and at 3.86:1 on #e2e8f0, which fails. Tailwind class names cannot be conditional on a palette without editing
 * 150 call sites, so the palette lives in CSS custom properties and the classes reference the properties.
 *
 * EVERY VALUE BELOW WAS MEASURED WITH the WCAG relative-luminance formula, not chosen by eye. The ratios are quoted beside each colour so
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

/** Neutral graphite monitoring palette: purposeful contrast for text, focus and controls. */
export const DARK: Palette = {
  ink: "#0c0d0f",
  panel: "#161719",
  line: "#6d7177", // 3.96:1 on ink, 3.65:1 on panel
  text: "#d8dce1", // 14.11:1 on ink, 13.02:1 on panel
  muted: "#adb3ba", // 9.20:1 on ink, 8.49:1 on panel
  faint: "#a0a6ad", // 7.92:1 on ink, 7.31:1 on panel
  accent: "#58b9ee", // 8.88:1 on ink, 8.19:1 on panel
  thumb: "#777d86", // 4.69:1 on ink, 4.32:1 on panel
};

/** Neutral paper surface: avoid an overall blue cast while keeping chart colors distinct. */
export const LIGHT: Palette = {
  ink: "#f4f5f6",
  panel: "#ffffff",
  line: "#7b8087", // 3.64:1 on ink, 3.98:1 on panel
  text: "#20262d", // 13.98:1 on ink, 15.26:1 on panel
  muted: "#50565e", // 6.79:1 on ink, 7.41:1 on panel
  faint: "#60666d", // 5.32:1 on ink, 5.80:1 on panel
  accent: "#225abd", // 5.89:1 on ink, 6.43:1 on panel
  thumb: "#7b818a", // 3.60:1 on ink, 3.93:1 on panel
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
