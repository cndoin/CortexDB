import { createHash, createHmac } from "node:crypto";
import { isAbsolute, relative, sep } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { projectIdentifier } from "../mcp/tenancy.js";
import type { CapturedCandidate } from "../engine/learning.js";
import type { MemoryService } from "../storage/service.js";
import { submitCandidate, type TaskReference } from "../storage/candidate-review.js";
import { readBoundedFile } from "./bounded-file.js";

export function outsideCapture(paths: string[], file: string) {
  for (const path of paths) {
    const rest = relative(path, file);
    if (rest !== ".." && !rest.startsWith(".." + sep) && !isAbsolute(rest)) {
      throw new Error("Keep the review database and project token outside watched paths");
    }
  }
}

export function projectQueue(endpoint: string, tokenFile: string, tenant: string, project: string) {
  const url = new URL(endpoint);
  if ((url.protocol !== "https:" && !(url.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname))) ||
      url.username || url.password || url.search || url.hash || url.pathname !== "/") {
    throw new Error("Use an HTTPS or loopback HTTP REST origin without credentials, query or path");
  }
  if (![tenant, project].every(value => projectIdentifier.test(value))) {
    throw new Error("Provide valid --tenant and --project identifiers");
  }
  const token = readBoundedFile(tokenFile, 2048, "Project token file is too large").toString("utf8").trim();
  if (!/^[A-Za-z0-9._~+\/=-]{24,512}$/.test(token)) throw new Error("Invalid project bearer token file");
  return { endpoint: url.origin, token, tenant, project };
}

type Destination = { service: MemoryService } | ReturnType<typeof projectQueue>;

export async function queueCapture(
  destination: Destination, candidates: CapturedCandidate[], topic: string | undefined, signal: AbortSignal, task?: TaskReference,
) {
  let created = 0;
  for (const { content, provenance } of candidates) {
    signal.throwIfAborted();
    const key = "service" in destination ? destination.service.store.encryptionKeyForLedger : destination.token;
    const digest = key ? createHmac("sha256", key) : createHash("sha256");
    const hex = digest.update(JSON.stringify(["capture-review/v1", topic, provenance, content, ...(task ? [task] : [])])).digest("hex");
    const request_id = [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20, 32)].join("-");
    const item = { request_id, content, provenance, topic, task_id: task?.id, task_stage: task?.stage, runtime: task?.runtime };
    if ("service" in destination) {
      if (submitCandidate(destination.service, item, Date.now()).created) created++;
      continue;
    }
    const send = () => fetch(destination.endpoint + "/v1/manage", {
      method: "POST", redirect: "error", signal: AbortSignal.any([signal, AbortSignal.timeout(30000)]),
      headers: {
        authorization: "Bearer " + destination.token, "content-type": "application/json",
        "x-cortexdb-tenant": destination.tenant, "x-cortexdb-project": destination.project,
      },
      body: JSON.stringify({ op: "candidate_submit", ...item }),
    });
    let response = await send();
    for (let attempt = 0; response.status === 429 && attempt < 3; attempt++) {
      const seconds = Number(response.headers.get("retry-after"));
      if (!Number.isInteger(seconds) || seconds < 1 || seconds > 60) break;
      await response.body?.cancel();
      await delay(seconds * 1000, undefined, { signal });
      response = await send();
    }
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error("Project review submission failed with HTTP " + response.status);
    }
    const reader = response.body?.getReader();
    if (!reader) throw new Error("Missing project review receipt");
    const bytes: Uint8Array[] = [];
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > 16384) {
        await reader.cancel();
        throw new Error("Oversized project review receipt");
      }
      bytes.push(value);
    }
    let result;
    try {
      result = JSON.parse(Buffer.concat(bytes).toString("utf8"))?.result;
    } catch {
      throw new Error("Invalid project review receipt");
    }
    if (typeof result?.created !== "boolean" || typeof result.id !== "string" ||
        !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(result.id) ||
        !["pending", "approved", "rejected"].includes(result.state)) throw new Error("Missing project review receipt");
    if (result.created) created++;
  }
  return { submitted: candidates.length, created, existing: candidates.length - created };
}
