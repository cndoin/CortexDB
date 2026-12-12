import type { PolicyScope } from "./policy.js";

export const MANAGED_POLICY_TOPIC = "inspector-policy";

export interface ManagedPolicy {
  effect: "block" | "confirm" | "warn";
  match: "forbid" | "require";
  phrase: string;
  description: string;
  scope?: PolicyScope;
  appliesTo?: string[];
}

export function managedScope(scope: unknown, appliesTo: unknown): Pick<ManagedPolicy, "scope" | "appliesTo"> {
  const list = (input: unknown, pattern: RegExp, label: string) => {
    if (input === undefined) return undefined;
    if (!Array.isArray(input) || input.length > 20 ||
        input.some((entry) => typeof entry !== "string" || !pattern.test(entry.trim()))) {
      throw new Error(`Enter up to 20 valid ${label} names.`);
    }
    return input.length ? [...new Set(input.map((entry: string) => entry.trim()))] : undefined;
  };
  if (scope !== undefined && (scope === null || typeof scope !== "object" || Array.isArray(scope))) {
    throw new Error("Policy scope must be an object.");
  }
  const fields = (scope ?? {}) as Record<string, unknown>;
  if (Object.keys(fields).some((key) => key !== "environments" && key !== "projects" && key !== "actions")) {
    throw new Error("Unknown policy scope field.");
  }
  const { environments, projects, actions } = fields;
  const slug = /^[\w.:-]{1,80}$/;
  const scopeValues = {
    environments: list(environments, slug, "environment"),
    projects: list(projects, slug, "project"),
    actions: list(actions, /^[a-z0-9]{1,48}$/i, "action"),
  };
  const principals = list(appliesTo, slug, "principal");
  return {
    ...(Object.values(scopeValues).some(Boolean) ? { scope: scopeValues } : {}),
    ...(principals ? { appliesTo: principals } : {}),
  };
}

export function readManagedPolicy(content: string): ManagedPolicy | null {
  const parts = /^Inspector policy (block|confirm|warn)\n(forbid|require) text: ([^\r\n]{1,250})\n([^\r\n]{1,1000})(?:\nscope: ([^\r\n]{1,8192}))?$/.exec(content);
  if (!parts) return null;
  let qualifiers: Pick<ManagedPolicy, "scope" | "appliesTo"> = {};
  if (parts[5]) {
    try {
      const decoded = JSON.parse(parts[5]);
      if (decoded === null || typeof decoded !== "object" || Array.isArray(decoded) ||
          Object.keys(decoded).some((key) => key !== "scope" && key !== "appliesTo")) return null;
      qualifiers = managedScope(decoded.scope, decoded.appliesTo);
    } catch {
      return null;
    }
  }
  return {
    effect: parts[1] as ManagedPolicy["effect"],
    match: parts[2] as ManagedPolicy["match"],
    phrase: parts[3],
    description: parts[4],
    ...qualifiers,
  };
}

export function managedPolicyContent(rule: ManagedPolicy): string {
  const scope = rule.scope || rule.appliesTo
    ? `\nscope: ${JSON.stringify({ scope: rule.scope, appliesTo: rule.appliesTo })}`
    : "";
  return `Inspector policy ${rule.effect}\n${rule.match} text: ${rule.phrase}\n${rule.description}${scope}`;
}

export function literalPattern(phrase: string): string {
  return phrase.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
