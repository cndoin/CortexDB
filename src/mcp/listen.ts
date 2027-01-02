import type { Server } from "node:http";
import { writerWaitMs } from "../storage/write-admission.js";

// Fetch port blocking (https://fetch.spec.whatwg.org/#port-blocking).
// Dynamic ports on Windows can include these values.
const blocked = new Set([
  1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77, 79, 87, 95,
  101, 102, 103, 104, 109, 110, 111, 113, 115, 117, 119, 123, 135, 137, 139, 143, 161,
  179, 389, 427, 465, 512, 513, 514, 515, 526, 530, 531, 532, 540, 548, 554, 556, 563,
  587, 601, 636, 989, 990, 993, 995, 1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060,
  5061, 6000, 6566, 6665, 6666, 6667, 6668, 6669, 6679, 6697, 10080,
]);

export async function listenHttp(server: Server, host: string, port: number): Promise<number> {
  // A synchronous fsync or checkpoint can still postpone processing reads
  // already pending on another socket. Leave the advertised idle lifetime
  // unchanged and give Node extra time to consume queued data (22.19+/24.6+).
  const listener = server as Server & { keepAliveTimeoutBuffer?: number };
  if (typeof listener.keepAliveTimeoutBuffer === "number") {
    listener.keepAliveTimeoutBuffer = Math.max(listener.keepAliveTimeoutBuffer, writerWaitMs);
  }
  for (let attempt = 0; attempt < 8; attempt++) {
    await new Promise<void>((resolve, reject) => {
      const ready = () => {
        server.off("error", failed);
        resolve();
      };
      const failed = (error: Error) => {
        server.off("listening", ready);
        reject(error);
      };
      server.once("error", failed);
      server.listen(port, host, ready);
    });
    const address = server.address();
    if (address && typeof address !== "string" && (port !== 0 || !blocked.has(address.port))) {
      return address.port;
    }
    await new Promise<void>((resolve, reject) => {
      server.close(error => error ? reject(error) : resolve());
      server.closeAllConnections();
    });
  }
  throw new Error("No fetch-compatible dynamic HTTP port after eight attempts");
}
