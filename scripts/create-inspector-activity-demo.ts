/**
 * Standalone, deterministic synthetic showcase data (never run by the Inspector).
 * Usage: npx tsx scripts/create-inspector-activity-demo.ts /new/demo.db [7|30] [UTC ISO anchor]
 * All records go through real bulkLoad commits; only this process's clock is simulated.
 * Choose a new path inside a disposable directory. Existing files and sidecars are refused.
 */
import { closeSync, existsSync, lstatSync, openSync } from "node:fs";
import { resolve } from "node:path";
import { MemoryService } from "../src/storage/service.js";

const path = process.argv[2] ? resolve(process.argv[2]) : "";
const days = Number(process.argv[3] ?? 30);
const anchorText = process.argv[4];
const anchor = anchorText ? (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(anchorText) ? Date.parse(anchorText) : NaN) : Date.now();
if (!path || (days !== 7 && days !== 30) || !Number.isFinite(anchor) || process.argv.length > 5) {
  throw new Error("Usage: create-inspector-activity-demo.ts /new/demo.db [7|30] [UTC ISO anchor]");
}
for (const suffix of ["", "-wal", "-shm", "-journal"]) {
  const candidate = path + suffix;
  // Unlike existsSync, lstat also detects dangling links.
  try { lstatSync(candidate); throw new Error("Choose a new demonstration path without sidecars."); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
}
if (existsSync(path)) throw new Error("Choose a new demonstration path.");
closeSync(openSync(path, "wx", 0o600));

const RealDate = Date;
const start = Math.floor(anchor / 86_400_000) * 86_400_000 - (days - 1) * 86_400_000;
let state = 0x8a7cf193, clock = anchor, commits = 0, operations = 0;
const random = () => {
  state ^= state << 13; state ^= state >>> 17; state ^= state << 5;
  return (state >>> 0) / 0x1_0000_0000;
};
const simulatedDate = new Proxy(RealDate, {
  construct(target, args, newTarget) {
    return Reflect.construct(target, args.length ? args : [clock], newTarget);
  },
  get(target, prop, receiver) { return prop === "now" ? () => clock : Reflect.get(target, prop, receiver); },
});
const db = new MemoryService({ dbPath: path });
try {
  globalThis.Date = simulatedDate;
  const sizes = [1,1,1,2,3,4,6,9,14,19,25,32];
  for (let day = 0; day < days; day++) {
    const weekday = new RealDate(start + day*86_400_000).getUTCDay();
    // Sparse quiet hours, variable regular work windows, occasional burst commits.
    const intensity = (weekday === 0 || weekday === 6 ? 0.6 : 1) * (0.45 + 1.45*random());
    for (let hour=0;hour<24;hour++) {
      const at=start+day*86_400_000+hour*3_600_000+120_000;
      const active=hour>=5&&hour<=20;
      const count=Math.floor(random()*(active?4*intensity:0.6*intensity));
      for (let i=0;i<count;i++) {
        clock=at+i*60_000;
        if (clock>anchor) continue;
        let size=sizes[Math.floor(random()*sizes.length)];
        if (active && random()<0.018) size=80+Math.floor(random()*100);
        const rows=Array.from({length:size},()=>({
          id:"synthetic-preview-"+(++operations),
          content:"SYNTHETIC SHOWCASE MEMORY "+operations+". Activity clock and workload are simulated; not a user record.",
          source:"AI_INFERRED" as const,
          topic:"synthetic showcase",
        }));
        db.bulkLoad(rows);
        commits++;
      }
    }
  }
  if (!commits) throw new Error("No synthetic commits were generated in the selected window.");
  const actualCommits=db.store.db.prepare("SELECT COUNT(*) FROM memory_commits").pluck().get();
  const actualOperations=db.store.db.prepare("SELECT COUNT(*) FROM commit_ops").pluck().get();
  const integrity=db.store.db.pragma("quick_check",{simple:true});
  if (actualCommits!==commits || actualOperations!==operations || integrity!=="ok") throw new Error("Synthetic ledger verification failed.");
  console.log(JSON.stringify({synthetic:true,days,anchor:new RealDate(anchor).toISOString(),commits,operations,integrity},null,2));
} finally {
  globalThis.Date=RealDate;
  db.close();
}
