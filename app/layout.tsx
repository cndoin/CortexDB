import type { Metadata } from "next";
import "./globals.css";
import "./workspace-shell.css";

export const metadata: Metadata = {
  title: "CortexDB — TC-SynPPR Inspector",
  description:
    "Inspector for a bi-temporal AI memory engine: graph walk scores, invalidation state and context compilation.",
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
