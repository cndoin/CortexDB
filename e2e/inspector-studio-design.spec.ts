import { expect, test, type Page } from "@playwright/test";

const workspaces = [
  ["overview", "heatmap-grid"], ["graph", "graph-explorer"], ["context", "compile-query"],
  ["comparison", "Compare retrieval"], ["timeline", "live-list"], ["commits", "commit-list"],
  ["diff", "diff-panel"], ["conflicts", "conflict-scan-status"], ["verify", "verify-input"],
  ["benchmark", "benchmark-table"],
] as const;
const management = [
  ["portability", "portability-panel"], ["policies", "policy-panel"], ["candidates", "Candidate review"],
  ["models", "model-status"], ["tokens", "token-usage-panel"], ["database", "project-activity"],
  ["memory-scope", "memory-preview"],
] as const;

function browserErrors(page: Page) {
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  page.on("console", message => { if (message.type() === "error") errors.push(message.text()); });
  return errors;
}

async function navigate(page: Page, tab: string) {
  const toggle = page.getByTestId("workspace-nav-toggle");
  const collapsible = await toggle.isVisible();
  if (collapsible) {
    await toggle.click();
    await expect(toggle).toHaveAttribute("aria-expanded", "true");
  }
  const target = page.getByTestId("tab-" + tab);
  await target.click();
  await expect(target).toHaveAttribute("aria-current", "page");
  await expect(page.locator('[data-testid^="tab-"][aria-current="page"]')).toHaveCount(1);
  if (collapsible) await expect(toggle).toHaveAttribute("aria-expanded", "false");
}

async function checkSurface(page: Page, name: string, ready: string) {
  const main = page.getByRole("main");
  const panel = ready.includes(" ") ? main.getByRole("heading", { name: ready, exact: true }) : main.getByTestId(ready);
  await expect(panel).toBeVisible();
  await panel.scrollIntoViewIfNeeded();
  await expect(panel).toBeInViewport();
  // A wide graph or heat map may scroll locally. It must never widen the
  // workspace or push the surrounding navigation off the screen.
  const overflow = await page.evaluate(() => {
    const elements = [document.documentElement, ...document.querySelectorAll("body, .ix-brand, .ix-header, .ix-body, .workspace-navigation, main")];
    return elements.filter(element => element.clientWidth && element.scrollWidth > element.clientWidth + 1)
      .map(element => [element.tagName, element.scrollWidth, element.clientWidth]);
  });
  expect(overflow, name).toEqual([]);
}

async function exploreGraph(page: Page) {
  const graph = page.getByTestId("graph-explorer");
  const browse = graph.getByRole("button", { name: "Browse memory relationships" });
  await expect(browse).toHaveAttribute("aria-expanded", "false");
  await browse.click();
  await expect(browse).toHaveAttribute("aria-expanded", "true");
  const detail = graph.getByTestId("graph-detail");
  const edges = detail.getByRole("list", { name: "Relationship list" });
  // A user opening Browse should already see a connected memory in the demo
  // database. Do not supply an ID until the initial relationship is usable.
  await expect(detail.locator("canvas")).toBeVisible();
  const neighbour = edges.getByRole("button").first();
  await expect(neighbour).toBeVisible();
  const startId = await detail.locator(".ix-selected code").innerText();
  const next = await neighbour.innerText();
  await neighbour.click();
  await expect(detail.getByRole("heading")).toHaveText(next);
  await graph.getByRole("button", { name: "Back to previous memory" }).click();
  await expect(detail.locator(".ix-selected code")).toHaveText(startId);
  await graph.getByRole("button", { name: "Forward to next memory" }).click();
  await expect(detail.getByRole("heading")).toHaveText(next);
  await graph.getByRole("textbox", { name: "Memory ID" }).fill("mem_timeout_4");
  await graph.getByRole("button", { name: "Find", exact: true }).click();
  await expect(detail.getByRole("heading")).toContainText("ninety seconds");
  await expect(edges).toContainText("REPLACED_BY");
  await checkSurface(page, "expanded graph", "graph-detail");
  await graph.getByRole("button", { name: "Search memories" }).click();
  await expect(page.getByTestId("query-input")).toBeFocused();
}

