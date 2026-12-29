import { expect, test } from "@playwright/test";

test("benchmark distinguishes unavailable and malformed evidence, then reloads the real archived report in a scrollable mobile panel", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/");
  await page.route("**/api/benchmark", route => route.abort());
  await page.getByTestId("workspace-nav-toggle").click();
  await page.getByTestId("tab-benchmark").click();
  const panel = page.getByTestId("benchmark-panel");
  const refresh = panel.getByTestId("benchmark-refresh");
  await expect(panel.getByTestId("benchmark-error")).toBeVisible();
  await expect(panel.getByTestId("benchmark-table")).toHaveCount(0);
  await page.unroute("**/api/benchmark");
  await page.route("**/api/benchmark", route => route.fulfill({
    json: { available: true, systems: [{ name: "synthetic-invalid" }] },
  }), { times: 1 });
  await refresh.click();
  await expect(panel.getByTestId("benchmark-error")).toBeVisible();
  await page.route("**/api/benchmark", route => route.fulfill({
    json: { available: false, message: "No benchmark results recorded yet." },
  }), { times: 1 });
  await refresh.click();
  await expect(panel.getByTestId("benchmark-missing")).toContainText("No benchmark results");
  await expect(panel.getByTestId("benchmark-table")).toHaveCount(0);
  await refresh.click();
  await expect(panel.getByTestId("benchmark-table")).toContainText("TC-SynPPR");
  await expect(panel).toContainText("Archived measurements, not live performance");
  await expect(panel).toContainText("Shared invalidation filters do not establish a single-variable ablation.");
  await expect(panel).toContainText("Labelled stale share %");
  const region = panel.getByRole("region", { name: /System metrics table/ }).first();
  for (const width of [390, 320]) {
    await page.setViewportSize({ width, height: 844 });
    expect(await region.evaluate(element => element.scrollWidth > element.clientWidth)).toBe(true);
    expect(await panel.evaluate(element => element.scrollWidth <= element.clientWidth + 1)).toBe(true);
    expect(await page.locator("main").evaluate(element => element.scrollWidth <= element.clientWidth + 1)).toBe(true);
  }
  await region.focus();
  await expect(region).toBeFocused();
  // Keep the system identity visible while comparing far-right metrics.
  const firstRowHeader = region.getByRole("rowheader").first();
  const startX = await firstRowHeader.evaluate(element => element.getBoundingClientRect().x);
  await region.evaluate(element => { element.scrollLeft = element.scrollWidth; });
  expect(await region.evaluate(element => element.scrollLeft)).toBeGreaterThan(0);
  expect(Math.abs(await firstRowHeader.evaluate(element => element.getBoundingClientRect().x) - startX)).toBeLessThanOrEqual(2);
  await expect(panel.getByRole("region", { name: "Recall by query kind" })).toContainText(/n=\d+/);
});

test("database, model and token panels distinguish failed reads from current or empty data and retry real endpoints", async ({ page }) => {
  await page.goto("/");
  await page.getByTestId("tab-management").click();

  await page.route("**/api/database-status", route => route.abort());
  await page.getByTestId("management-database").click();
  const database = page.getByTestId("database-status-panel");
  await expect(database.getByRole("alert")).toContainText("Could not read database status");
  await expect(database.getByText("Relationships / commits", { exact: true })).toHaveCount(0);
  await page.unroute("**/api/database-status");
  await database.getByRole("button", { name: "Refresh", exact: true }).click();
  await expect(database).toContainText("Schema / journal mode");
  await expect(database).toContainText("Checked at");
  await page.route("**/api/database-status", route => route.fulfill({ json: {} }), { times: 1 });
  await database.getByRole("button", { name: "Refresh", exact: true }).click();
  await expect(database.getByRole("alert")).toBeVisible();
  await expect(database.getByText("Relationships / commits", { exact: true })).toHaveCount(0);

  await page.route("**/api/models", route => route.abort());
  await page.getByTestId("management-models").click();
  const models = page.getByTestId("model-panel");
  await expect(models.getByRole("alert")).toBeVisible();
  await expect(models.getByRole("button", { name: "Refresh status" })).toBeEnabled();
  await page.unroute("**/api/models");
  await models.getByRole("button", { name: "Refresh status" }).click();
  await expect(models.getByTestId("model-status")).toBeVisible();
  await page.route("**/api/models", route => route.fulfill({ json: {} }), { times: 1 });
  await models.getByRole("button", { name: "Refresh status" }).click();
  await expect(models.getByRole("alert")).toBeVisible();
  await expect(models.getByTestId("model-status")).toHaveCount(0);

  await page.route("**/api/token-usage", route => route.abort());
  await page.getByTestId("management-tokens").click();
  const tokens = page.getByTestId("token-usage-panel");
  await expect(tokens.getByRole("alert")).toContainText("Current counts are unknown");
  await expect(tokens.getByText("Completed compilations", { exact: true })).toHaveCount(0);
  await expect(tokens.getByRole("button", { name: "Reset usage" })).toBeDisabled();
  await page.unroute("**/api/token-usage");
  await tokens.getByRole("button", { name: "Refresh usage" }).click();
  await expect(tokens.getByText("Completed compilations", { exact: true })).toBeVisible();
  await expect(tokens.getByRole("alert")).toHaveCount(0);
});


