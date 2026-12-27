import { expect, test } from "@playwright/test";
test("editing a conflict draft removes the earlier report; preview never claims it was saved", async ({ page, request }) => {
  const before = await (await request.get("/api/conflicts")).json();
  await page.goto("/");
  await page.getByTestId("tab-conflicts").click();
  const editor = page.getByTestId("conflict-aliases");
  const scan = page.getByTestId("conflicts-refresh");
  const report = page.getByTestId("conflicts-empty").or(page.getByTestId("conflicts-list"));
  await expect(report).toBeVisible();
  await editor.fill("synthetic-id, synthetic-alias");
  await expect(report).toHaveCount(0);
  await expect(page.getByTestId("conflict-scan-status")).toContainText("not saved");
  await scan.click();
  await expect(report).toBeVisible();
  await expect(page.getByTestId("conflict-scan-status")).toContainText("Preview result only");
  const after = await (await request.get("/api/conflicts")).json();
  expect(after.directory).toEqual(before.directory);
  await editor.fill("synthetic-id, different-alias");
  await expect(report).toHaveCount(0);
});
test("malformed successful HTTP verification and comparison responses do not render decisions", async ({ page }) => {
  const errors: string[] = [];
  page.on("pageerror", e => errors.push(e.message));
  await page.goto("/");
  await page.getByTestId("tab-verify").click();
  await page.route("**/api/verify", async route => {
    if (route.request().method() === "POST") await route.fulfill({ status: 200, json: { verdict: "PASS" } });
    else await route.continue();
  });
  await page.getByTestId("verify-run").click();
  await expect(page.getByTestId("verify-verdict")).toHaveCount(0);
  await expect(page.getByTestId("error-banner")).toContainText("No current verdict");
  await page.getByTestId("tab-diff").click();
  await page.route("**/api/diff?*", route => route.fulfill({ status: 200, json: { counts: { added: 0 } } }));
  await page.getByTestId("diff-run").click();
  await expect(page.getByTestId("diff-result")).toHaveCount(0);
  await expect(page.getByTestId("error-banner")).toContainText("No current result");
  expect(errors).toEqual([]);
});

test("a lost alias-save acknowledgement is reported as unknown, not as a failed or confirmed write", async ({ page, request }) => {
  await page.goto("/");
  const origin = new URL(page.url()).origin;
  const initial = (await (await request.get("/api/conflicts")).json()).directory;
  await page.getByTestId("tab-conflicts").click();
  const editor = page.getByTestId("conflict-aliases");
  await expect(editor).toBeEnabled();
  await editor.fill("synthetic-lost-ack, example");
  let savedStatus: number | undefined;
  await page.route("**/api/conflicts", async route => {
    if (route.request().method() === "PUT") {
      const saved = await route.fetch();
      savedStatus = saved.status();
      await route.abort();
    } else await route.continue();
  });
  try {
    page.once("dialog", dialog => dialog.accept());
    await page.getByTestId("aliases-save").click();
    await expect(page.getByText("Save outcome unknown. Reload saved aliases before trying again.", { exact: true })).toBeVisible();
    expect(savedStatus).toBe(200);
    const persisted = (await (await request.get("/api/conflicts")).json()).directory;
    expect(persisted.entities).toEqual([{ id: "synthetic-lost-ack", aliases: ["example"] }]);
    expect(persisted.revision).toBeGreaterThan(initial.revision);
  } finally {
    const current = (await (await request.get("/api/conflicts")).json()).directory;
    await request.put("/api/conflicts", { headers: { origin, "content-type": "application/json" },
      data: { entities: initial.entities, revision: current.revision } });
  }
});
