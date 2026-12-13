import assert from "node:assert/strict";

const label = "The cobalt orchard validation notebook has a zinc clasp.";
const related = "The notebook supplier confirmed delivery of a zinc clasp.";
const query = "cobalt orchard notebook zinc clasp";
const ids = [];

// All clients use the same synthetic facts and consume IDs returned by the real server.
export const steps = [
  ["memory_write", { content: label }, label],
  ["memory_write", { content: related }, related],
  [
    "memory_link",
    {
      get from() {
        return ids[1];
      },
      get to() {
        return ids[0];
      },
      kind: "SUPPORTS",
    },
    "the edge was created",
  ],
  ["memory_search", { query, top_k: 3 }, label],
  ["memory_context", { query }, label],
  [
    "memory_history",
    {
      get id() {
        return ids[0];
      },
    },
    label,
  ],
  [
    "memory_feedback",
    {
      get node_ids() {
        return [ids[0]];
      },
      outcome: "success",
    },
    "activity raised",
  ],
  ["memory_verify", { action: "Read the notebook index" }, "verdict"],
  ["memory_manage", { op: "stats" }, "nodes"],
];
export const names = steps.map(([name]) => name);
export function check(index, name, value) {
  const [expected, , marker] = steps[index];
  assert.equal(name, expected);
  assert.ok(value.includes(marker), "Unexpected result for " + name);
  if (name === "memory_write") {
    const id = value.match(/mem_[0-9a-f-]{36}/i)?.[0];
    assert.ok(id && !ids.includes(id), "Expected a new fact ID");
    ids.push(id);
  }
}