test("failed model change and token reset leave the outcome unknown until refresh", async ({ page }) => {
  await page.goto("/");
  await page.getByTestId("tab-management").click();
  // Synthetic status fixture only; intercept the mutation completely so no
  // model is loaded and no real counters are changed by this failure test.
  await page.route("**/api/models", route => route.request().method() === "POST"
    ? route.fulfill({ status: 503, json: { error: "Synthetic model service outage" } })
    : route.fulfill({ json: { models: [{ model: "synthetic/model", dimensions: 384, dtype: "q8",
      device: "cpu", key: "synthetic/model@q8", available: true }], activeModel: null, busy: false, cached: {} } }));
  await page.getByTestId("management-models").click();
  const models = page.getByTestId("model-panel");
  await models.getByRole("button", { name: "Enable neural model" }).click();
  await expect(models.getByRole("alert")).toContainText("Current model state is unknown");
  await expect(models.getByRole("button", { name: "Enable neural model" })).toHaveCount(0);
  await page.unroute("**/api/models");
  await models.getByRole("button", { name: "Refresh status" }).click();
  await expect(models.getByTestId("model-status")).toBeVisible();

  await page.route("**/api/token-usage", route => route.request().method() === "POST"
    ? route.fulfill({ status: 503, json: { error: "Synthetic usage service outage" } })
    : route.fulfill({ json: { compilations: 1, tokens: 22, budget: 100, omitted: 0, incomplete: 0, estimatedTokens: 22, tokenizerTokens: 0, unclassifiedTokens: 0, byBlock: {} } }));
  await page.getByTestId("management-tokens").click();
  const tokens = page.getByTestId("token-usage-panel");
  await tokens.getByRole("button", { name: "Reset usage", exact: true }).click();
  await tokens.getByRole("button", { name: "Confirm reset usage" }).click();
  await expect(tokens.getByRole("alert")).toContainText("Current counts are unknown");
  await expect(tokens.getByText("Completed compilations", { exact: true })).toHaveCount(0);
  await expect(tokens.getByRole("button", { name: "Reset usage" })).toBeDisabled();
  await page.unroute("**/api/token-usage");
  await tokens.getByRole("button", { name: "Refresh usage" }).click();
  await expect(tokens.getByText("Completed compilations", { exact: true })).toBeVisible();
});


test("token usage reset requires explicit confirmation and supports cancel and Escape without a write", async ({ page }) => {
  await page.goto("/");
  await page.getByTestId("tab-management").click();
  let posts = 0;
  await page.route("**/api/token-usage", route => {
    if (route.request().method() === "POST") {
      posts++;
      return route.fulfill({ status: 204 });
    }
    return route.fulfill({ json: { compilations: posts ? 0 : 1, tokens: posts ? 0 : 22, budget: posts ? 0 : 100, omitted: 0, incomplete: 0, estimatedTokens: posts ? 0 : 22, tokenizerTokens: 0, unclassifiedTokens: 0, byBlock: {} } });
  });
  await page.getByTestId("management-tokens").click();
  const tokens = page.getByTestId("token-usage-panel");
  const reset = tokens.getByRole("button", { name: "Reset usage", exact: true });
  await reset.click();
  await expect(tokens.getByRole("button", { name: "Cancel", exact: true })).toBeFocused();
  await expect(tokens).toContainText("memories and relationships will not be deleted");
  await page.keyboard.press("Escape");
  await expect(reset).toBeFocused();
  expect(posts).toBe(0);
  await reset.click();
  await tokens.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(reset).toBeFocused();
  expect(posts).toBe(0);
  await reset.click();
  await tokens.getByRole("button", { name: "Confirm reset usage" }).click();
  await expect(reset).toBeDisabled();
  await expect.poll(() => posts).toBe(1);
});

test("selected local model stays distinguishable from active model and long identifiers wrap on mobile", async ({ page }) => {
  const long = "owner/" + "long-model-name".repeat(18);
  const active = "synthetic/active@q8";
  await page.setViewportSize({ width: 320, height: 844 });
  await page.goto("/");
  await page.getByTestId("workspace-nav-toggle").click();
  await page.getByTestId("tab-management").click();
  await page.route("**/api/models", route => route.fulfill({ json: {
    models: [
      { model: "synthetic/active", dimensions: 384, dtype: "q8", device: "cpu", key: active, available: true },
      { model: long, dimensions: 768, dtype: "fp32", device: "cpu", key: long, available: false }
    ], activeModel: active, busy: false, cached: { [long]: 5 }
  } }));
  await page.getByTestId("management-models").click();
  const models = page.getByTestId("model-panel");
  await expect(models).toContainText("Selected model (active)");
  await models.getByRole("combobox").selectOption(long);
  await expect(models).toContainText("Selected model (not active)");
  await expect(models).toContainText("Not installed");
  await expect(models).toContainText("Active · " + active);
  await expect(models.getByRole("button", {name:"Switch model"})).toBeDisabled();
  expect(await models.evaluate(element => element.scrollWidth <= element.clientWidth + 1)).toBe(true);
  expect(await page.locator("main").evaluate(element => element.scrollWidth <= element.clientWidth + 1)).toBe(true);
});

