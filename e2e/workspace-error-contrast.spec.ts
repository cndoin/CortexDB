import { expect, test } from "@playwright/test";

test("the actual error banner remains readable in both themes and announces a recoverable error", async ({ page }) => {
  await page.emulateMedia({ colorScheme: "light" });
  await page.goto("/");
  await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
  await page.route("**/api/retrieve", route => route.abort(), { times: 1 });
  await page.getByTestId("run-retrieve").click();
  const banner = page.getByTestId("error-banner");
  await expect(banner).toBeVisible();
  await expect(banner).toHaveAttribute("role", "alert");

  const measuredRatio = () => banner.evaluate(element => {
    const style = getComputedStyle(element);
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 1;
    const context = canvas.getContext("2d");
    if (!context) throw new Error("Cannot measure browser colours");
    const readColor = (color: string) => {
      if (!CSS.supports("color", color)) throw new Error("Unsupported computed colour");
      context.clearRect(0, 0, 1, 1);
      context.fillStyle = color;
      context.fillRect(0, 0, 1, 1);
      const [r, g, b, alpha] = context.getImageData(0, 0, 1, 1).data;
      if (alpha !== 255) throw new Error("Banner colour must be opaque for this measurement");
      return [r, g, b];
    };
    const luminance = (rgb: number[]) => {
      const [r, g, b] = rgb.map(channel => {
        const s = channel / 255;
        return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
      });
      return 0.2126 * r + 0.7152 * g + 0.0722 * b;
    };
    const a = luminance(readColor(style.color));
    const b = luminance(readColor(style.backgroundColor));
    return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
  });

  expect(await measuredRatio()).toBeGreaterThanOrEqual(4.5);
  await page.getByTestId("theme-toggle").click();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  expect(await measuredRatio()).toBeGreaterThanOrEqual(4.5);
  await page.getByTestId("locale-toggle").click();
  await expect(banner.getByRole("button", { name: "关闭", exact: true })).toBeVisible();
  await banner.getByRole("button", { name: "关闭", exact: true }).click();
  await expect(banner).toHaveCount(0);
});
