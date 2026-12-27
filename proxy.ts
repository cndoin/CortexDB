import { NextResponse, type NextRequest } from "next/server";
import { isInspectorLocalHost } from "./app/lib/local-write";

/** Reject non-loopback Host values before opening the active database. This is a
 * local Inspector, not a multi-tenant/network-authentication boundary.
 */
export function proxy(request: NextRequest) {
  if (!isInspectorLocalHost(request)) {
    return NextResponse.json({error:"The Inspector is accessible only through localhost."},{status:403,headers:{"Cache-Control":"no-store"}});
  }
  return NextResponse.next();
}

export const config = { matcher: ["/", "/api/:path*"] };
