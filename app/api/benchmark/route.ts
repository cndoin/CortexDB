import { NextResponse } from "next/server";
import { readFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { resolve } from "node:path";

export const dynamic = "force-dynamic";

/**
 * Serve the recorded benchmark results.
 *
 * The inspector does not run the benchmark on request: it takes minutes and would make the
 * page hang. It serves the JSON that `npm run benchmark` wrote, and says plainly when that
 * file is absent rather than inventing numbers.
 */
export async function GET() {
  const path = resolve(process.cwd(), "BENCHMARK_RESULTS.json");

  if (!existsSync(path)) {
    return NextResponse.json({
      available: false,
      message:
        "No benchmark results recorded yet. Run `npm run benchmark` to generate BENCHMARK_RESULTS.json.",
    });
  }

  try {
    const raw = await readFile(path, "utf8");
    const data = JSON.parse(raw);
    return NextResponse.json({ available: true, ...data });
  } catch (error) {
    return NextResponse.json({
      available: false,
      message: `BENCHMARK_RESULTS.json exists but could not be parsed: ${
        error instanceof Error ? error.message : String(error)
      }`,
    });
  }
}
