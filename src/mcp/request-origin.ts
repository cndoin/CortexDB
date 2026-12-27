import { isIP } from "node:net";
import type { IncomingMessage } from "node:http";

/** Recognize literal IPv4 loopback addresses, not names which happen to
 * begin with 127. (Those names can resolve to a network-facing interface.) */
export function isLoopbackHost(host: string): boolean {
  return host.toLowerCase() === "localhost" || host === "::1" ||
    (isIP(host) === 4 && host.startsWith("127."));
}

/** A local unauthenticated memory server is not intended for arbitrary web
 * origins. Check the Host authority as well as Origin: a DNS-rebound page can
 * appear same-origin while addressing an otherwise local HTTP listener.
 *
 * Direct SDK/CLI agents omit Origin. Authenticated network deployments can
 * still use domain names and reverse proxies; browser Origin must name the
 * same authority (HTTP or HTTPS). This is not a substitute for authentication.
 */
export function requestOriginAllowed(req: IncomingMessage, bindHost: string): boolean {
  const host = req.headers.host;
  if (typeof host !== "string" || !host || /[\s/@?#\\]/.test(host)) return false;
  let authority: URL;
  try {
    authority = new URL(`http://${host}`);
  } catch {
    return false;
  }
  if (isLoopbackHost(bindHost)) {
    const hostname = authority.hostname.replace(/^\[|\]$/g, "");
    if (!isLoopbackHost(hostname)) return false;
  }
  const origin = req.headers.origin;
  if (origin === undefined) return true;
  if (typeof origin !== "string") return false;
  let source: URL;
  try {
    source = new URL(origin);
  } catch {
    return false;
  }
  if ((source.protocol !== "http:" && source.protocol !== "https:") ||
      source.username || source.password || source.search || source.hash ||
      source.pathname !== "/") return false;
  // Normalize default ports with the Origin's scheme, so a deployment behind
  // TLS termination can legitimately present Host example.test:443.
  try {
    return source.origin === new URL(`${source.protocol}//${host}`).origin;
  } catch {
    return false;
  }
}
