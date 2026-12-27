import { expect, test, type Locator } from "@playwright/test";
import { parseActivityHeatmap } from "../app/lib/activity-heatmap.js";
import { ACTIVITY_BANDS, parseActivityDistribution } from "../app/lib/activity-distribution.js";

// Deliberately SYNTHETIC test fixture. Never writes a ledger, never reports
// these values as the user's activity. Every positive commit has one operation.
const asOf = "2026-01-07T12:23:00.000Z";
const start = "2026-01-01T00:00:00.000Z";
const counts = [0, 1, 2, 3, 5, 7, 9, 137];
const total = counts.reduce((sum, n) => sum + n, 0);
const cells = Array.from({ length: 168 }, (_, i) => {
  const n = counts[i] ?? 0;
  return Date.parse(start) + i * 3_600_000 > Date.parse(asOf) ? null : { commits: n, operations: n };
});
const heatmap = { asOf, start, days: 7 as const, cells, unplaced: 0 };
const columns = Array.from({ length: 7 }, (_, i) => ({
  day: new Date(Date.parse(start) + i * 86_400_000).toISOString().slice(0, 10),
  partial: i === 6,
}));
const distribution = {
  asOf, start, days: 7 as const, columns,
  rows: ACTIVITY_BANDS.map(band => ({
    ...band,
    cells: columns.map((_, day) => {
      const n = band.min === 1 && day === 0 ? total : 0;
      return { commits: n, operations: n };
    }),
  })),
  totals: { commits: total, operations: total },
  excluded: { beforeWindow: 0, future: 0, malformed: 0 },
  ledgerCommits: total,
};

/** Sample actual computed browser foreground vs each opaque background.
 * Future cells use a repeating hard-stop hatch, so BOTH painted stripes
 * must satisfy AA, not merely a transparent backgroundColor property.
 */
async function measureContrast(cell: Locator) {
  return cell.evaluate(el => {
    const style = getComputedStyle(el);
    const context = document.createElement("canvas").getContext("2d")!;
    const pixel = (color: string) => {
      context.clearRect(0, 0, 1, 1);
      context.fillStyle = "#ff00ff";
      context.fillStyle = color;
      context.fillRect(0, 0, 1, 1);
      return [...context.getImageData(0, 0, 1, 1).data];
    };
    const luminance = (rgba: number[]) => {
      const [r, g, b] = rgba.slice(0, 3).map(v => {
        const c = v / 255;
        return c <= .04045 ? c / 12.92 : ((c + .055) / 1.055) ** 2.4;
      });
      return .2126 * r + .7152 * g + .0722 * b;
    };
    const fg = pixel(style.color);
    const gradient = style.backgroundImage;
    // These CSS solid colors are computed to rgb()/rgba(). Fail if a future
    // stylesheet changes the hatch shape and its backgrounds cannot be measured.
    const stops = gradient === "none" ? [style.backgroundColor] :
      [...new Set(gradient.match(/rgba?\([^)]*\)/g) ?? [])];
    const backgrounds = stops.map(pixel);
    const foregroundLum = luminance(fg);
    const ratios = backgrounds.map(bg => {
      const backgroundLum = luminance(bg);
      return (Math.max(foregroundLum, backgroundLum) + .05) / (Math.min(foregroundLum, backgroundLum) + .05);
    });
    return {
      foreground: style.color, background: gradient === "none" ? style.backgroundColor : gradient,
      ratios, opaque: fg[3] === 255 && backgrounds.every(bg => bg[3] === 255),
      futureHatch: gradient.startsWith("repeating-linear-gradient("),
    };
  });
}