test("archived benchmark outcome labels retain readable contrast in both themes", async ({ page }) => {
  await page.goto("/");
  await page.getByTestId("tab-benchmark").click();
  const panel = page.getByTestId("benchmark-panel");
  await expect(panel.getByTestId("benchmark-table")).toBeVisible();
  for (const mode of ["light", "dark"] as const) {
    if (await page.locator("html").getAttribute("data-theme") !== mode) await page.getByTestId("theme-toggle").click();
    await expect(page.locator("html")).toHaveAttribute("data-theme", mode);
    const ratios = await panel.locator(".text-amber-400, .text-emerald-400, .text-rose-400").evaluateAll(elements => {
      const canvas = document.createElement("canvas");
      canvas.width = canvas.height = 1;
      const ctx = canvas.getContext("2d")!;
      const luminance = (color: string) => {
        ctx.clearRect(0, 0, 1, 1); ctx.fillStyle = color; ctx.fillRect(0, 0, 1, 1);
        const rgb = Array.from(ctx.getImageData(0, 0, 1, 1).data.slice(0, 3)).map(v => {
          const c = v / 255;
          return c <= .04045 ? c / 12.92 : ((c + .055) / 1.055) ** 2.4;
        });
        return .2126 * rgb[0] + .7152 * rgb[1] + .0722 * rgb[2];
      };
      return elements.map(el => {
        const style = getComputedStyle(el);
        const ink = luminance(style.color);
        return Math.min(...["--ink", "--panel"].map(token => {
          const bg = luminance(style.getPropertyValue(token).trim());
          return (Math.max(ink, bg) + .05) / (Math.min(ink, bg) + .05);
        }));
      });
    });
    expect(ratios.length).toBeGreaterThan(0);
    expect(Math.min(...ratios)).toBeGreaterThanOrEqual(4.5);
  }
});

test("Intel macOS runtime limitation is explicit in both languages without sending enable requests", async ({page})=>{
  const key="synthetic/model@q8";
  const choices=[{model:"synthetic/model",dimensions:384,dtype:"q8",device:"cpu",available:true,key}];
  let activeModel:string|null=null,runtimeSupported=false, posts:string[]=[];
  await page.route("**/api/models",async route=>{
    if(route.request().method()==="POST"){
      const action=route.request().postDataJSON().action;posts.push(action);
      activeModel=action==="disable"?null:key;
    }
    await route.fulfill({json:{models:choices,activeModel,busy:false,runtimeSupported,cached:{}}});
  });
  await page.goto("/");
  await page.getByTestId("tab-management").click();
  await page.getByTestId("management-models").click();
  const panel=page.getByTestId("model-panel");
  await expect(panel.getByTestId("model-runtime-unavailable")).toContainText("Intel Macs");
  await expect(panel.getByTestId("model-runtime-unavailable")).toContainText("Lexical and graph retrieval");
  await expect(panel.getByTestId("model-status")).toHaveText("Neural retrieval unsupported by this runtime");
  await expect(panel.getByRole("button",{name:"Enable neural model"})).toBeDisabled();
  await expect(panel).not.toContainText("Local model files unavailable");
  expect(posts).toEqual([]);
  await page.getByTestId("locale-toggle").click();
  await expect(panel.getByTestId("model-runtime-unavailable")).toContainText("不支持 Intel Mac");
  await expect(panel.getByTestId("model-status")).toHaveText("当前运行时不支持神经向量检索");
  await expect(panel.getByRole("button",{name:"启用神经模型"})).toBeDisabled();
  expect(posts).toEqual([]);
  // An active status can still be disabled. The fixture does not simulate actual Intel execution.
  activeModel=key;
  await panel.getByRole("button",{name:"刷新状态"}).click();
  await panel.getByRole("button",{name:"停用神经模型"}).click();
  await expect(panel.getByRole("button",{name:"启用神经模型"})).toBeDisabled();
  expect(posts).toEqual(["disable"]);
  // Supported runtime follows the unchanged enable flow.
  runtimeSupported=true;
  await panel.getByRole("button",{name:"刷新状态"}).click();
  await expect(panel.getByTestId("model-runtime-unavailable")).toHaveCount(0);
  await panel.getByRole("button",{name:"启用神经模型"}).click();
  await expect(panel.getByTestId("model-status")).toHaveText("已启用神经模型");
  expect(posts).toEqual(["disable","enable"]);
});
