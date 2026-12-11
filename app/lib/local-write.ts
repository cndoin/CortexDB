export function isLocalWrite(request: Request, mediaType: string): boolean {
  const origin = request.headers.get("origin");
  const host = request.headers.get("host") ?? new URL(request.url).host;
  if (request.headers.get("sec-fetch-site") === "cross-site") return false;
  if (origin !== null && origin !== `http://${host}` && origin !== `https://${host}`) return false;
  return request.headers.get("content-type")?.split(";")[0].trim() === mediaType;
}