for (const theme of ["light", "dark"] as const) {
  test(`synthetic all-band heatmap color, names, keyboard and narrow screen AA in ${theme}`, async ({ page }, testInfo) => {
    expect(parseActivityHeatmap(heatmap, 7)).not.toBeNull();
    expect(parseActivityDistribution(distribution, 7)).not.toBeNull();
    const errors: string[] = [];
    page.on("pageerror", error => errors.push(error.message));
    await page.route("**/api/activity-heatmap?days=7", route => route.fulfill({ json: heatmap }));
    await page.route("**/api/activity-distribution?days=7", route => route.fulfill({ json: distribution }));
    await page.emulateMedia({ colorScheme: theme, reducedMotion: "reduce" });
    await page.goto("/");
    await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
    await page.getByTestId("workspace-brand").click();
    const grid = page.getByTestId("heatmap-grid");
    await expect(grid.locator("tbody td")).toHaveCount(168);
    await page.getByTestId("heatmap-scale").selectOption("fixed");
    await expect(page.getByTestId("activity-distribution-grid")).toBeVisible();
    const results: { level: string; ratio: number; foreground: string; background: string }[] = [];
    const levelCells = [];
    for (let level = 0; level < 8; level++) {
      const cell = page.getByTestId(`hour-cell-0-${level}`);
      await expect(cell).toHaveAttribute("data-level", String(level));
      await expect(cell).toHaveAccessibleName(new RegExp(`2026-01-01 0${level}:00 UTC · ${counts[level]} commits, ${counts[level]} ledger operations`));
      const measured = await measureContrast(cell);
      expect(measured.opaque).toBe(true);
      expect(measured.ratios).toHaveLength(1);
      expect(measured.ratios[0], `${theme} heat level ${level}`).toBeGreaterThanOrEqual(4.5);
      results.push({ level: String(level), ratio: measured.ratios[0], foreground: measured.foreground, background: measured.background });
      levelCells.push(cell);
    }
    const future = page.getByTestId("hour-cell-6-13");
    await expect(future).toHaveAttribute("data-level", "future");
    await expect(future).toHaveAccessibleName("2026-01-07 13:00 UTC · Future hour");
    const hatch = await measureContrast(future);
    expect(hatch.futureHatch).toBe(true);
    expect(hatch.opaque).toBe(true);
    expect(hatch.ratios).toHaveLength(2);
    hatch.ratios.forEach(ratio => expect(ratio, `${theme} future hatch stripe`).toBeGreaterThanOrEqual(4.5));
    results.push({ level: "future/worst stripe", ratio: Math.min(...hatch.ratios), foreground: hatch.foreground, background: hatch.background });
    await testInfo.attach("synthetic-computed-AA-" + theme, { body: JSON.stringify(results, null, 2), contentType: "application/json" });
    console.log("synthetic contrast", theme, results.map(({level,ratio}) => `${level}=${ratio.toFixed(3)}`).join(" "));

    const names = await Promise.all([...levelCells, future].map(cell => cell.getAttribute("aria-label")));
    await expect(levelCells[7]).toHaveText("99+");
    await page.getByTestId("heatmap-values").click();
    await expect(levelCells[7]).toHaveText("");
    await expect(levelCells[0]).toHaveText("·");
    await expect(future).toHaveText("–");
    for (const [i, cell] of [...levelCells, future].entries()) {
      expect(names[i]).toBeTruthy();
      await expect(cell).toHaveAccessibleName(names[i]!);
    }

    for (const width of [320, 390]) {
      await page.setViewportSize({ width, height: 844 });
      const region = page.getByRole("region", { name: "UTC date and hour grid, horizontally scrollable" });
      await expect(region).toBeVisible();
      expect(await region.evaluate(el => el.scrollWidth > el.clientWidth)).toBe(true);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
      // The sticky distribution labels must actually cover the columns sliding
      // underneath. A translucent generic panel tint is not a valid overlay.
      const distributionRegion = page.getByRole("region", { name: "Commit size distribution, horizontally scrollable" });
      const distGrid = page.getByTestId("activity-distribution-grid");
      const corner = distGrid.locator("thead th:first-child");
      const rowLabel = distGrid.locator("tbody tr:first-child th:first-child");
      expect(await distributionRegion.evaluate(el => el.scrollWidth > el.clientWidth)).toBe(true);
      await distributionRegion.evaluate(el => { el.scrollLeft = el.scrollWidth - el.clientWidth; });
      await expect.poll(() => distributionRegion.evaluate(el => el.scrollLeft)).toBeGreaterThan(0);
      await expect(corner).toHaveText("Ops/commit");
      await expect(rowLabel).toHaveText("0");
      for (const sticky of [corner, rowLabel]) {
        const bounds = await sticky.evaluate(el => {
          const region = el.closest('[role="region"]')!;
          return { offset: el.getBoundingClientRect().left - region.getBoundingClientRect().left,
            position: getComputedStyle(el).position };
        });
        expect(bounds.position).toBe("sticky");
        expect(bounds.offset).toBeGreaterThanOrEqual(-1);
        expect(bounds.offset).toBeLessThanOrEqual(5);
        const measured = await measureContrast(sticky);
        expect(measured.opaque).toBe(true);
        expect(measured.ratios).toHaveLength(1);
        expect(measured.ratios[0]).toBeGreaterThanOrEqual(4.5);
      }
      const first = levelCells[1];
      await first.focus();
      await expect(first).toBeFocused();
      await first.press("ArrowRight");
      await expect(levelCells[2]).toBeFocused();
      await expect(levelCells[2]).toHaveAttribute("aria-pressed", "true");
      await expect(grid.locator('button[tabindex="0"]')).toHaveCount(1);
      await levelCells[2].press("End");
      const end = page.getByTestId("hour-cell-0-23");
      await expect(end).toBeFocused();
      await expect(page.getByTestId("hour-detail")).toContainText("2026-01-01 23:00 UTC");
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
    }
    await page.getByTestId("heatmap-values").click();
    await expect(levelCells[7]).toHaveText("99+");
    expect(errors).toEqual([]);
  });
}

