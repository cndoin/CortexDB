/** Optional view metadata. Message bodies stay in memory_nodes. */
export const STUDIO_SCHEMA = `
  CREATE TABLE IF NOT EXISTS studio_threads(
    id TEXT PRIMARY KEY, title TEXT NOT NULL DEFAULT '', pinned INTEGER NOT NULL DEFAULT 0,
    state TEXT NOT NULL DEFAULT 'inbox', version INTEGER NOT NULL DEFAULT 0, created TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS studio_line_info(
    node TEXT PRIMARY KEY, author TEXT NOT NULL, saved INTEGER NOT NULL DEFAULT 0);
`;
