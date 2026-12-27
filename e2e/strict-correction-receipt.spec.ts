import { test, expect } from "@playwright/test";
import { randomUUID } from "node:crypto";

test("correction with incomplete strict receipt refreshes without claiming success", async ({ page, request }) => {
  const original = "Original correction receipt fixture " + randomUUID();
  const written = await request.post("/api/memories", { data: { content: original, source: "USER_STATED" } });
  expect(written.ok()).toBeTruthy();
  const { id } = await written.json();
  await page.goto("/");
  await page.getByTestId("tab-timeline").click();
  await page.getByTestId(`live-${id}`).getByRole("button", { name: "Correct", exact: true }).click();
  await page.getByTestId("correction-form").getByRole("textbox").fill(original + " revision");
  await page.route("**/api/memories", async route => {
    if (route.request().method() !== "POST") return route.continue();
    const actual = await route.fetch();
    expect(actual.ok()).toBeTruthy();
    const { replacement_outcomes, ...incomplete } = await actual.json();
    expect(replacement_outcomes).toEqual([{ id, status: "superseded" }]);
    await route.fulfill({ response: actual, json: incomplete });
  });
  const refreshed = page.waitForResponse(response => response.url().endsWith("/api/memories") && response.request().method() === "GET");
  await page.getByRole("button", { name: "Save correction" }).click();
  await expect(page.getByText("Correction outcome unknown.", { exact: false })).toBeVisible();
  await refreshed;
  await expect(page.getByText("Corrected memory saved.", { exact: true })).toHaveCount(0);
  await expect(page.getByTestId("correction-form")).toHaveCount(0);
  await expect(page.getByTestId(`dead-${id}`)).toContainText(original);
});
