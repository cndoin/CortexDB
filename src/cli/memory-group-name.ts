/** Portable directory segment. Reject Windows device names on every platform
 * so exported configurations retain the same validation after transfer. */
export function isValidMemoryGroupName(value: string): boolean {
  return /^[a-z0-9][a-z0-9_-]{0,62}$/.test(value) &&
    !/^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])$/.test(value);
}
