import Inspector from "./client";

// Server shell. All engine calls happen in the API routes, so the browser never holds a
// SQLite handle.
export default function Home() {
  return <Inspector />;
}
