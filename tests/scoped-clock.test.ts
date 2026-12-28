import { test } from "node:test";
import assert from "node:assert/strict";
import { MemoryService } from "../src/storage/service.js";

test("temporary synchronous clock scopes restore realtime or intentionally pinned callers, on return and error", () => {
  const service = new MemoryService({ dbPath: ":memory:" });
  try {
    const previous = Date.now() - 60_000;
    assert.equal(service.withPinnedClock(previous, () => service.clock()), previous);
    assert.ok(service.clock() > previous);
    service.pinClock(previous);
    assert.equal(service.withPinnedClock(previous + 1, () => {
      assert.equal(service.clock(), previous + 1);
      assert.throws(() => service.withPinnedClock(previous + 2, () => {
        assert.equal(service.clock(), previous + 2);
        throw new Error("rejected operation");
      }), /rejected operation/);
      return service.clock();
    }), previous + 1);
    assert.equal(service.clock(), previous);
    assert.throws(() => service.withPinnedClock(previous + 3, () => { throw new Error("write rejected"); }), /write rejected/);
    assert.equal(service.clock(), previous);
  } finally { service.close(); }
});
