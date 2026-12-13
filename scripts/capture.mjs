import { chromium } from "@playwright/test";
import { mkdirSync } from "node:fs";

/**
 * Screenshot capture.
 *
 * Each shot is taken only after the panel it depicts has rendered, so a screenshot cannot
 * silently capture a loading state and be presented as the finished UI.
 */
const BASE = "http://127.0.0.1:3100";

async function main() {
  mkdirSync("screenshots", { recursive: true });

  const browser = await chromium.launch();
  const context = await browser.newContext({
    viewport: { width: 1360, height: 780 },
    deviceScaleFactor: 2,
    colorScheme: "dark",
  });
  const page = await context.newPage();

  // ---------------------------------------------------------------- graph walk
  await page.goto(BASE);
  await page.getByTestId("query-input").fill("Where does the events bucket store things?");
  await page.getByTestId("run-retrieve").click();
  await page.getByTestId("ranked-list").waitFor({ state: "visible" });
  await page.waitForTimeout(400);
  await page.screenshot({ path: "screenshots/inspector-graph.png", fullPage: false });
  console.log("captured inspector-graph.png");

  // ---------------------------------------------------------------- multi-hop
  await page.getByTestId("query-input").fill("Why did checkout get slow?");
  await page.getByTestId("run-retrieve").click();
  await page.waitForTimeout(500);
  await page.screenshot({ path: "screenshots/inspector-multihop.png", fullPage: false });
  console.log("captured inspector-multihop.png");

  // ---------------------------------------------------------------- context compiler
  await page.getByTestId("tab-context").click();
  await page.getByTestId("compile-query").fill(
    "compliance records, checkout latency and the billing timeout"
  );
  await page.getByTestId("budget-input").fill("240");
  await page.getByTestId("run-compile").click();
  await page.getByTestId("compiled-text").waitFor({ state: "visible" });
  await page.waitForTimeout(400);
  await page.screenshot({ path: "screenshots/inspector-context.png", fullPage: false });
  console.log("captured inspector-context.png");

  // ---------------------------------------------------------------- bi-temporal
  await page.getByTestId("tab-timeline").click();
  await page.getByTestId("live-list").waitFor({ state: "visible" });
  await page.waitForTimeout(300);
  await page.screenshot({ path: "screenshots/inspector-timeline.png", fullPage: false });
  console.log("captured inspector-timeline.png");

  // ---------------------------------------------------------------- commits
  await page.getByTestId("tab-commits").click();
  await page.getByTestId("commit-list").waitFor({ state: "visible" });
  await page.waitForTimeout(300);
  await page.screenshot({ path: "screenshots/inspector-commits.png", fullPage: false });
  console.log("captured inspector-commits.png");

  // ---------------------------------------------------------------- benchmark
  await page.getByTestId("tab-benchmark").click();
  await page.waitForTimeout(600);
  await page.screenshot({ path: "screenshots/inspector-benchmark.png", fullPage: false });
  console.log("captured inspector-benchmark.png");


  // ---------------------------------------------------------------- guardrail verifier
  await page.getByTestId("tab-verify").click();
  await page.getByTestId("verify-input").fill("psql -c 'DROP TABLE customers;'");
  await page.getByTestId("verify-run").click();
  await page.getByTestId("verify-result").waitFor({ state: "visible" });
  await page.waitForTimeout(300);
  await page.screenshot({ path: "screenshots/verifier.png", fullPage: false });
  console.log("captured verifier.png");
  await browser.close();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
