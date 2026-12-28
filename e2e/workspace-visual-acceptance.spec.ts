import { test, expect, type Page } from "@playwright/test";
import { mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

// Optional reporting directory. CI exercises the same views without persisting captures.
const out = process.env.CORTEXDB_UI_GALLERY_DIR
  ? resolve(process.env.CORTEXDB_UI_GALLERY_DIR) : null;
if (out) mkdirSync(out, { recursive: true });

const panels = [
  ["overview", "overview-panel"], ["graph", "graph-explorer"],
  ["context", "compile-query"], ["comparison", null],
  ["timeline", "live-list"], ["commits", "commit-list"],
  ["diff", "diff-panel"], ["conflicts", "conflict-scan-status"],
  ["verify", "verify-input"], ["benchmark", "benchmark-panel"],
  ["management-portability", "portability-panel"], ["management-policies", "policy-panel"],
  ["management-candidates", null], ["management-models", "model-panel"],
  ["management-tokens", "token-usage-panel"], ["management-database", "database-status-panel"],
] as const;

async function exercise(page: Page, id: string) {
  const target = (name: string) => page.getByTestId(name);
  switch (id) {
    case "overview":
      await expect(target("heatmap-grid").locator("tbody td")).toHaveCount(168);
      break;
    case "graph":
      await target("query-input").fill("billing timeout");
      await target("run-retrieve").click();
      await expect(target("ranked-list")).toBeVisible();
      break;
    case "context":
      await target("compile-query").fill("billing timeout");
      await target("run-compile").click();
      await expect(target("compiled-text")).toBeVisible();
      break;
    case "comparison":
      await page.getByRole("textbox", { name: "查询内容" }).fill("billing timeout");
      await page.getByRole("button", { name: "开始对比" }).click();
      await expect(target("retrieval-comparison-result")).toBeVisible();
      break;
    case "diff":
      await target("diff-run").click();
      await expect(target("diff-result")).toBeVisible();
      break;
    case "verify":
      // The verifier evaluates text only. Nothing is executed.
      await target("verify-input").fill("psql -c 'DROP TABLE customers;'");
      await target("verify-run").click();
      await expect(target("verify-verdict")).toHaveText("BLOCKED");
      break;
    case "benchmark":
      await expect(target("benchmark-table")).toBeVisible();
      break;
    case "management-models":
      await expect(target("model-status")).toBeVisible();
      break;
    case "management-candidates":
      await expect(page.getByRole("button", { name: "刷新" })).toBeEnabled();
      break;
  }
}

for (const viewport of [{ width: 1440, height: 1000 }, { width: 390, height: 844 }]) {
  for (const theme of ["light", "dark"] as const) {
    test(`gallery ${viewport.width} ${theme}: all 16 surfaces`, async ({ browser, baseURL }) => {
      test.setTimeout(180_000);
      const mobile = viewport.width === 390;
      const context = await browser.newContext({
        baseURL, viewport, colorScheme: theme, hasTouch: mobile,
        isMobile: mobile, reducedMotion: "reduce",
      });
      const page = await context.newPage();
      const errors: string[] = [], consoleErrors: string[] = [];
      const manifest = [];
      page.on("pageerror", error => errors.push(error.message));
      page.on("console", message => { if (message.type() === "error") consoleErrors.push(message.text()); });

      try {
        await page.goto("/");
        await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
        await page.getByTestId("locale-toggle").click();
        await expect(page.locator("html")).toHaveAttribute("lang", "zh-CN");

        for (const [id, ready] of panels) {
          const management = id.startsWith("management-");
          if (mobile) await page.getByTestId("workspace-nav-toggle").click();
          await page.getByTestId("tab-" + (management ? "management" : id)).click();
          if (management) await page.getByTestId(id).click();

          if (ready) await expect(page.getByTestId(ready)).toBeVisible();
          else if (id === "comparison") {
            await expect(page.getByRole("heading", { name: "检索算法对比" })).toBeVisible();
          } else {
            await expect(page.getByRole("heading", { name: "候选记忆审批" })).toBeVisible();
          }

          await exercise(page, id);
          // Ready selectors above assert real rendered output for asynchronous analytical actions.
          await page.waitForLoadState("networkidle");
          const metrics = await page.evaluate(() => {
            const main = document.querySelector("main")!;
            return {
              documentWidth: document.documentElement.scrollWidth,
              innerWidth, mainScroll: main.scrollWidth, mainWidth: main.clientWidth,
              controls: [...main.querySelectorAll("button,input,select,textarea,a[href],summary")]
                .filter(el => el.getBoundingClientRect().width > 0).length,
            };
          });
          expect(metrics.documentWidth, id).toBeLessThanOrEqual(metrics.innerWidth + 1);
          expect(metrics.mainScroll, id).toBeLessThanOrEqual(metrics.mainWidth + 1);

          const file = `${viewport.width}-${theme}-${id}.png`;
          if (out) {
            const result: Record<string, string> = {
              graph: "ranked-list", context: "compiled-text", comparison: "retrieval-comparison-result",
              diff: "diff-result", verify: "verify-result", benchmark: "benchmark-table",
            };
            if (mobile && result[id]) await page.getByTestId(result[id]).scrollIntoViewIfNeeded();
            await page.screenshot({ path: resolve(out, file), animations: "disabled" });
          }
          manifest.push({ id, file, ...metrics });
        }
        expect(errors).toEqual([]);
        expect(consoleErrors).toEqual([]);
      } finally {
        if (out) writeFileSync(resolve(out, `manifest-${viewport.width}-${theme}.json`),
          JSON.stringify({ manifest, errors, consoleErrors }, null, 2));
        await context.close();
      }
    });
  }
}
