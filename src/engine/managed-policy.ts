export const MANAGED_POLICY_TOPIC = "inspector-policy";

export interface ManagedPolicy {
  effect: "block" | "confirm" | "warn";
  match: "forbid" | "require";
  phrase: string;
  description: string;
}

export function readManagedPolicy(content: string): ManagedPolicy | null {
  const parts = /^Inspector policy (block|confirm|warn)\n(forbid|require) text: ([^\r\n]{1,250})\n([^\r\n]{1,1000})$/.exec(content);
  if (!parts) return null;
  return {
    effect: parts[1] as ManagedPolicy["effect"],
    match: parts[2] as ManagedPolicy["match"],
    phrase: parts[3],
    description: parts[4],
  };
}

export function managedPolicyContent(rule: ManagedPolicy): string {
  return `Inspector policy ${rule.effect}\n${rule.match} text: ${rule.phrase}\n${rule.description}`;
}

export function literalPattern(phrase: string): string {
  return phrase.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
