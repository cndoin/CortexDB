import { NextResponse } from "next/server";
import { isLocalWrite } from "@/app/lib/local-write";
import { getService } from "@/app/lib/service";
import { BUILTIN_GUARDRAILS } from "@/src/engine/guardrails";
import { MANAGED_POLICY_TOPIC, readManagedPolicy, managedPolicyContent, managedScope } from "@/src/engine/managed-policy";

export const dynamic = "force-dynamic";

function listPolicies() {
  const service = getService();
  const now = Date.now();
  const managed = service.allNodesAsNodes().flatMap((node) => {
    if (!node.is_guardrail || node.topic !== MANAGED_POLICY_TOPIC) return [];
    const rule = readManagedPolicy(node.content);
    return [{
      ...rule,
      invalid: !rule,
      id: node.id,
      version: node.created_commit,
      enabled: node.invalidated_at === null && Date.parse(node.valid_from) <= now &&
        (node.valid_to === null || Date.parse(node.valid_to) > now),
    }];
  });
  return {
    managed,
    builtins: BUILTIN_GUARDRAILS.map(({ id, text, severity }) => ({ id, text, severity })),
  };
}

export function GET() {
  return NextResponse.json(listPolicies(), { headers: { "Cache-Control": "no-store" } });
}

export async function POST(request: Request) {
  if (!isLocalWrite(request, "application/json")) {
    return NextResponse.json({ error: "Expected a same-origin JSON request." }, { status: 415 });
  }
  try {
    const body = await request.json();
    const { id, version, action, effect, match } = body ?? {};
    const phrase = typeof body?.phrase === "string" ? body.phrase.trim() : "";
    const description = typeof body?.description === "string" ? body.description.trim() : "";
    const service = getService();

    return service.store.db.transaction(() => {
      if (id !== undefined) {
        const node = typeof id === "string" ? service.store.getNode(id) : undefined;
        if (!node || node.topic !== MANAGED_POLICY_TOPIC || Number(node.is_guardrail) !== 1 ||
            (action !== "disable" && !readManagedPolicy(String(node.content)))) {
          return NextResponse.json({ error: "This policy is unavailable for editing." }, { status: 404 });
        }
        if (node.created_commit !== version || node.invalidated_at !== null) {
          return NextResponse.json({ error: "This rule changed. Reload the policies before editing." }, { status: 409 });
        }
      }

      if (action === "disable" && typeof id === "string") {
        service.bulkInvalidate([{ id, at: new Date().toISOString() }]);
      } else if (action === "save" && (effect === "block" || effect === "confirm" || effect === "warn") &&
          (match === "forbid" || match === "require") && phrase && description &&
          phrase.length <= 250 && description.length <= 1000 && !/[\r\n]/.test(phrase + description)) {
        service.upsert({
          id,
          content: managedPolicyContent({ effect, match, phrase, description, ...managedScope(body.scope, body.appliesTo) }),
          source: "USER_STATED",
          topic: MANAGED_POLICY_TOPIC,
          is_guardrail: true,
        });
      } else {
        return NextResponse.json({ error: "Enter a one-line phrase (1–250 characters) and description (1–1000 characters)." }, { status: 400 });
      }
      return NextResponse.json(listPolicies(), { headers: { "Cache-Control": "no-store" } });
    }).immediate();
  } catch (error) {
    return NextResponse.json({ error: error instanceof Error ? error.message : "Could not save the policy." }, { status: 400 });
  }
}
