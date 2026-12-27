import assert from "node:assert/strict";
import { test } from "node:test";
import { localHourStartLabel } from "../app/lib/local-hour-start.js";

test("UTC bucket labels show the same instant in the selected time zone, not re-bucketed activity", () => {
  const at = Date.parse("2026-01-01T16:00:00Z");
  assert.equal(localHourStartLabel(at, "Asia/Shanghai"), "2026-01-02 00:00 UTC+08:00");
  assert.equal(localHourStartLabel(at, "Asia/Kolkata"), "2026-01-01 21:30 UTC+05:30");
  assert.equal(localHourStartLabel(Date.parse("2026-01-01T00:00:00Z"), "America/St_Johns"), "2025-12-31 20:30 UTC-03:30");
  assert.equal(localHourStartLabel(at, "UTC"), null);
  assert.equal(localHourStartLabel(at, "Etc/GMT"), null);
  assert.equal(localHourStartLabel(NaN, "Asia/Shanghai"), null);
  assert.equal(localHourStartLabel(at, "invalid/zone"), null);
  assert.equal(localHourStartLabel(Date.parse("2026-07-01T16:00:00Z"), "America/New_York"), "2026-07-01 12:00 UTC-04:00");
  assert.equal(localHourStartLabel(at, "America/New_York"), "2026-01-01 11:00 UTC-05:00");
});
