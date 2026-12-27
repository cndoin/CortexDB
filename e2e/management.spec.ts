import { test, expect } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { parseExport, parseJsonl, toJsonlLines } from "../src/storage/portability.js";

test("shows actual database counters and corrects a fact with a confirmed, reversible commit", async ({ page, request }) => {
  const original = "The Inspector test register uses indigo " + randomUUID();
  const replacement = original.replace("indigo", "violet");
  const write = await request.post("/api/memories", { data: { content: original, source: "USER_STATED" } });
  expect(write.ok()).toBeTruthy();
  const { id } = await write.json();
  await page.goto("/");
  await page.getByTestId("tab-management").click();
  await page.getByTestId("management-database").click();
  const status = page.getByTestId("database-status-panel");
  await expect(status).toContainText(/Schema \/ journal mode.*\d+ \/ WAL/);
  await expect(status).toContainText(/Process RSS \/ heap used.*MiB/);

  await page.getByTestId("tab-timeline").click();
  await page.getByTestId(`live-${id}`).getByRole("button", { name: "Correct", exact: true }).click();
  await page.getByTestId("correction-form").getByRole("textbox").fill(replacement);
  const applied = page.waitForResponse((response) => response.url().endsWith("/api/memories") && response.request().method() === "POST");
  await page.getByRole("button", { name: "Save correction" }).click();
  const result = await applied;
  expect(result.ok()).toBeTruthy();
  const newId = (await result.json()).id;
  await expect(page.getByTestId(`dead-${id}`)).toContainText(original);
  await expect(page.getByTestId(`live-${newId}`)).toContainText(replacement);

  const history = await (await request.get("/api/commits")).json();
  const commitId = history.commits[0].id;
  const unconfirmed = await request.post("/api/commits", { data: { action: "rollback", commit_id: commitId } });
  expect(unconfirmed.status()).toBe(409);
  await page.getByTestId("tab-commits").click();
  await page.getByTestId(`rollback-${commitId}`).click();
  await expect(page.getByTestId("rollback-preview")).toContainText("1 commit(s) will be reverted");
  const snapshot = await (await request.get("/api/memories")).json();
  expect(snapshot.nodes.some((node: { id: string }) => node.id === newId)).toBe(true);
  await page.getByRole("button", { name: "Confirm rollback" }).click();
  await expect(page.getByTestId("rollback-message")).toContainText("Reverted 1 commit");
  await page.getByTestId("tab-timeline").click();
  await expect(page.getByTestId(`live-${id}`)).toContainText(original);
  await expect(page.getByTestId(`live-${newId}`)).toHaveCount(0);
});

test("downloads JSON and JSONL and imports edges without overwriting existing IDs", async ({ page, request }) => {
  await page.goto("/");
  await page.getByTestId("tab-management").click();
  async function downloadExport(format: "JSON" | "JSONL") {
    const downloadEvent = page.waitForEvent("download");
    await page.getByRole("link", { name: `Download ${format}`, exact: true }).click();
    const download = await downloadEvent;
    expect(download.suggestedFilename()).toBe(`cortexdb-export.${format.toLowerCase()}`);
    return readFile(await download.path(), "utf8");
  }
  const json = parseExport(JSON.parse(await downloadExport("JSON")));
  const jsonl = parseJsonl(await downloadExport("JSONL"));
  expect(json.nodes.length).toBeGreaterThan(0);
  expect(jsonl.nodes).toEqual(json.nodes);

  const template = json.nodes.find(({ id }) => id === "mem_incident_1")!;
  const from = randomUUID();
  const to = randomUUID();
  const archived = new Date().toISOString();
  const nodes = [
    template,
    { ...template, id: from, content: "The Inspector portability sample uses a blue label." },
    { ...template, id: to, content: "The Inspector portability sample label is printed locally.", archived_at: archived },
  ];
  const edges = [
    { from, to, kind: "SUPPORTS", weight: 1.8, coactivation_count: 7 },
    { from, to: template.id, kind: "SUPPORTS", weight: 1, coactivation_count: 0 },
  ];
  const upload = toJsonlLines({ ...json, nodes, edges, counts: { nodes: nodes.length, edges: edges.length } }).join("\n");
  const file = page.getByLabel("Choose import file");
  const confirm = page.getByRole("button", { name: "Confirm import" });
  await file.setInputFiles({ name: "memory.jsonl", mimeType: "application/x-ndjson", buffer: Buffer.from(upload) });
  await expect(confirm).toBeDisabled();
  const preview = page.getByRole("button", { name: "Preview import" });
  await preview.click();
  await expect(page.getByTestId("import-preview")).toContainText("Add 2 memories and 1 relationships. Skip 1 memories and 1 relationships.");
  const before = await (await request.get("/api/memories")).json();
  expect(before.nodes.some((row: { id: string }) => row.id === from)).toBe(false);
  await confirm.click();
  await expect(page.getByTestId("import-result")).toContainText("Imported 2 memories");
  const after = await (await request.get("/api/memories")).json();
  expect(after.edges).toEqual(expect.arrayContaining([expect.objectContaining({ from, to, weight: 1.8, coactivation_count: 7 })]));
  const exported = parseExport(await (await request.get("/api/portability")).json());
  expect(exported.nodes.find((node) => node.id === to)?.archived_at).toBe(archived);
  expect(after.edges.some((edge: { from: string; to: string }) => edge.from === from && edge.to === template.id)).toBe(false);
  await preview.click();
  await expect(page.getByTestId("import-preview")).toContainText("Add 0 memories");
  await expect(confirm).toBeDisabled();

  await file.setInputFiles({ name: "broken.json", mimeType: "application/json", buffer: Buffer.from("[{}]") });
  await expect(confirm).toBeDisabled();
  await preview.click();
  await expect(page.getByTestId("portability-panel").getByRole("alert")).toContainText("import expects a JSON object");
});

