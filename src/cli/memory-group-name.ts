/** Portable directory segment. Reject Windows device names on every platform
 * so exported configurations retain the same validation after transfer. */
export function isValidMemoryGroupName(value: string): boolean {
  return /^[a-z0-9][a-z0-9_-]{0,62}$/.test(value) &&
    !/^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])$/.test(value);
}

/** Short canonical slugs for simultaneous named MCP registrations. Some hosts
 * prefix tool names with mcp__SERVER__TOOL and cap their total length at 64;
 * DeepSeek Harness supports server names of at most 32 (15-char prefix + 17 slug).
 * Excluding underscores avoids normalization collisions with hyphens. */
export function isValidAgentGroupName(value: string): boolean {
  return /^[a-z0-9][a-z0-9-]{0,16}$/.test(value) && isValidMemoryGroupName(value);
}
