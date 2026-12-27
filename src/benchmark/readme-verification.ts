/** Verify exact benchmark cells rather than searching for numbers elsewhere in README. */
import type { BenchmarkReport, SystemSummary } from "./run-benchmark.js";

const overallColumns = [
  "System", "R@5", "R@10", "NDCG@10", "MRR", "Labelled stale leak",
  "Labelled stale share", "Hijack", "p50 ms", "p99 ms",
];
const kinds = [
  ["update", "Update"], ["multihop", "Multi-hop"],
  ["migration_old_vocab", "Old vocab"], ["migration_new_vocab", "New vocab"],
  ["deep_migration", "Deep migration"], ["guardrail", "Guardrail"],
] as const;

const pct = (value: number) => value.toFixed(2) + "%";
const cell = (value: string) => value.trim().replace(/^\*\*(.*)\*\*$/, "$1");

export function verifyBenchmarkReadme(readme: string, report: BenchmarkReport): string[] {
  const problems: string[] = [];
  // Git for Windows may check Markdown out with CRLF. Normalize line endings
  // before parsing a trailing pipe, or the carriage return becomes an extra cell.
  readme = readme.replace(/\r\n/g, "\n");
  const headings = [...readme.matchAll(/^## Benchmark\s*$/gm)];
  if (headings.length !== 1) return ["README must have exactly one Benchmark section"];
  const remaining = readme.slice(headings[0].index! + headings[0][0].length);
  const section = remaining.split(/^## /m)[0];
  const must = (condition: boolean, message: string) => {
    if (!condition) problems.push(message);
  };
  must(section.includes(report.generated_at), "Benchmark section does not identify historical run timestamp");
  must(section.includes(report.embedding_model ?? "sparse TF-IDF"), "Benchmark section does not identify actual embedding mode");
  for (const [value, label] of [
    [report.corpus.facts, "facts"], [report.corpus.chains, "overwrite/evolution chains"],
    [report.corpus.noise_records, "distractors"],
    [report.corpus.queries, "queries"],
  ] as const) {
    must(section.includes(`${value.toLocaleString("en-US")} ${label}`), `Benchmark section has missing corpus figure ${value} ${label}`);
  }
  const c = report.corpus;
  if (c.edge_insert_attempts === undefined) {
    must(section.includes(`${c.edges.toLocaleString("en-US")} planned edge insert attempts`),
      "Historical benchmark must label the recorded value as planned edge insert attempts, not persisted edges");
  } else {
    const fields = [
      [c.edges, "persisted edges"], [c.edge_insert_attempts, "planned edge insert attempts"],
      [c.edge_unique_keys, "unique planned edge keys"], [c.edge_duplicate_attempts, "duplicate edge attempts"],
      [c.edge_inserted, "new edges inserted"],
    ] as const;
    for (const [value, label] of fields) {
      must(value !== undefined && Number.isSafeInteger(value) && value >= 0, `Invalid JSON edge metric: ${label}`);
      must(value !== undefined && section.includes(`${value.toLocaleString("en-US")} ${label}`),
        `Benchmark section has missing edge metric: ${label}`);
    }
    must(c.edge_insert_attempts === (c.edge_unique_keys ?? -1) + (c.edge_duplicate_attempts ?? -1),
      "JSON edge attempts do not reconcile with unique and duplicate keys");
  }
  must(section.includes("0x" + report.seed.toString(16)), "Benchmark section has incorrect or missing seed");

  const overall = (system: SystemSummary): string[] => [
    system.name, pct(system.recall_at_5), pct(system.recall_at_10), pct(system.ndcg_at_10),
    system.mrr.toFixed(3), pct(system.stale_leakage_pct), pct(system.stale_share_of_window_pct),
    pct(system.guardrail_hijack_rate_pct), system.p50_ms.toFixed(2), system.p99_ms.toFixed(2),
  ];
  const parts = section.split(/^### /m).slice(1);
  const tableUnder = (heading: string, columns: readonly string[], expectedRows: string[][]) => {
    const matching = parts.filter((part) => part.startsWith(heading));
    if (matching.length !== 1) {
      problems.push(`Expected exactly one section for ${heading}, found ${matching.length}`);
      return;
    }
    const lines = matching[0].split("\n").filter((line) => line.startsWith("|"));
    const parsed = lines.map((line) => line.slice(1, -1).split("|").map(cell));
    const expected = new Map(expectedRows.map((row) => [row[0], row]));
    const seen = new Set<string>();
    if (JSON.stringify(parsed[0]) !== JSON.stringify(columns)) {
      problems.push(`${heading}: wrong table headers (expected ${columns.join(" | ")})`);
    }
    if (parsed[1]?.length !== columns.length || !parsed[1]?.every((item) => /^:?-+:?$/.test(item))) {
      problems.push(`${heading}: malformed table alignment row`);
    }
    for (const row of parsed.slice(2)) {
      const name = row[0];
      if (seen.has(name)) problems.push(`${heading}: duplicate row ${name}`);
      seen.add(name);
      if (row.length !== columns.length) {
        problems.push(`${heading}: ${name} has ${row.length} columns, expected ${columns.length}`);
      }
      const expectedRow = expected.get(name);
      if (!expectedRow) {
        problems.push(`${heading}: unexpected system ${name}`);
        continue;
      }
      for (let i = 1; i < columns.length; i++) {
        if (row[i] !== expectedRow[i]) {
          problems.push(`${heading}: ${name} / ${columns[i]} = ${row[i] ?? "(missing)"}, expected ${expectedRow[i]}`);
        }
      }
    }
    for (const name of expected.keys()) if (!seen.has(name)) problems.push(`${heading}: missing system ${name}`);
  };

  tableUnder("Tier A", overallColumns, report.systems.filter((s) => s.tier === "fair" || s.tier === "ours").map(overall));
  tableUnder("Tier B", overallColumns, report.systems.filter((s) => s.tier === "unfiltered").map(overall));
  const kindColumns = kinds.map(([key, label]) => {
    const count = report.systems[0]?.by_kind[key]?.count;
    must(Number.isSafeInteger(count) && count! > 0, `JSON has missing query kind ${key}`);
    for (const system of report.systems) {
      must(system.by_kind[key]?.count === count, `${system.name}: inconsistent ${key} count`);
    }
    return `${label} (${count})`;
  });
  tableUnder("By query kind", ["System", ...kindColumns], report.systems.map((system) => [
    system.name,
    ...kinds.map(([key]) => system.by_kind[key] ? pct(system.by_kind[key].recall_at_10 * 100) : "(missing)"),
  ]));
  return problems;
}
