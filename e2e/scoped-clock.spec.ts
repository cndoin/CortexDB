import { test, expect, type APIRequestContext } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { parseExport } from "../src/storage/portability.js";

// The import path simulates a separately recorded memory, without calling the
// memory or candidate POST handlers that pin their clock to a request instant.
async function importFreshFact(request: APIRequestContext, token: string) {
  const doc = parseExport(await (await request.get("/api/portability")).json());
  const template = doc.nodes.find(node => node.id === "mem_incident_1")!;
  const now = new Date().toISOString();
  const id = randomUUID();
  const fact = { ...template, id, content: `Synthetic memory ${token}`, memory_type: "SEMANTIC", valid_from: now, recorded_at: now, last_activated_at: now, valid_to: null, invalidated_at: null };
  const upload = JSON.stringify({ ...doc, nodes: [fact], edges: [], counts: { nodes: 1, edges: 0 } });
  const url = "/api/portability?format=json";
  const headers = { "content-type": "application/octet-stream" };
  const preview = await request.post(url, { headers, data: upload });
  expect(preview.ok()).toBeTruthy();
  const { receipt } = await preview.json();
  const imported = await request.post(url, { headers: { ...headers, "x-cortexdb-import-preview": receipt }, data: upload });
  expect(imported.ok()).toBeTruthy();
  return id;
}

test("Inspector writes and rejected decisions cannot freeze the singleton clock for newer memory reads and retrieval", async ({ request }) => {
  const cases = [
    { endpoint: "/api/memories", data: { action: "correct", id: "nonexistent", original: "old", content: "replacement" }, status: 409 },
    { endpoint: "/api/memories", data: { content: "Synthetic harmless preceding clock audit write." }, status: 200 },
    { endpoint: "/api/candidate-review", data: { id: randomUUID(), decision: "reject" }, status: 409 },
  ];
  for (const input of cases) {
    const operation = await request.post(input.endpoint, { data: input.data });
    expect(operation.status()).toBe(input.status);
    // Put a strictly newer coordinate into the same database via a route that
    // does not update the write handler's clock.
    await new Promise(resolve => setTimeout(resolve, 20));
    const token = "quartz" + randomUUID().replace(/-/g, "");
    const id = await importFreshFact(request, token);
    const inventory = await (await request.get("/api/memories")).json();
    const node = inventory.nodes.find((entry: {id: string}) => entry.id === id);
    expect(node).toMatchObject({current: true, future: false});
    expect(node.activity).toBeGreaterThan(0);
    const retrieved = await request.post("/api/retrieve", { data: { query: token, topK: 10 } });
    expect(retrieved.ok()).toBeTruthy();
    expect((await retrieved.json()).ranked.map((entry: {id: string}) => entry.id)).toContain(id);
  }
});
