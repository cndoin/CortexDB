import { expect, test } from "@playwright/test";
import { parseActivityHeatmap } from "../app/lib/activity-heatmap.js";

// Synthetic fixture for precise local-time boundaries; no ledger mutation.
const asOf = "2026-01-01T17:30:00.000Z";
const start = "2025-12-26T00:00:00.000Z";
const cells = Array.from({ length: 168 }, (_, i) => {
  const hour = Date.parse(start) + i * 3_600_000;
  if (hour > Date.parse(asOf)) return null;
  const n = hour === Date.parse("2026-01-01T16:00:00Z") ? 3 : 0;
  return { commits: n, operations: n * 2 };
});
const heatmap = { asOf, start, days: 7 as const, cells, unplaced: 0 };

for (const { zone, label, zeroLabel, futureLabel } of [
  { zone: "Asia/Shanghai", label: "2026-01-02 00:00 UTC+08:00", zeroLabel: "2026-01-02 01:00 UTC+08:00", futureLabel: "2026-01-02 02:00 UTC+08:00" },
  { zone: "Asia/Kolkata", label: "2026-01-01 21:30 UTC+05:30", zeroLabel: "2026-01-01 22:30 UTC+05:30", futureLabel: "2026-01-01 23:30 UTC+05:30" },
  { zone: "UTC", label: null, zeroLabel: null, futureLabel: null },
] as const) {
  test.describe(zone, () => {
    test.use({ timezoneId: zone });
    test("local display supplements the selected UTC start without changing bins or tab stops", async ({ page }) => {
      expect(parseActivityHeatmap(heatmap, 7)).not.toBeNull();
      await page.route("**/api/activity-heatmap?days=7", route => route.fulfill({ json: heatmap }));
      await page.goto("/");
      await page.getByTestId("workspace-brand").click();
      const grid = page.getByTestId("heatmap-grid");
      await expect(grid.locator("tbody td")).toHaveCount(168);
      await expect(grid.locator("tbody tr").last().locator("th")).toHaveText("01-01*");
      const select = page.getByTestId("hour-cell-6-16");
      const zero = page.getByTestId("hour-cell-6-17");
      const future = page.getByTestId("hour-cell-6-18");
      const detail = page.getByTestId("hour-detail");
      const utc = page.getByTestId("hour-detail-utc");
      const local = page.getByTestId("hour-detail-local");
      const assertLocal = async (expected: string | null) => {
        if (expected === null) await expect(local).toHaveCount(0);
        else {
          await expect(local).toHaveText("Local hour start: " + expected);
          expect(await local.evaluate(el => el.tabIndex)).toBe(-1);
        }
      };
      await select.click();
      await expect(utc).toHaveText("2026-01-01 16:00 UTC");
      await assertLocal(label);
      await expect(select).toHaveAccessibleName("2026-01-01 16:00 UTC · 3 commits, 6 ledger operations");
      await expect(page.getByTestId("heatmap-stat-0")).toHaveText("3");
      await expect(grid.locator('button[tabindex="0"]')).toHaveCount(1);
      await select.press("ArrowRight");
      await expect(zero).toBeFocused();
      await expect(utc).toHaveText("2026-01-01 17:00 UTC");
      await assertLocal(zeroLabel);
      await expect(zero).toHaveAccessibleName("2026-01-01 17:00 UTC · 0 commits, 0 ledger operations");
      await expect(detail).toContainText("Commits0");
      await expect(detail).toContainText("Ledger operations0");
      await zero.press("ArrowRight");
      await expect(future).toBeFocused();
      await expect(utc).toHaveText("2026-01-01 18:00 UTC");
      await assertLocal(futureLabel);
      await expect(future).toHaveAccessibleName("2026-01-01 18:00 UTC · Future hour");
      await expect(detail).toContainText("Future");
      await expect(detail).toContainText("Ledger operations—");
      await expect(grid.locator('button[tabindex="0"]')).toHaveCount(1);
      await expect(page.getByTestId("heatmap-stat-0")).toHaveText("3");
      for (const width of [320, 390]) {
        await page.setViewportSize({ width, height: 844 });
        await expect(utc).toBeVisible();
        await assertLocal(futureLabel);
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
        expect(await detail.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
      }
      await page.getByTestId("locale-toggle").click();
      if (futureLabel !== null) await expect(local).toHaveText("本地时区起点：" + futureLabel);
      await expect(utc).toHaveText("2026-01-01 18:00 UTC");
    });
  });
}