test("synthetic 30-day distribution on a desktop keeps opaque row labels over scrolled columns", async ({ page }) => {
  // Additional legal synthetic 30-day shape, aligned to the same as-of UTC
  // date and carrying the same known one-operation-per-commit ledger totals.
  const days = 30;
  const longStart = new Date(Date.parse("2026-01-07T00:00:00.000Z") - 29 * 86_400_000).toISOString();
  const longColumns = Array.from({ length: days }, (_, i) => ({
    day: new Date(Date.parse(longStart) + i * 86_400_000).toISOString().slice(0, 10), partial: i === days - 1,
  }));
  const longCells = Array.from({ length: days * 24 }, (_, i) => {
    const n = counts[i] ?? 0;
    return Date.parse(longStart) + i * 3_600_000 > Date.parse(asOf) ? null : { commits: n, operations: n };
  });
  const longHeatmap = { ...heatmap, start: longStart, days, cells: longCells };
  const longDistribution = { ...distribution, start: longStart, days, columns: longColumns,
    rows: ACTIVITY_BANDS.map(band => ({ ...band, cells: longColumns.map((_, day) => {
      const n = band.min === 1 && day === 0 ? total : 0;
      return { commits: n, operations: n };
    }) })),
  };
  expect(parseActivityHeatmap(longHeatmap, 30)).not.toBeNull();
  expect(parseActivityDistribution(longDistribution, 30)).not.toBeNull();
  await page.route("**/api/activity-heatmap?days=7", route => route.fulfill({ json: heatmap }));
  await page.route("**/api/activity-distribution?days=7", route => route.fulfill({ json: distribution }));
  await page.route("**/api/activity-heatmap?days=30", route => route.fulfill({ json: longHeatmap }));
  await page.route("**/api/activity-distribution?days=30", route => route.fulfill({ json: longDistribution }));
  await page.setViewportSize({ width: 1600, height: 1000 });
  await page.emulateMedia({ colorScheme: "light", reducedMotion: "reduce" });
  await page.goto("/");
  await page.getByTestId("workspace-brand").click();
  await page.getByTestId("heatmap-range").selectOption("30");
  const distGrid = page.getByTestId("activity-distribution-grid");
  await expect(distGrid.locator("thead th")).toHaveCount(31);
  const region = page.getByRole("region", { name: "Commit size distribution, horizontally scrollable" });
  expect(await region.evaluate(el => el.scrollWidth > el.clientWidth)).toBe(true);
  const corner = distGrid.locator("thead th:first-child");
  await region.evaluate(el => { el.scrollLeft = el.scrollWidth - el.clientWidth; });
  for (const sticky of [corner, distGrid.locator("tbody tr:nth-child(2) th:first-child")]) {
    const geometry = await sticky.evaluate(el => {
      const view = el.closest('[role="region"]')!;
      return { offset: el.getBoundingClientRect().left - view.getBoundingClientRect().left,
        scroll: view.scrollLeft, position: getComputedStyle(el).position };
    });
    expect(geometry.position).toBe("sticky");
    expect(geometry.scroll).toBeGreaterThan(0);
    expect(geometry.offset).toBeGreaterThanOrEqual(-1);
    expect(geometry.offset).toBeLessThanOrEqual(5);
    const measured = await measureContrast(sticky);
    expect(measured.opaque).toBe(true);
    expect(measured.ratios[0]).toBeGreaterThanOrEqual(4.5);
  }
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
});