async function openStudio(page: Page, language: string, theme: "light" | "dark") {
  await page.locator("a.studio-entry").click();
  await expect(page).toHaveURL(/\/studio$/);
  await expect(studioLanguage(page)).toHaveValue(language);
  await expect(page.locator(".studio")).toHaveAttribute("data-night", String(theme === "dark"));
  await expect(page.locator("html")).toHaveAttribute("lang", language);
}

function studioLanguage(page: Page) {
  // The label itself changes with the locale and lives in a closed menu on mobile.
  return page.locator('select:has(option[value="pt-BR"])');
}

async function showStudioMenu(page: Page) {
  if (!await studioLanguage(page).isVisible()) {
    await page.getByRole("button", { name: /^(?:侧边栏|Sidebar)$/ }).click();
  }
  await expect(studioLanguage(page)).toBeVisible();
}

async function openInspector(page: Page, language: string, theme: "light" | "dark") {
  await page.locator('a[href="/"]').click();
  await expect(page).toHaveURL("/");
  await expect(page.getByTestId("locale-toggle")).toBeEnabled();
  await expect(page.getByTestId("theme-toggle")).toBeEnabled();
  await expect(page.locator("html")).toHaveAttribute("lang", language);
  await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
}

for (const width of [390, 1024, 1440]) {
  test.describe(`Inspector and Studio at ${width}px`, () => {
    const mobile = width === 390;
    test.use({
      viewport: { width, height: mobile ? 844 : 900 }, isMobile: mobile, hasTouch: mobile,
      locale: "en-US", reducedMotion: "reduce", colorScheme: "light",
    });
    for (const theme of ["light", "dark"] as const) {
      test(`all workspace and management panels in ${theme} mode`, async ({ page }) => {
        const errors = browserErrors(page);
        await page.emulateMedia({ colorScheme: theme });
        await page.goto("/");
        await expect(page.getByTestId("theme-toggle")).toBeEnabled();
        await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
        await expect(page.getByTestId("tab-graph")).toHaveAttribute("aria-current", "page");
        await expect(page.locator('[data-testid^="tab-"]')).toHaveCount(workspaces.length + 1);
        for (const [tab, ready] of workspaces) {
          await test.step(tab, async () => {
            await navigate(page, tab);
            await checkSurface(page, tab, ready);
            if (tab === "graph") await exploreGraph(page);
          });
        }
        await navigate(page, "management");
        const nav = page.getByRole("navigation", { name: "Management panels" });
        await expect(nav.getByRole("button")).toHaveCount(management.length);
        for (const [tab, ready] of management) {
          await test.step("management / " + tab, async () => {
            const target = nav.getByTestId("management-" + tab);
            await target.click();
            await expect(target).toHaveAttribute("aria-pressed", "true");
            await expect(nav.getByRole("button", { pressed: true })).toHaveCount(1);
            if (tab === "tokens") await expect(page.getByTestId(ready).locator("dd").first()).toBeVisible();
            await checkSurface(page, tab, ready);
          });
        }
        await expect(page.getByTestId("memory-preview")).toHaveValue(/--target codex --isolated --dry-run/);
        await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
        expect(errors).toEqual([]);
      });
    }

    test("theme and language follow both links and survive reload and a system theme change", async ({ page }) => {
      const errors = browserErrors(page);
      await page.goto("/");
      await page.getByTestId("locale-toggle").click();
      await page.getByTestId("theme-toggle").click();
      await expect(page.locator("html")).toHaveAttribute("lang", "zh-CN");
      await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
      await openStudio(page, "zh-CN", "dark");
      await page.reload();
      await expect(studioLanguage(page)).toHaveValue("zh-CN");
      await expect(page.locator(".studio")).toHaveAttribute("data-night", "true");
      await showStudioMenu(page);
      await studioLanguage(page).selectOption("en");
      await page.getByRole("button", { name: "Light mode", exact: true }).click();
      await expect(page.locator(".studio")).toHaveAttribute("data-night", "false");
      await page.emulateMedia({ colorScheme: "dark" });
      await openInspector(page, "en", "light");
      await page.reload();
      await expect(page.getByTestId("theme-toggle")).toBeEnabled();
      await expect(page.locator("html")).toHaveAttribute("lang", "en");
      await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
      expect(errors).toEqual([]);
    });
  });
}

