import { expect, test, type Page } from "@playwright/test";

const access = { sample: false, manager: false, group: null };
const policy = { invalid: false, id: "p1", version: 1, enabled: true, effect: "block", match: "forbid", phrase: "alpha", description: "First rule" };
const candidate = { id: "00000000-0000-4000-8000-000000000003", state: "pending", node_id: null, created_at: "2026-01-01T00:00:00.000Z", content: "Example evidence" };
const preview = { nodes: 2, edges: 0, skippedNodes: 1, skippedEdges: 0, guardrails: 0, warningCount: 0, warnings: [], receipt: "8".repeat(64) };
const model = { model: "local/ready", dimensions: 384, dtype: "q8", device: "cpu", key: "local/ready@q8", available: true };
const status = { schema: 2, journal: "wal", logicalBytes: 0, reusableBytes: 0, walBytes: 0, rssBytes: 30, heapUsedBytes: 20, uptimeSeconds: 1,
  counts: { nodes: 20, edges: 0, commits: 1 }, archived: 0, embeddingCacheRows: 0, resourceHistory: [], projectActivity: { status: "unconfigured" } };

async function openManagement(page: Page, tab = "portability") {
  await page.goto("/");
  await page.getByTestId("tab-management").click();
  if (tab !== "portability") await page.getByTestId("management-" + tab).click();
}

test("read-only management keeps data and previews available without any database writes", async ({ page }) => {
  const actions: unknown[] = [], databaseRequests: string[] = [];
  await page.route("**/api/studio", route => {
    actions.push(route.request().postDataJSON());
    return route.fulfill({ json: { ...access, readOnly: true } });
  });
  await page.route("**/api/portability?*", route => {
    expect(route.request().headers()["x-cortexdb-import-preview"]).toBeUndefined();
    return route.fulfill({ json: preview });
  });
  await page.route("**/api/database-status", route => {
    databaseRequests.push(route.request().method());
    return route.fulfill({ json: status });
  });
  await page.route("**/api/policies", route => route.fulfill({ json: { managed: [policy], builtins: [] } }));
  await page.route("**/api/candidate-review?*", route => route.fulfill({ json: { entries: [candidate], next: null } }));
  await page.route("**/api/models", route => route.fulfill({ json: { models: [model], activeModel: null, busy: false, cached: {} } }));
  await page.route("**/api/token-usage", route => route.fulfill({ json: {
    compilations: 1, tokens: 18, budget: 50, omitted: 0, incomplete: 0, estimatedTokens: 18, tokenizerTokens: 0, unclassifiedTokens: 0, byBlock: {},
  } }));
  await openManagement(page);
  const panel = page.getByTestId("portability-panel");
  await expect(panel).toContainText("Read-only library");
  await expect(panel.getByRole("link", { name: "Download JSON", exact: true })).toHaveAttribute("href", "/api/portability?format=json");
  await panel.getByLabel("Choose import file").setInputFiles({ name: "preview.json", mimeType: "application/json", buffer: Buffer.from("{}") });
  await panel.getByRole("button", { name: "Preview import" }).click();
  await expect(panel.getByTestId("import-preview")).toContainText("Add 2 memories");
  await expect(panel.getByRole("button", { name: "Confirm import" })).toBeDisabled();
  for (const [tab, id, action] of [
    ["policies", "policy-panel", "Edit"], ["candidates", "candidate-review-panel", "Review"],
    ["models", "model-panel", "Enable neural model"], ["tokens", "token-usage-panel", "Reset usage"],
  ]) {
    await page.getByTestId("management-" + tab).click();
    const section = page.getByTestId(id);
    await expect(section).toContainText("Read-only library");
    await expect(section.getByRole("button", { name: action, exact: true })).toBeDisabled();
  }
  await page.getByTestId("management-database").click();
  const database = page.getByTestId("database-status-panel");
  await expect(database).toContainText("Read-only library");
  await expect(database).toContainText("Checked at");
  await database.getByRole("button", { name: "Refresh" }).click();
  await expect(database).toContainText("Checked at");
  expect(databaseRequests).toEqual(["GET", "GET"]);
  expect(actions.length).toBeGreaterThan(0);
  for (const action of actions) expect(action).toEqual({ action: "mode" });
});

