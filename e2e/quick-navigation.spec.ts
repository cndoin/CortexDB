import { expect, test } from "@playwright/test";

test("quick navigation opens via shortcut, searches bilingual keywords and restores focus", async ({ page }) => {
  await page.goto("/");
  const trigger = page.getByTestId("workspace-quick-nav");
  const dialog = page.getByRole("dialog", { name: "Jump to a page" });
  await trigger.focus();
  await page.keyboard.press("Control+k");
  await expect(dialog).toBeVisible();
  const field = page.getByTestId("workspace-jump-input");
  await expect(field).toBeFocused();
  await field.fill("数据库 状态");
  await expect(page.getByTestId("jump-management-database")).toBeVisible();
  await expect(page.getByTestId("jump-overview")).toHaveCount(0);
  await field.evaluate(el => el.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", isComposing: true, bubbles: true, cancelable: true })));
  await expect(dialog).toBeVisible();
  await field.press("Enter");
  await expect(dialog).not.toBeVisible();
  await expect(page.getByTestId("management-database")).toHaveAttribute("aria-pressed", "true");
  await expect(trigger).toBeFocused();
  await trigger.click();
  await field.fill("no such page xyz");
  await expect(dialog.getByRole("status")).toHaveText("No matching pages. Try another keyword.");
  await field.press("Enter");
  await expect(dialog).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(dialog).not.toBeVisible();
  await expect(trigger).toBeFocused();
});

test("mobile Chinese quick navigation fits viewport and moves by arrows", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 844 });
  await page.goto("/");
  await page.getByTestId("locale-toggle").click();
  const trigger = page.getByTestId("workspace-quick-nav");
  await trigger.click();
  const dialog = page.getByRole("dialog", { name: "打开页面" });
  const field = page.getByTestId("workspace-jump-input");
  await expect(field).toBeFocused();
  expect(await dialog.evaluate(element => {
    const r = element.getBoundingClientRect();
    return r.left >= 0 && r.right <= innerWidth && r.top >= 0 && r.bottom <= innerHeight;
  })).toBe(true);
  await field.fill("rollback");
  const result = page.getByTestId("jump-commits");
  await field.press("ArrowDown");
  await expect(result).toBeFocused();
  await result.press("ArrowUp");
  await expect(field).toBeFocused();
  await field.press("Enter");
  await expect(dialog).not.toBeVisible();
  await expect(page.getByTestId("workspace-nav-toggle")).toContainText("提交");
  await expect(trigger).toBeFocused();
});

test("skip navigation reaches scrollable main and new destinations reset scroll", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("link", { name: "Skip to main content" }).focus();
  await page.keyboard.press("Enter");
  const main = page.locator("#workspace-main");
  await expect(main).toBeFocused();
  await page.getByTestId("workspace-brand").click();
  await main.evaluate(element => { element.scrollTop = 500; });
  await page.getByTestId("tab-timeline").click();
  await expect.poll(() => main.evaluate(element => element.scrollTop)).toBe(0);
});

test("overview keeps total count sourced from inventory separate from unavailable recent history", async ({ page, request }) => {
  const { stats } = await (await request.get("/api/memories")).json();
  await page.route("**/api/commits?limit=40", route => route.abort(), { times: 1 });
  await page.goto("/");
  await page.getByTestId("workspace-brand").click();
  await expect(page.getByTestId("overview-count-commits")).toHaveText(String(stats.commits));
  await expect(page.getByTestId("overview-panel")).toContainText("Commit history unavailable.");
  await page.getByTestId("overview-panel").getByRole("button", { name: "Retry", exact: true }).click();
  await expect(page.getByTestId("overview-recent-commits")).toBeVisible();
});
