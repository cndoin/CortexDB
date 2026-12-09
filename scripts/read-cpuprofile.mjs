/**
 * Aggregate a .cpuprofile into self time per function, and inclusive time per function.
 *
 * V8's profile is a tree of samples with a parent chain. Self time is samples whose leaf is that
 * node; inclusive time is every sample whose stack contains it. Both are reported in milliseconds
 * of sampled CPU, so the numbers describe where the CPU actually was, not where I guessed.
 */
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

// Accepts either a directory (the form `--cpu-prof --cpu-prof-dir=X` produces) or a single .cpuprofile file (the form
// scripts/profile-queries.ts writes). Refusing the file form meant a profiling run completed and its output was unreadable.
const target = process.argv[2] ?? "prof";
const path = statSync(target).isDirectory()
  ? (() => {
      const found = readdirSync(target).find((f) => f.endsWith(".cpuprofile"));
      if (!found) {
        console.log("no .cpuprofile found");
        process.exit(1);
      }
      return join(target, found);
    })()
  : target;
const profile = JSON.parse(readFileSync(path, "utf8"));

const byId = new Map();
for (const node of profile.nodes) byId.set(node.id, node);

const selfCount = new Map();
for (const id of profile.samples ?? []) {
  selfCount.set(id, (selfCount.get(id) ?? 0) + 1);
}

// Inclusive: walk each sampled leaf up to the root, crediting every ancestor once.
const inclusiveCount = new Map();
const parentOf = new Map();
for (const node of profile.nodes) {
  for (const child of node.children ?? []) parentOf.set(child, node.id);
}
for (const id of profile.samples ?? []) {
  let cursor = id;
  const seen = new Set();
  while (cursor !== undefined && !seen.has(cursor)) {
    seen.add(cursor);
    inclusiveCount.set(cursor, (inclusiveCount.get(cursor) ?? 0) + 1);
    cursor = parentOf.get(cursor);
  }
}

const label = (node) => {
  const f = node.callFrame;
  const url = (f.url ?? "").replace(/^.*[\\/]/, "");
  return `${f.functionName || "(anonymous)"} @ ${url}:${f.lineNumber + 1}`;
};

const interval = (profile.endTime - profile.startTime) / (profile.samples?.length ?? 1);
const totalSamples = profile.samples?.length ?? 0;
const ms = (count) => (count * interval) / 1000;

const build = (counts) => {
  const merged = new Map();
  for (const [id, count] of counts) {
    const node = byId.get(id);
    if (!node) continue;
    const key = label(node);
    merged.set(key, (merged.get(key) ?? 0) + count);
  }
  return [...merged.entries()].sort((a, b) => b[1] - a[1]);
};

console.log(`samples: ${totalSamples}, sampled span: ${((profile.endTime - profile.startTime) / 1000).toFixed(0)} ms, interval ${(interval / 1000).toFixed(3)} ms`);
console.log(`\nSELF TIME (where the CPU actually was)`);
for (const [key, count] of build(selfCount).slice(0, 22)) {
  console.log(`  ${ms(count).toFixed(1).padStart(9)} ms  ${((count / totalSamples) * 100).toFixed(1).padStart(5)}%  ${key}`);
}
console.log(`\nINCLUSIVE TIME (a function and everything it called; overlapping rows are expected)`);
for (const [key, count] of build(inclusiveCount).slice(0, 22)) {
  console.log(`  ${ms(count).toFixed(1).padStart(9)} ms  ${((count / totalSamples) * 100).toFixed(1).padStart(5)}%  ${key}`);
}