test("previews Markdown import and preserves multiline memory on export", async ({ page, request }) => {
  await page.goto("/");
  await page.getByTestId("tab-management").click();
  const id = `md-test-${randomUUID()}`;
  const memory = "Deployment checklist\nFirst run the tests.";
  const markdown = `## Deployments\n\n- Deployment checklist First run the tests.\n  - id: ${id}\n  - content_json: ${JSON.stringify(memory)}\n\nNote for reviewers.\n`;
  await page.getByLabel("Choose import file").setInputFiles({ name: "memory.md", mimeType: "text/markdown", buffer: Buffer.from(markdown) });
  await page.getByRole("button", { name: "Preview import" }).click();
  const preview = page.getByTestId("import-preview");
  await expect(preview).toContainText("Add 1 memories");
  await expect(preview).toContainText("Parser warnings (1 of 1 shown)");
  await page.getByRole("button", { name: "Confirm import" }).click();
  await expect(page.getByTestId("import-result")).toContainText("Imported 1 memories");
  const exported = parseExport(await (await request.get("/api/portability")).json());
  expect(exported.nodes.find((node) => node.id === id)).toMatchObject({ content: memory, topic: "Deployments" });
  const downloaded = page.waitForEvent("download");
  await page.getByRole("link", { name: "Download Markdown" }).click();
  const download = await downloaded;
  expect(download.suggestedFilename()).toBe("cortexdb-export.md");
  expect(await readFile(await download.path(), "utf8")).toContain(`content_json: ${JSON.stringify(memory)}`);
});

test("rejects cross-origin or stale import confirmations without modifying the database", async ({ request }) => {
  const document = parseExport(await (await request.get("/api/portability")).json());
  const template = document.nodes.find(({ id }) => id === "mem_incident_1")!;
  const nodes = [{ ...template, id: randomUUID() }];
  const url = "/api/portability?format=json";
  const data = JSON.stringify({ ...document, nodes, edges: [] });
  const headers = { "Content-Type": "application/octet-stream" };
  const forbidden = await request.post(url, { headers: { ...headers, Origin: "https://example.org" }, data });
  expect(forbidden.status()).toBe(415);
  const preview = await request.post(url, { headers, data });
  expect(preview.ok()).toBeTruthy();
  const { receipt } = await preview.json();
  const apply = () => request.post(url, { headers: { ...headers, "X-CortexDB-Import-Preview": receipt }, data });
  expect((await apply()).ok()).toBeTruthy();
  expect((await apply()).status()).toBe(409);
});

test("live policies can be created, edited, verified and disabled", async ({ page, request }) => {
  await page.goto("/");
  await page.getByTestId("tab-management").click();
  await page.getByTestId("management-policies").click();
  const name = `Review example ${randomUUID()}`;
  await page.getByRole("textbox", { name: "Phrase", exact: true }).fill("approve[demo]");
  await page.getByLabel("Description").fill(name);
  await page.getByRole("button", { name: "Save policy" }).click();
  const row = page.getByTestId("policy-row").filter({ hasText: name });
  await expect(row).toBeVisible();

  async function verdict(action: string, project?: string) {
    const response = await request.post("/api/verify", { data: { action, project } });
    expect(response.ok()).toBeTruthy();
    return (await response.json()).verdict;
  }
  expect(await verdict("Please APPROVE[DEMO]")).toBe("BLOCKED");
  expect(await verdict("Please approveD")).toBe("PASS");

  await row.getByRole("button", { name: "Edit", exact: true }).click();
  await page.getByRole("textbox", { name: "Phrase", exact: true }).fill("green label");
  await page.getByRole("combobox", { name: "Effect" }).selectOption("confirm");
  await page.getByText("Scope", { exact: true }).click();
  await page.getByRole("textbox", { name: "Projects", exact: true }).fill("publishing");
  await page.getByRole("button", { name: "Save policy" }).click();
  await expect(row).toContainText("green label");
  expect(await verdict("Please APPROVE[DEMO]")).toBe("PASS");
  const missing = await request.post("/api/verify", { data: { action: "Please print the green label" } });
  expect(missing.ok()).toBeTruthy();
  const missingResult = await missing.json();
  expect(missingResult.verdict).toBe("UNDECIDED");
  expect(missingResult.interpretation).toContain("Missing scope information");
  expect(missingResult.notices.join(" ")).toContain("request did not name one");
  expect(await verdict("Please print the green label", "publishing")).toBe("REQUIRE_CONFIRMATION");
  expect(await verdict("Please print the green label", "example")).toBe("PASS");
  await page.getByTestId("tab-verify").click();
  await page.getByTestId("verify-input").fill("Please print the green label");
  await page.getByTestId("verify-run").click();
  await expect(page.getByTestId("verify-verdict")).toHaveText("UNDECIDED");
  await expect(page.getByTestId("verify-result")).toContainText("missing scope or non-match");
  await page.getByTestId("tab-management").click();
  await page.getByTestId("management-policies").click();

  await row.getByRole("button", { name: "Disable", exact: true }).click();
  await row.getByRole("button", { name: "Confirm disable" }).click();
  await expect(row).toContainText("Inactive");
  expect(await verdict("Please print the green label", "publishing")).toBe("PASS");
});