test("Inspector navigation and graph respect all six additional Studio languages", async ({ page }) => {
  const errors = browserErrors(page);
  await page.emulateMedia({ colorScheme: "light" });
  await page.goto("/");
  await page.getByTestId("locale-toggle").click();
  await openStudio(page, "zh-CN", "light");
  const translated = ["メモリの関連を見る","메모리 관계 탐색","Beziehungen erkunden","Explorer les liens","Explorar relaciones","Explorar relações"];
  for (const [i, language] of ["ja", "ko", "de", "fr", "es", "pt-BR"].entries()) {
    await test.step(language, async () => {
      await studioLanguage(page).selectOption(language);
      await expect(page.locator("html")).toHaveAttribute("lang", language);
      await openInspector(page, language, "light");
      await expect(page.getByTestId("graph-explorer")).toContainText(translated[i]);
      await openStudio(page, language, "light");
    });
  }
  expect(errors).toEqual([]);
});

test("a late graph inventory leaves the user's explicit memory selection in place", async ({ page }) => {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  await page.route("**/api/graph?after=*", async route => {
    await gate;
    await route.continue();
  }, { times: 1 });
  await page.goto("/");
  const graph = page.getByTestId("graph-explorer");
  const lookup = graph.getByRole("textbox", { name: "Memory ID" });
  const detail = graph.getByTestId("graph-detail");
  try {
    const inventory = page.waitForRequest("**/api/graph?after=*");
    await graph.getByRole("button", { name: "Browse memory relationships" }).click();
    await inventory;
    await lookup.fill("mem_timeout_3");
    await lookup.press("Enter");
    await expect(detail.getByRole("heading")).toContainText("two hundred");
  } finally {
    release();
  }
  await expect(graph.getByTestId("graph-inventory").getByRole("list")).toBeVisible();
  await expect(lookup).toHaveValue("mem_timeout_3");
  await expect(detail.getByRole("heading")).toContainText("two hundred");
});

test("collapsed sidebar persists on desktop and leaves mobile navigation usable", async ({ page }) => {
  const desktop = { width: 1440, height: 900 };
  await page.setViewportSize(desktop);
  await page.goto("/");
  const rail = page.getByTestId("rail-toggle");
  await expect(page.getByTestId("locale-toggle")).toBeEnabled();
  await expect(rail).toHaveAttribute("aria-expanded", "true");
  const initialWidth = (await page.getByRole("navigation", { name: "Workspace navigation" }).boundingBox())!.width;
  await rail.click();
  await expect(rail).toHaveAttribute("aria-expanded", "false");
  await page.reload();
  await expect(rail).toHaveAttribute("aria-expanded", "false");
  const navigation = page.getByRole("navigation", { name: "Workspace navigation" });
  await expect.poll(async () => (await navigation.boundingBox())?.width).toBeLessThan(initialWidth);
  await expect(page.getByTestId("tab-management")).toHaveAccessibleName("Management");
  await navigate(page, "management");
  // The active dot in the expanded sidebar must not push the icon sideways
  // after labels disappear.
  await expect.poll(() => page.getByTestId("tab-management").evaluate(button => {
    const box = button.getBoundingClientRect();
    const icon = button.querySelector("svg")!.getBoundingClientRect();
    return Math.abs(box.left + box.width / 2 - icon.left - icon.width / 2);
  })).toBeLessThanOrEqual(1);
  await checkSurface(page, "collapsed sidebar", "portability-panel");
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.getByTestId("workspace-nav-toggle")).toBeVisible();
  await navigate(page, "timeline");
  await checkSurface(page, "mobile timeline", "live-list");
  await page.setViewportSize(desktop);
  await expect(rail).toHaveAttribute("aria-expanded", "false");
  await rail.click();
  await expect(rail).toHaveAttribute("aria-expanded", "true");
  await expect(page.getByTestId("tab-timeline")).toHaveAttribute("aria-current", "page");
});