test("failed permission check never implies write access or a read-only library, and can be retried", async ({ page }) => {
  let failed = true;
  await page.route("**/api/studio", route => failed ? route.abort() : route.fulfill({ json: access }));
  await page.route("**/api/policies", route => route.fulfill({ json: { managed: [], builtins: [] } }));
  await openManagement(page, "policies");
  const panel = page.getByTestId("policy-panel");
  const input = panel.getByRole("textbox", { name: "Phrase", exact: true });
  await expect(panel).toContainText("Write access is unknown");
  await expect(panel).not.toContainText("Read-only library");
  await expect(panel).toContainText("No custom policies yet");
  await expect(input).toBeDisabled();
  failed = false;
  await panel.getByRole("button", { name: "Check access again" }).click();
  await expect(input).toBeEnabled();
});

test("import checks empty files and receipts, and never silently retries an unclear outcome", async ({ page }) => {
  const receipts: (string | undefined)[] = [];
  await page.route("**/api/portability?*", route => {
    const value = route.request().headers()["x-cortexdb-import-preview"];
    receipts.push(value);
    return route.fulfill({ json: value ? { inserted: 1, edges: 0, skipped: 1, skippedEdges: 0 } :
      receipts.length === 1 ? { ...preview, receipt: undefined } : preview });
  });
  await openManagement(page);
  const panel = page.getByTestId("portability-panel");
  const input = panel.getByLabel("Choose import file");
  const next = panel.getByRole("button", { name: "Preview import" });
  const confirm = panel.getByRole("button", { name: "Confirm import" });
  await input.setInputFiles({ name: "empty.json", mimeType: "application/json", buffer: Buffer.alloc(0) });
  await expect(next).toBeDisabled();
  await expect(panel.getByRole("alert")).toContainText("empty");
  await input.setInputFiles({ name: "test.json", mimeType: "application/json", buffer: Buffer.from("{}") });
  await next.click();
  await expect(panel.getByRole("alert")).toContainText("Could not verify the import preview");
  await expect(confirm).toBeDisabled();
  await next.click();
  await confirm.click();
  await expect(panel.getByRole("alert")).toContainText("Import outcome unknown");
  await expect(confirm).toBeDisabled();
  await expect(panel.getByTestId("import-result")).toHaveCount(0);
  await panel.getByRole("button", { name: "Clear file" }).click();
  await expect(input).toHaveValue("");
  await expect(next).toBeDisabled();
  expect(receipts).toEqual([undefined, undefined, preview.receipt]);
});

test("a policy read failure is recoverable and disabling another rule preserves the edit draft", async ({ page }) => {
  const writes: unknown[] = [];
  let valid = false;
  await page.route("**/api/policies", route => {
    if (!valid) return route.fulfill({ json: { builtins: [], managed: [null] } });
    if (route.request().method() === "POST") writes.push(route.request().postDataJSON());
    return route.fulfill({ json: { managed: [policy, { ...policy, id: "p2", description: "Second rule", version: 8, enabled: !writes.length }], builtins: [] } });
  });
  await openManagement(page, "policies");
  const panel = page.getByTestId("policy-panel");
  await expect(panel.getByRole("alert")).toContainText("Could not load policies");
  valid = true;
  await panel.getByRole("button", { name: "Refresh policies" }).click();
  await panel.getByTestId("policy-row").first().getByRole("button", { name: "Edit" }).click();
  const phrase = panel.getByRole("textbox", { name: "Phrase", exact: true });
  await phrase.fill("unsaved change");
  const second = panel.getByTestId("policy-row").last();
  await second.getByRole("button", { name: "Disable" }).click();
  await second.getByRole("button", { name: "Confirm disable" }).click();
  await expect(second).toContainText("Inactive");
  await expect(phrase).toHaveValue("unsaved change");
  expect(writes).toEqual([{ action: "disable", id: "p2", version: 8 }]);
});

