import { readFileSync } from "node:fs";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";

export default defineConfig(({ command }) => ({
  // Real goal facts for `/goals`, from a file git ignores. Only for the dev server (GOALS_LIVE=1) and the
  // Google-gated preview (GOALS_LIVE=private); every other build gets null.
  define: { __GOALS_LIVE__: process.env.GOALS_LIVE === "private" || (command === "serve" && process.env.GOALS_LIVE) ? readFileSync("local/goals.json", "utf8") : "null" },
  plugins: [react(), tailwindcss()],
  // Same origin as in prod, where nginx forwards /v1 to the Tasks API.
  server: { port: 5175, proxy: { "/v1": process.env.API_URL ?? "http://localhost:8091" } },
  test: {
    environment: "jsdom",
    environmentMatchGlobs: [
      ["**/queue.test.ts", "node"],
      ["**/shopCodeUi.test.ts", "node"],
      ["**/api.shopCodes.test.ts", "node"],
    ],
  },
}));
