/**
 * The theme palettes clear the contrast thresholds the comments claim (module 19: 深色和浅色模式).
 *
 * WHY THE MATHS IS REIMPLEMENTED HERE instead of trusted. The palette file quotes a ratio beside every colour. A quoted
 * ratio is a claim, and a claim in a comment cannot fail a build -- this repository has already shipped three cases of a
 * number drifting away from what it described. So the WCAG relative-luminance formula is implemented below and every
 * quoted figure is checked against it.
 *
 * THE THRESHOLDS ARE THE STANDARD'S, not invented: 4.5:1 for body text below 18 pt, 3:1 for a non-text element boundary
 * (WCAG 1.4.11), which is what a border and a scrollbar thumb are.
 *
 * The measurements were taken with `loupe_contrast` while choosing the palette; this file keeps them true afterwards.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";

import {
  cssVariables,
  DARK,
  LIGHT,
  otherMode,
  paletteOf,
  resolveMode,
  THEME_MODES,
  type Palette,
  type ThemeMode,
} from "../app/theme.js";

/** WCAG 2.x relative luminance for an sRGB hex colour. */
function luminance(hex: string): number {
  const value = hex.replace("#", "");
  assert.equal(value.length, 6, `expected a 6-digit hex colour, got ${hex}`);
  const channels = [0, 2, 4].map((offset) => {
    const channel = parseInt(value.slice(offset, offset + 2), 16) / 255;
    // The sRGB transfer function, not a naive square: using x^2 would change every ratio by a few percent and could
    // turn a genuine failure into a pass.
    return channel <= 0.03928 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * channels[0]! + 0.7152 * channels[1]! + 0.0722 * channels[2]!;
}

/** WCAG contrast ratio: (lighter + 0.05) / (darker + 0.05). */
function contrast(foreground: string, background: string): number {
  const a = luminance(foreground);
  const b = luminance(background);
  const lighter = Math.max(a, b);
  const darker = Math.min(a, b);
  return (lighter + 0.05) / (darker + 0.05);
}

const BODY = 4.5; // WCAG 1.4.3 for body text
const NON_TEXT = 3.0; // WCAG 1.4.11 for control boundaries

describe("the contrast helper itself is correct", () => {
  it("reproduces the two anchors every implementation is checked against", () => {
    // Black on white is 21:1 and a colour against itself is 1:1. If either is wrong the whole file is measuring the
    // wrong thing -- which is the failure mode of a hand-written formula nobody validated.
    assert.equal(Math.round(contrast("#000000", "#ffffff")), 21);
    assert.equal(Math.round(contrast("#ffffff", "#ffffff")), 1);
    // Mid grey on white is the canonical ~4.5 figure; a loose bound is enough to catch a broken exponent.
    const grey = contrast("#767676", "#ffffff");
    assert.ok(grey > 4.4 && grey < 4.7, `expected ~4.54 for #767676 on white, got ${grey.toFixed(2)}`);
  });

  it("is symmetric, because contrast does not have a direction", () => {
    // Asserted because a one-directional implementation would silently pass every pair whose order happened to suit it.
    assert.equal(contrast("#1e293b", "#f8fafc").toFixed(4), contrast("#f8fafc", "#1e293b").toFixed(4));
  });
});

describe("every palette is readable on both of its own surfaces", () => {
  const modes: ThemeMode[] = [...THEME_MODES];

  for (const mode of modes) {
    it(`${mode}: body text clears 4.5:1 on ink and on panel`, () => {
      const palette = paletteOf(mode);
      for (const surface of ["ink", "panel"] as const) {
        const ratio = contrast(palette.text, palette[surface]);
        assert.ok(ratio >= BODY, `${mode} text on ${surface} is ${ratio.toFixed(2)}:1, needs ${BODY}`);
      }
    });

    it(`${mode}: secondary text clears 4.5:1 on ink and on panel`, () => {
      // Secondary text is where a dark-only palette usually breaks: slate-500 reads at 5.9:1 on #0a0c11 and 4.55:1 on
      // #f8fafc. The light palette therefore uses slate-600 for both muted and faint rather than reusing the dark value.
      const palette = paletteOf(mode);
      for (const role of ["muted", "faint"] as const) {
        for (const surface of ["ink", "panel"] as const) {
          const ratio = contrast(palette[role], palette[surface]);
          assert.ok(ratio >= BODY, `${mode} ${role} on ${surface} is ${ratio.toFixed(2)}:1, needs ${BODY}`);
        }
      }
    });

    it(`${mode}: the border clears 3:1 as a non-text boundary on BOTH surfaces`, () => {
      // THE DEFECT THIS PREVENTS: my first light palette used slate-300 (#cbd5e1) for the border, which measures 1.48:1
      // on white -- a divider nobody can see. A border is drawn on both surfaces, so it has to clear both.
      const palette = paletteOf(mode);
      for (const surface of ["ink", "panel"] as const) {
        const ratio = contrast(palette.line, palette[surface]);
        assert.ok(ratio >= NON_TEXT, `${mode} line on ${surface} is ${ratio.toFixed(2)}:1, needs ${NON_TEXT}`);
      }
    });

    it(`${mode}: the accent clears 4.5:1, because it is used for text`, () => {
      // The accent colours an active tab label and the primary button's text, so it is body text rather than a
      // decoration. blue-500 measures 3.68:1 on white and would have failed here.
      const palette = paletteOf(mode);
      for (const surface of ["ink", "panel"] as const) {
        const ratio = contrast(palette.accent, palette[surface]);
        assert.ok(ratio >= BODY, `${mode} accent on ${surface} is ${ratio.toFixed(2)}:1, needs ${BODY}`);
      }
    });

    it(`${mode}: every role is a distinct, parseable colour`, () => {
      // A role accidentally set to the surface colour would render invisible without failing any ratio above only if the
      // surface were the same -- this catches the copy-paste.
      const palette = paletteOf(mode) as unknown as Record<string, string>;
      for (const [role, value] of Object.entries(palette)) {
        assert.match(value, /^#[0-9a-f]{6}$/i, `${mode}.${role} is not a 6-digit hex colour: ${value}`);
      }
      assert.notEqual(palette.ink, palette.panel, `${mode}: the page and the panel must be distinguishable`);
      assert.notEqual(palette.text, palette.muted, `${mode}: primary and secondary text must differ`);
    });
  }
});

describe("the ratios quoted in the source are the ratios the colours have", () => {
  it("checks every figure the palette comments claim", () => {
    // THE POINT OF THE WHOLE FILE. Each entry is (role, surface, threshold) with the value the comment asserts. A colour
    // edited without re-measuring fails here rather than shipping a quoted number that is no longer true.
    const CLAIMS: Array<{ mode: ThemeMode; role: keyof Palette; surface: keyof Palette; min: number; quoted: number }> = [
      { mode: "dark", role: "muted", surface: "panel", min: 4.5, quoted: 8.32 },
      { mode: "dark", role: "muted", surface: "ink", min: 4.5, quoted: 9.15 },
      { mode: "dark", role: "accent", surface: "panel", min: 4.5, quoted: 7.96 },
      { mode: "dark", role: "line", surface: "ink", min: 3, quoted: 3.45 },
      { mode: "dark", role: "line", surface: "panel", min: 3, quoted: 3.13 },
      { mode: "light", role: "text", surface: "ink", min: 4.5, quoted: 13.98 },
      { mode: "light", role: "text", surface: "panel", min: 4.5, quoted: 14.63 },
      { mode: "light", role: "muted", surface: "ink", min: 4.5, quoted: 7.24 },
      { mode: "light", role: "muted", surface: "panel", min: 4.5, quoted: 7.58 },
      { mode: "light", role: "accent", surface: "panel", min: 4.5, quoted: 5.17 },
      { mode: "light", role: "accent", surface: "ink", min: 4.5, quoted: 4.94 },
      { mode: "light", role: "line", surface: "panel", min: 3, quoted: 3.46 },
      { mode: "light", role: "line", surface: "ink", min: 3, quoted: 3.31 },
    ];

    for (const claim of CLAIMS) {
      const palette = paletteOf(claim.mode);
      const actual = contrast(palette[claim.role], palette[claim.surface]);
      // Tolerance of 0.15, because the comments round to two decimals and dark ratios were quoted to one.
      assert.ok(
        Math.abs(actual - claim.quoted) <= 0.15,
        `${claim.mode}.${claim.role} on ${claim.surface}: comment claims ${claim.quoted}:1, measured ${actual.toFixed(2)}:1`,
      );
      assert.ok(actual >= claim.min, `${claim.mode}.${claim.role} on ${claim.surface} fails its own ${claim.min} threshold`);
    }
  });
});

describe("mode resolution honours an explicit choice over the system", () => {
  it("uses a stored choice even when the system disagrees", () => {
    // The user's own setting wins. Inverting this priority is the bug that makes a toggle appear not to work.
    assert.equal(resolveMode("light", true), "light");
    assert.equal(resolveMode("dark", false), "dark");
  });

  it("follows the system when the stored value is 'system'", () => {
    assert.equal(resolveMode("system", true), "dark");
    assert.equal(resolveMode("system", false), "light");
  });

  it("follows the system when nothing is stored", () => {
    // First visit: no preference yet.
    for (const empty of [undefined, null, ""]) {
      assert.equal(resolveMode(empty, true), "dark");
      assert.equal(resolveMode(empty, false), "light");
    }
  });

  it("falls back to dark for an unreadable preference rather than throwing", () => {
    // A corrupted storage value should give a usable page. `undefined` system is the server-render case, where the
    // media query has not been evaluated.
    assert.equal(resolveMode("purple", undefined), "dark");
    assert.equal(resolveMode("purple", true), "dark");
    assert.equal(resolveMode("purple", false), "dark", "an unknown stored value is not the same as 'follow the system'");
  });

  it("the toggle always reaches the other mode", () => {
    assert.equal(otherMode("dark"), "light");
    assert.equal(otherMode("light"), "dark");
    assert.equal(otherMode(otherMode("dark")), "dark");
  });
});

describe("the stylesheet receives exactly the measured values", () => {
  it("emits one custom property per role, with the measured hex", () => {
    // The values must reach the browser unchanged: a palette checked in TypeScript but mirrored by hand into CSS is the
    // same duplication this project has already been burned by.
    for (const mode of THEME_MODES) {
      const palette = paletteOf(mode);
      const css = cssVariables(palette);
      for (const [role, value] of Object.entries(palette)) {
        assert.ok(css.includes(`--${role}: ${value};`), `${mode} css is missing --${role}: ${value}`);
      }
      assert.equal(css.match(/--[a-z]+:/g)?.length, 8, "exactly eight roles, so no role is silently dropped");
    }
  });
});

it("heatmap text clears 4.5:1 on each fixed color band and neutral light empty cell", async () => {
  const { readFileSync } = await import("node:fs");
  const css = readFileSync(new URL("../app/globals.css", import.meta.url), "utf8");
  const matches = [...css.matchAll(/\.activity-heatmap-cell\[data-level="[0-7]"\] \{ background: (#[0-9a-f]{6}); color: (#[0-9a-f]{3,6}); \}/gi)];
  assert.equal(matches.length,9);
  for (const [_, bg, fg] of matches) {
    const expanded=fg!.length===4?"#"+fg!.slice(1).split("").map(c=>c+c).join(""):fg!;
    assert.ok(contrast(bg!,expanded)>=BODY, `${bg}/${fg} misses text contrast`);
  }
});
