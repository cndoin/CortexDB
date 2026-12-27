/** Label one UTC bucket's start in the operator's local time zone.
 * It is a display conversion only: no local re-bucketing, dates or totals.
 * The numeric offset is evaluated at the selected instant (including DST),
 * not at the current time, and can represent non-whole-hour time zones.
 */
export function localHourStartLabel(at: number, timeZone?: string): string | null {
  const date = new Date(at);
  if (!Number.isFinite(date.getTime())) return null;
  try {
    const parts = new Intl.DateTimeFormat("en-GB", {
      timeZone, calendar: "gregory", numberingSystem: "latn",
      year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23", timeZoneName: "longOffset",
    }).formatToParts(date);
    const part = (type: Intl.DateTimeFormatPartTypes) => parts.find(item => item.type === type)?.value;
    const offset = part("timeZoneName");
    // UTC has identical coordinates: avoid redundant duplicate information.
    if (!offset || offset === "GMT" || offset === "GMT+00:00" || offset === "GMT-00:00") return null;
    const match = /^GMT([+-]\d{2}:\d{2}(?::\d{2})?)$/.exec(offset);
    const [year, month, day, hour, minute, second] = ["year", "month", "day", "hour", "minute", "second"].map(
      type => part(type as Intl.DateTimeFormatPartTypes),
    );
    if (!match || !year || !month || !day || !hour || !minute || !second) return null;
    const seconds = second === "00" ? "" : `:${second}`;
    return `${year}-${month}-${day} ${hour}:${minute}${seconds} UTC${match[1]}`;
  } catch {
    // On an unavailable or unsupported local zone, retain the UTC label only.
    return null;
  }
}
