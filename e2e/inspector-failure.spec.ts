import { expect, test } from "@playwright/test";

test("Guardrail does not keep an old PASS after the action or scope changes or the next verification fails", async ({ page }) => {
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.goto("/");
  await page.getByTestId("tab-verify").click();
  const input = page.getByTestId("verify-input");
  const run = page.getByTestId("verify-run");
  const verdict = page.getByTestId("verify-verdict");
  await input.fill("git push --force-with-lease origin feature/x");
  await run.click();
  await expect(verdict).toHaveText("PASS");
  await page.getByText("Verification scope", { exact: true }).click();
  await page.getByLabel("Project", { exact: true }).fill("synthetic-scope");
  await expect(verdict).toHaveCount(0);
  await run.click();
  await expect(verdict).toHaveText("PASS");
  await page.route("**/api/verify", route => route.abort(), { times: 1 });
  // These are strings passed to the deterministic verifier, never executed.
  await input.fill("psql -c 'DROP TABLE synthetic_test;'");
  await expect(verdict).toHaveCount(0);
  await run.click();
  await expect(page.getByTestId("error-banner")).toContainText("No current verdict");
  await expect(verdict).toHaveCount(0);
  await expect(run).toBeEnabled();
  await run.click();
  await expect(verdict).toHaveText("BLOCKED");
  await expect(page.getByTestId("error-banner")).toHaveCount(0);
  expect(errors).toEqual([]);
});

test("failed version comparison does not retain a previous range result", async ({ page }) => {
  await page.goto("/");
  await page.getByTestId("tab-diff").click();
  const run = page.getByTestId("diff-run");
  await run.click();
  await expect(page.getByTestId("diff-result")).toBeVisible();
  await page.route("**/api/diff?*", route => route.abort(), { times: 1 });
  await run.click();
  await expect(page.getByTestId("error-banner")).toBeVisible();
  await expect(page.getByTestId("diff-result")).toHaveCount(0);
  await expect(run).toBeEnabled();
  await run.click();
  await expect(page.getByTestId("diff-result")).toBeVisible();
  await expect(page.getByTestId("error-banner")).toHaveCount(0);
});