test("disabling another policy during an edit targets the confirmed row", async ({ page, request }) => {
  const names = [randomUUID(), randomUUID()];
  for (const name of names) {
    const saved = await request.post("/api/policies", {
      data: { action: "save", effect: "block", match: "forbid", phrase: name, description: name },
    });
    expect(saved.ok()).toBeTruthy();
  }
  await page.goto("/");
  await page.getByTestId("tab-management").click();
  await page.getByTestId("management-policies").click();
  const [first, second] = names.map((name) => page.getByTestId("policy-row").filter({ hasText: name }));
  await first.getByRole("button", { name: "Edit", exact: true }).click();
  await second.getByRole("button", { name: "Disable", exact: true }).click();
  await second.getByRole("button", { name: "Confirm disable" }).click();
  await expect(second).toContainText("Inactive");
  await expect(first.getByRole("button", { name: "Edit", exact: true })).toBeVisible();
});

test("activates the actual local ONNX model for Inspector retrieval", async ({ page, request }) => {
  await page.goto("/");
  await page.getByTestId("tab-management").click();
  await page.getByTestId("management-models").click();
  await expect(page.getByTestId("model-status")).toHaveText("Installed, disabled");
  try {
    await page.getByRole("button", { name: "Enable neural model" }).click();
    await expect(page.getByTestId("model-status")).toHaveText("Neural model enabled", { timeout: 60_000 });
    const response = await request.post("/api/retrieve", { data: { query: "billing timeout" } });
    expect(response.ok()).toBeTruthy();
    expect(await response.json()).toMatchObject({ embedding_model: "Xenova/all-MiniLM-L6-v2@q8" });
    const comparison = await request.post("/api/compare-retrieval", {
      data: { query: "billing timeout", left: "blended", right: "routed" },
    });
    expect(comparison.ok()).toBeTruthy();
    await page.getByRole("button", { name: "Disable neural model" }).click();
    await expect(page.getByTestId("model-status")).toHaveText("Installed, disabled");
    const disabled = await request.post("/api/retrieve", { data: { query: "billing timeout" } });
    expect(await disabled.json()).toMatchObject({ embedding_model: null });
  } finally {
    await request.post("/api/models", { data: { action: "disable" } });
  }
});

test("reports persistent tokens and budget from two actual context compilations", async ({ page, request }) => {
  const cleared = await request.post("/api/token-usage", { headers: { "Content-Type": "application/json" } });
  expect(cleared.status()).toBe(204);
  await page.goto("/");
  await page.getByTestId("tab-context").click();
  let tokens = 0;
  let budget = 0;
  for (const query of ["billing timeout", "checkout latency"]) {
    await page.getByTestId("compile-query").fill(query);
    const response = page.waitForResponse((result) => result.url().endsWith("/api/compile") && result.ok());
    await page.getByTestId("run-compile").click();
    const compiled = await (await response).json();
    const tokenizerPath = process.env.CORTEXDB_TOKENIZER_PATH;
    expect(compiled.count_mode).toBe(tokenizerPath ? "tokenizer" : "estimated");
    if (tokenizerPath) {
      const { AutoTokenizer } = await import("@huggingface/transformers");
      const tokenizer = await AutoTokenizer.from_pretrained(tokenizerPath, { local_files_only: true });
      expect(compiled.tokens).toBe(tokenizer.encode(compiled.text, { add_special_tokens: false }).length);
    }
    tokens += compiled.tokens;
    budget += compiled.max_tokens;
  }
  await page.reload();
  await page.getByTestId("tab-management").click();
  await page.getByTestId("management-tokens").click();
  const usage = page.getByTestId("token-usage-panel");
  await expect(usage.getByText("Completed compilations", { exact: true }).locator("..")).toContainText("2");
  await expect(usage.getByText("Context tokens", { exact: true }).locator("..")).toContainText(String(tokens));
  await expect(usage.getByText("Total token budget", { exact: true }).locator("..")).toContainText(String(budget));
  await usage.getByRole("button", { name: "Reset usage", exact: true }).click();
  await usage.getByRole("button", { name: "Confirm reset usage" }).click();
  await expect(usage.getByText("Completed compilations", { exact: true }).locator("..")).toContainText("0");
});
