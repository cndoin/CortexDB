/** Optional view metadata. Message bodies stay in memory_nodes. */
export const STUDIO_SCHEMA = `
  CREATE TABLE IF NOT EXISTS studio_threads(
    id TEXT PRIMARY KEY, title TEXT NOT NULL DEFAULT '', pinned INTEGER NOT NULL DEFAULT 0,
    state TEXT NOT NULL DEFAULT 'inbox', version INTEGER NOT NULL DEFAULT 0, created TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS studio_line_info(
    node TEXT PRIMARY KEY, author TEXT NOT NULL, saved INTEGER NOT NULL DEFAULT 0);
  -- Original dates are presentation data only. Imported timestamps never
  -- determine validity or transaction time in the memory engine.
  CREATE TABLE IF NOT EXISTS studio_entry(
    node TEXT PRIMARY KEY, anchor TEXT, previous TEXT, display_at TEXT, origin TEXT, copied_at TEXT);
  CREATE INDEX IF NOT EXISTS studio_entry_anchor ON studio_entry(anchor);
  CREATE INDEX IF NOT EXISTS studio_entry_previous ON studio_entry(previous);
  CREATE TABLE IF NOT EXISTS studio_paused(
    id TEXT PRIMARY KEY, paused_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS studio_imports(
    id TEXT PRIMARY KEY, request TEXT NOT NULL UNIQUE, next INTEGER NOT NULL, parts INTEGER NOT NULL,
    total INTEGER NOT NULL, digest TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS studio_sources(
    token TEXT PRIMARY KEY, node TEXT NOT NULL, revision INTEGER NOT NULL, UNIQUE(node,revision));
`;