test("candidate rejection requires confirmation and Escape preserves the evidence draft", async ({ page }) => {
  const posts: unknown[] = [];
  await page.route("**/api/candidate-review?*", route => route.fulfill({ json: { entries: posts.length ? [] : [candidate], next: null } }));
  await page.route("**/api/candidate-review", route => {
    posts.push(route.request().postDataJSON());
    return route.fulfill({ json: { ...candidate, content: undefined, state: "rejected", reviewed_at: "2026-01-02T00:00:00Z" } });
  });
  await openManagement(page, "candidates");
  const panel = page.getByTestId("candidate-review-panel");
  await panel.getByRole("button", { name: "Review", exact: true }).click();
  const reference = panel.getByLabel("Optional human evidence reference");
  await reference.fill("reference");
  const reject = panel.getByRole("button", { name: "Reject and clear text" });
  await reject.click();
  await expect(panel.getByRole("button", { name: "Keep candidate" })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(reference).toBeFocused();
  await expect(reference).toHaveValue("reference");
  expect(posts).toHaveLength(0);
  await reject.click();
  await panel.getByRole("button", { name: "Confirm rejection" }).click();
  await expect(panel).toContainText("Rejected and cleared");
  await expect(panel).toContainText("No candidates in this state");
  expect(posts).toEqual([{ id: candidate.id, decision: "reject" }]);
});

test("private Agent alias filtering, empty state and undo keep the offline selection intact", async ({ page }) => {
  let requests = 0;
  await page.route("**/api/agent-groups", route => { requests++; return route.abort(); });
  await openManagement(page, "memory-scope");
  const filter = page.getByLabel("Filter private Agents");
  await filter.fill("glm");
  const zcode = page.getByRole("checkbox", { name: "ZCode", exact: true });
  await expect(zcode).toBeVisible();
  const original = await zcode.isChecked();
  await zcode.click();
  await filter.fill("missing-agent-name");
  await page.getByRole("button", { name: "Clear filter" }).click();
  await expect(zcode).toBeChecked({ checked: !original });
  await page.getByRole("button", { name: "Undo", exact: true }).click();
  await expect(zcode).toBeChecked({ checked: original });
  await page.getByRole("radio", { name: "Shared groups" }).check();
  const group = page.getByTestId("memory-group-name");
  await group.evaluate(input => {
    const clipboardData = new DataTransfer();
    clipboardData.setData("text/plain", "a-valid-group-name-more-than-17");
    input.dispatchEvent(new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData }));
  });
  await expect(group).toHaveAttribute("aria-invalid", "true");
  await expect(page.getByRole("button", { name: "Add group draft" })).toBeDisabled();
  expect(requests).toBe(0);
});

test("database and token panels reject corrupt dates or inconsistent counts before rendering", async ({ page }) => {
  await page.route("**/api/database-status", route => route.fulfill({ json: {
    ...status, resourceHistory: [{ at: Number.MAX_SAFE_INTEGER, rss: 100, heap: 80, wal: 0 }],
  } }));
  await page.route("**/api/token-usage", route => route.fulfill({ json: {
    compilations: 1, tokens: 19, budget: 50, omitted: 0, incomplete: 0, estimatedTokens: 18, tokenizerTokens: 0, unclassifiedTokens: 0, byBlock: {},
  } }));
  await openManagement(page, "database");
  const panel = page.getByTestId("database-status-panel");
  await expect(panel.getByRole("alert")).toContainText("Could not read database status");
  await expect(panel.getByTestId("resource-history")).toHaveCount(0);
  await page.getByTestId("management-tokens").click();
  const tokens = page.getByTestId("token-usage-panel");
  await expect(tokens.getByRole("alert")).toContainText("Current counts are unknown");
  await expect(tokens.getByRole("button", { name: "Reset usage" })).toBeDisabled();
});

test("installed model is preferred over missing files and a mismatched activation is not acknowledged", async ({ page }) => {
  const missing = { ...model, key: "local/missing@q8", model: "local/missing", available: false };
  const posts: unknown[] = [];
  await page.route("**/api/models", route => {
    if (route.request().method() === "POST") posts.push(route.request().postDataJSON());
    return route.fulfill({ json: { models: [missing, model], activeModel: posts.length ? missing.key : null, busy: false, cached: {} } });
  });
  await openManagement(page, "models");
  const panel = page.getByTestId("model-panel");
  await expect(panel.getByRole("combobox")).toHaveValue(model.key);
  await panel.getByRole("button", { name: "Enable neural model" }).click();
  await expect(panel.getByRole("alert")).toContainText("Current model state is unknown");
  await expect(panel.getByTestId("model-status")).toHaveCount(0);
  expect(posts).toEqual([{ action: "enable", model: model.model, dtype: model.dtype }]);
});
