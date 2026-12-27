import { expect, test } from "@playwright/test";

for (const mode of ["light", "dark"] as const) {
  test(`version replacements are distinguishable and readable in ${mode}`, async ({ page }) => {
    await page.emulateMedia({ colorScheme: mode });
    await page.goto("/");
    await page.getByTestId("tab-diff").click();
    // Demo corpus has a genuine replacement four hours before seed time.
    // Comparing against ten hours ago exercises the actual paired fact rows.
    const before = await page.evaluate(() => {
      const date = new Date(Date.now() - 10 * 3600_000);
      return new Date(date.getTime() - date.getTimezoneOffset() * 60_000).toISOString().slice(0,16);
    });
    await page.getByTestId("diff-before").fill(before);
    await page.getByTestId("diff-run").click();
    const previous = page.getByTestId("diff-previous-fact").first();
    const current = page.getByTestId("diff-current-fact").first();
    await expect(previous).toContainText("Previous −");
    await expect(current).toContainText("Current +");
    for (const row of [previous, current]) {
      const measurement = await row.evaluate(el => {
        const style = getComputedStyle(el);
        const ctx = document.createElement("canvas").getContext("2d")!;
        const luminosity = (css: string, base: string) => {
          ctx.clearRect(0,0,1,1);
          ctx.fillStyle = base; ctx.fillRect(0,0,1,1);
          ctx.fillStyle = css; ctx.fillRect(0,0,1,1);
          const [r,g,b] = Array.from(ctx.getImageData(0,0,1,1).data).slice(0,3).map(v => {
            const n = v / 255; return n <= .04045 ? n / 12.92 : ((n + .055) / 1.055) ** 2.4;
          });
          return .2126*r + .7152*g + .0722*b;
        };
        const base = style.getPropertyValue("--panel").trim();
        const a = luminosity(style.color, base);
        const b = luminosity(style.backgroundColor, base);
        return { ratio: (Math.max(a,b)+.05)/(Math.min(a,b)+.05), size: parseFloat(style.fontSize) };
      });
      expect(measurement.ratio).toBeGreaterThanOrEqual(4.5);
      expect(measurement.size).toBeGreaterThanOrEqual(14);
    }
  });
}