for (const width of [390, 1440]) {
  test(`timeline and commit filters clear with Escape, the clear button or a tab switch at ${width}px`, async ({ page, request }) => {
    await page.setViewportSize({ width, height: 844 });
    await page.goto("/");
    await navigate(page, "timeline");
    const main = page.getByRole("main");
    const filter = main.getByRole("searchbox");
    const clear = main.getByRole("button", { name: "Clear filter", exact: true });
    const live = page.getByTestId("live-mem_timeout_4");
    const previous = page.getByTestId("dead-mem_timeout_3");
    const edges = page.getByTestId("edge-list");
    await expect(live).toBeVisible();
    await filter.fill("  MEM_TIMEOUT_4 ");
    await expect(live).toBeVisible();
    await expect(previous).toHaveCount(0);
    await expect(edges).toContainText("REPLACED_BY");
    await expect(edges).not.toContainText("mem_guard_friday");
    await filter.press("Escape");
    await expect(filter).toHaveValue("");
    await expect(previous).toBeVisible();
    await filter.fill("TWO HUNDRED");
    await expect(previous).toBeVisible();
    await expect(live).toHaveCount(0);
    await filter.fill("no-such-memory-or-edge");
    await expect(page.getByTestId("live-list")).toContainText("No matching memories.");
    await expect(edges).toContainText("No matching relationships.");
    await clear.click();
    await expect(filter).toBeFocused();
    await expect(live).toBeVisible();
    await filter.fill("replaced_by");
    await expect(edges).toContainText("REPLACED_BY");

    await navigate(page, "commits");
    await expect(filter).toHaveValue("");
    const response = await request.get("/api/commits?limit=40");
    expect(response.ok()).toBe(true);
    const { commits } = await response.json() as { commits: Array<{ id: number; hash: string; message: string; created_at: string }> };
    expect(commits.length).toBeGreaterThan(1);
    const first = commits[0];
    const list = page.getByTestId("commit-list");
    const rows = list.getByRole("listitem");
    const row = page.getByTestId("commit-" + first.id);
    await expect(rows).toHaveCount(commits.length);
    await filter.fill(first.hash.toUpperCase());
    await expect(rows).toHaveCount(1);
    await expect(row).toBeVisible();
    await filter.press("Escape");
    await expect(rows).toHaveCount(commits.length);
    await filter.fill(first.message.trim());
    await expect(row).toBeVisible();
    const displayed = first.created_at.slice(0, 19).replace("T", " ");
    await expect(row).toContainText(displayed);
    await filter.fill(displayed);
    await expect(row).toBeVisible();
    await filter.fill(first.created_at);
    await expect(row).toBeVisible();
    await filter.fill("no-matching-commit");
    await expect(list).toHaveText("No matching commits.");
    await clear.click();
    await expect(filter).toBeFocused();
    await expect(rows).toHaveCount(commits.length);
    await filter.fill(first.hash);
    await navigate(page, "timeline");
    await expect(filter).toHaveValue("");
    await expect(live).toBeVisible();
    await expect(previous).toBeVisible();
  });
}
