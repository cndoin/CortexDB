import type { Config } from "tailwindcss";

export default {
  content: ["./app/**/*.{ts,tsx}"],
  theme: {
    extend: {
      colors: {
        ink: "#0a0c11",
        panel: "#12161f",
        line: "#1f2633",
      },
    },
  },
  plugins: [],
} satisfies Config;
