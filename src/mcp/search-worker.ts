import { parentPort } from "node:worker_threads";
import { MemoryService } from "../storage/service.js";
import { search } from "./handlers.js";
import type { SearchJob } from "./search-pool.js";

const port = parentPort;
if (!port) throw new Error("Search worker requires a parent port");
let active: { id: string; service: MemoryService } | undefined;

port.on("message", async ({ profile, input, now }: SearchJob) => {
  try {
    if (active?.id !== profile.id) {
      active?.service.close();
      active = undefined;
      active = {
        id: profile.id,
        service: new MemoryService({
          dbPath: profile.path, config: profile.config, readonly: true,
          encryptionKey: profile.fieldKey && Buffer.from(profile.fieldKey),
          fileKey: profile.fileKey && Buffer.from(profile.fileKey),
          persistGraph: profile.persistGraph, lowMemory: profile.lowMemory,
        }),
      };
    }
    const result = await search(input, { service: active.service, now });
    port.postMessage({ result });
  } catch (error) {
    port.postMessage({ error: error instanceof Error ? error.message : "Search worker failed" });
  }
});
port.once("close", () => active?.service.close());
