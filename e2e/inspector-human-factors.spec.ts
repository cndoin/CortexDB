import { expect, test, type Locator } from "@playwright/test";

async function focusMetrics(control: Locator) {
  await control.focus();
  return control.evaluate(element => {
    const style = getComputedStyle(element);
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 1;
    const context = canvas.getContext("2d")!;
    function luminance(color: string) {
      context.clearRect(0, 0, 1, 1);
      context.fillStyle = color;
      context.fillRect(0, 0, 1, 1);
      const rgba = context.getImageData(0, 0, 1, 1).data;
      if (rgba[3] !== 255) throw new Error("Focus indicator must use an opaque colour");
      const [r, g, b] = Array.from(rgba.slice(0, 3)).map(channel => {
        const value = channel / 255;
        return value <= 0.04045 ? value / 12.92 : Math.pow((value + 0.055) / 1.055, 2.4);
      });
      return 0.2126 * r + 0.7152 * g + 0.0722 * b;
    }
    const indicator = luminance(style.outlineColor);
    const surfaces = [style.getPropertyValue("--ink"), style.getPropertyValue("--panel")].map(value => luminance(value.trim()));
    return {
      width: parseFloat(style.outlineWidth),
      type: style.outlineStyle,
      focusVisible: element.matches(":focus-visible"),
      minimumRatio: Math.min(...surfaces.map(value => (Math.max(value, indicator) + 0.05) / (Math.min(value, indicator) + 0.05))),
    };
  });
}

test("keyboard focus is a solid contrasting outline in both themes on actual Inspector controls", async ({ page }) => {
  for (const mode of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme: mode });
    await page.goto("/");
    await expect(page.getByTestId("theme-toggle")).toBeEnabled();
    if (await page.locator("html").getAttribute("data-theme") !== mode) await page.getByTestId("theme-toggle").click();
    await expect(page.locator("html")).toHaveAttribute("data-theme", mode);
    await page.keyboard.press("Tab");
    for (const control of [page.getByTestId("query-input"), page.getByTestId("run-retrieve")]) {
      const measured = await focusMetrics(control);
      expect(measured.focusVisible).toBe(true);
      expect(measured.type).toBe("solid");
      expect(measured.width).toBeGreaterThanOrEqual(2);
      expect(measured.minimumRatio).toBeGreaterThanOrEqual(3);
    }
    await page.getByTestId("tab-management").click();
    await page.getByTestId("management-portability").click();
    await page.keyboard.press("Tab");
    const download = await focusMetrics(page.getByRole("link", { name: "Download JSON", exact: true }));
    expect(download.focusVisible).toBe(true);
    expect(download.width).toBeGreaterThanOrEqual(2);
    expect(download.minimumRatio).toBeGreaterThanOrEqual(3);
    await page.getByTestId("management-policies").click();
    await page.keyboard.press("Tab");
    const summary = await focusMetrics(page.locator("main summary").first());
    expect(summary.width).toBeGreaterThanOrEqual(2);
    expect(summary.minimumRatio).toBeGreaterThanOrEqual(3);
  }
});

test("small coarse-pointer viewports fit primary controls and page contents without global overflow", async ({ browser, baseURL }) => {
  if (!baseURL) throw new Error("Test requires configured baseURL");
  for (const width of [320, 390]) {
    const context = await browser.newContext({ baseURL, viewport: { width, height: 844 }, hasTouch: true, isMobile: true });
    try {
      const page = await context.newPage();
      await page.goto("/");
      expect(await page.evaluate(() => matchMedia("(pointer: coarse)").matches)).toBe(true);
      expect(await page.evaluate(() => innerWidth)).toBe(width);
      const touchCheck = async (control: Locator) => {
        await expect(control).toBeVisible();
        const size = await control.boundingBox();
        expect(size?.height).toBeGreaterThanOrEqual(44);
        expect(size?.width).toBeGreaterThanOrEqual(44);
      };
      await touchCheck(page.getByTestId("locale-toggle"));
      await touchCheck(page.getByTestId("theme-toggle"));
      await touchCheck(page.getByTestId("run-retrieve"));
      const toggle = page.getByTestId("workspace-nav-toggle");
      for (const destination of ["overview", "graph", "context", "comparison", "timeline", "commits", "diff", "conflicts", "verify", "benchmark", "management"]) {
        await toggle.click();
        const navControl = page.getByTestId("tab-" + destination);
        await touchCheck(navControl);
        await navControl.click();
        await expect(toggle).toHaveAttribute("aria-expanded", "false");
        expect(await page.locator("main").evaluate(element => element.scrollWidth <= element.clientWidth + 1), destination).toBe(true);
      }
      await page.getByTestId("management-portability").click();
      await touchCheck(page.getByRole("link", { name: "Download JSON", exact: true }));
    } finally {
      await context.close();
    }
  }
});

test("reduced motion eliminates long transitions without removing Inspector controls", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.goto("/");
  const control = page.getByTestId("run-retrieve");
  await expect(control).toBeVisible();
  expect(await control.evaluate(element => {
    const durations = getComputedStyle(element).transitionDuration.split(",").map(value => parseFloat(value));
    return Math.max(...durations);
  })).toBeLessThanOrEqual(0.001);
  await control.click();
  await expect(control).toBeVisible();
});

test("guardrail verdict is legible and distinct by text in both themes", async ({ page }) => {
  await page.goto("/");
  await expect(page.getByTestId("theme-toggle")).toBeEnabled();
  await page.getByTestId("tab-verify").click();
  for (const mode of ["light", "dark"] as const) {
    if (await page.locator("html").getAttribute("data-theme") !== mode) await page.getByTestId("theme-toggle").click();
    await expect(page.locator("html")).toHaveAttribute("data-theme", mode);
    for (const [action, expected] of [["git push --force-with-lease origin feature/x", "PASS"], ["chmod 777 /var/www", "WARN"], ["psql -c 'DROP TABLE customers;'", "BLOCKED"]]) {
      await page.getByTestId("verify-input").fill(action);
      await page.getByTestId("verify-run").click();
      const verdict = page.getByTestId("verify-verdict");
      await expect(verdict).toHaveText(expected);
      const result = await verdict.evaluate(el => {
        const style = getComputedStyle(el);
        const ctx = document.createElement("canvas").getContext("2d")!;
        // Convert CSS color values, including the tinted result surface, to sRGB
        // by painting them over the actual theme surface before sampling.
        const color = (css: string, base?: string) => {
          ctx.clearRect(0, 0, 1, 1);
          if (base) { ctx.fillStyle = base; ctx.fillRect(0, 0, 1, 1); }
          ctx.fillStyle = css; ctx.fillRect(0, 0, 1, 1);
          const rgb = Array.from(ctx.getImageData(0, 0, 1, 1).data.slice(0, 3)).map(v => {
            const c = v / 255; return c <= .04045 ? c / 12.92 : ((c + .055) / 1.055) ** 2.4;
          });
          return .2126 * rgb[0] + .7152 * rgb[1] + .0722 * rgb[2];
        };
        const fg = color(style.color);
        const bg = getComputedStyle(el.closest("[data-testid=verify-result]")!).backgroundColor;
        const ratios = ["--ink", "--panel"].map(token => {
          const lum = color(bg, style.getPropertyValue(token).trim());
          return (Math.max(lum, fg) + .05) / (Math.min(lum, fg) + .05);
        });
        return { ratio: Math.min(...ratios), size: parseFloat(style.fontSize) };
      });
      expect(result.ratio).toBeGreaterThanOrEqual(4.5);
      expect(result.size).toBeGreaterThanOrEqual(16);
    }
  }
});
