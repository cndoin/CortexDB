import { expect, test } from "@playwright/test";

test("Overview uses current inventory and offers actual destinations while preserving Graph as the default", async ({ page, request }) => {
  const { stats } = await (await request.get("/api/memories")).json();
  await page.goto("/");
  await expect(page.getByTestId("tab-graph")).toHaveAttribute("aria-current", "page");
  await page.getByTestId("workspace-brand").click();
  await expect(page.getByRole("heading", { name: "Memory workspace" })).toBeVisible();
  await expect(page.getByTestId("tab-overview")).toHaveAttribute("aria-current", "page");
  for (const key of ["live", "invalidated", "edges", "commits"]) {
    await expect(page.getByTestId("overview-count-" + key)).toHaveText(String(stats[key]));
  }
  await expect(page.getByTestId("overview-recent-commits")).toBeVisible();
  await page.getByTestId("overview-primary").click();
  await expect(page.getByTestId("query-input")).toBeVisible();
  await expect(page.getByTestId("tab-graph")).toHaveAttribute("aria-current", "page");
});

test("mobile uses discoverable keyboard navigation, not a clipped horizontal tab strip", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 844 });
  await page.goto("/");
  const toggle = page.getByTestId("workspace-nav-toggle");
  await expect(toggle).toContainText("Graph");
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await toggle.focus();
  await page.keyboard.press("Enter");
  await expect(toggle).toHaveAttribute("aria-expanded", "true");
  const nav = page.getByRole("navigation", { name: "Workspace navigation" });
  await expect(nav.getByTestId("tab-management")).toBeVisible();
  expect(await nav.evaluate(element => element.scrollWidth <= element.clientWidth + 1)).toBe(true);
  await nav.getByTestId("tab-timeline").focus();
  await page.keyboard.press("Escape");
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await expect(toggle).toBeFocused();
  await page.keyboard.press("Enter");
  await nav.getByTestId("tab-timeline").focus();
  await page.keyboard.press("Enter");
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await expect(toggle).toBeFocused();
  await expect(toggle).toContainText("Timeline");
  await expect(page.getByTestId("live-list")).toBeVisible();
});

test("workspace language and theme choices survive reload without hydration errors", async ({ page }) => {
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.goto("/");
  await page.getByTestId("workspace-brand").click();
  await page.getByTestId("locale-toggle").click();
  await expect(page.locator("html")).toHaveAttribute("lang", "zh-CN");
  await expect(page.getByRole("heading", { name: "记忆工作台" })).toBeVisible();
  await page.getByTestId("theme-toggle").click();
  const theme = await page.locator("html").getAttribute("data-theme");
  await page.reload();
  await expect(page.locator("html")).toHaveAttribute("lang", "zh-CN");
  await expect(page.locator("html")).toHaveAttribute("data-theme", theme!);
  await page.getByTestId("workspace-brand").click();
  await expect(page.getByRole("heading", { name: "记忆工作台" })).toBeVisible();
  expect(errors).toEqual([]);
});

test("Overview distinguishes an unavailable inventory from an empty one and routes onboarding to import", async ({ page }) => {
  await page.route("**/api/memories", route => route.abort(), { times: 1 });
  await page.goto("/");
  await page.getByTestId("workspace-brand").click();
  await expect(page.getByTestId("overview-panel")).toContainText("Inventory unavailable");
  await expect(page.getByTestId("overview-count-live")).toHaveText("—");
  await page.getByTestId("overview-panel").getByRole("button", { name: "Retry", exact: true }).click();
  await expect(page.getByTestId("overview-count-live")).not.toHaveText("—");

  await page.route("**/api/memories", route => route.fulfill({
    status: 200, contentType: "application/json",
    body: JSON.stringify({ nodes: [], edges: [], stats: { nodes: 0, live: 0, invalidated: 0, edges: 0, commits: 0 } }),
  }), { times: 1 });
  await page.reload();
  await page.getByTestId("workspace-brand").click();
  await expect(page.getByTestId("overview-primary")).toHaveText("Import your first memories");
  await page.getByTestId("overview-primary").click();
  await expect(page.getByTestId("management-portability")).toHaveAttribute("aria-pressed", "true");
});
