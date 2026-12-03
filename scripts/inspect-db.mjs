import Database from "better-sqlite3";

const path = process.argv[2];
const db = new Database(path, { readonly: true });

const tables = db
  .prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")
  .all();

console.log("tables:", tables.map((t) => t.name).join(", "));

for (const { name } of tables) {
  try {
    const row = db.prepare(`SELECT COUNT(*) AS c FROM "${name}"`).get();
    console.log(`  ${name} = ${row.c}`);
  } catch {
    console.log(`  ${name} = (unreadable)`);
  }
}

db.close();
