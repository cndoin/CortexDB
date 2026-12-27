/** The Inspector CLI binds to IPv4 loopback. Only literal local hosts are
 * accepted; matching an arbitrary Origin to an arbitrary Host is insufficient
 * against DNS rebinding. Direct clients omit Origin.
 */
export function isInspectorLocalHost(request: Request): boolean {
  const host = request.headers.get("host") ?? new URL(request.url).host;
  return /^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d{1,5})?$/i.test(host);
}

export function isLocalWrite(request: Request, mediaType: string): boolean {
  if (!isInspectorLocalHost(request)) return false;
  const origin = request.headers.get("origin");
  const host = request.headers.get("host") ?? new URL(request.url).host;
  if (request.headers.get("sec-fetch-site") === "cross-site") return false;
  if (origin !== null && origin !== `${new URL(request.url).protocol}//${host}`) return false;
  return request.headers.get("content-type")?.split(";")[0].trim().toLowerCase() === mediaType;
}
