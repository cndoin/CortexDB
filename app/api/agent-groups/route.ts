import { handleAgentGroupControl } from "@/app/lib/agent-group-control";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/** Deliberately no GET/OPTIONS capability or cross-origin access. */
export function POST(request:Request):Promise<Response>{
  return handleAgentGroupControl(request);
}
