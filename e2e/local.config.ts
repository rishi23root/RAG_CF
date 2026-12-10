import { fileURLToPath } from "node:url";
import { defineConfig, devices } from "@playwright/test";

// The whole local path: `pnpm dev` with no Cloudflare token, so local fakes for AI and Vectorize.
export default defineConfig({
  testDir: ".",
  testMatch: "local-flow.spec.ts",
  workers: 1,
  retries: 0,
  use: { baseURL: "http://localhost:8801" },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
  webServer: {
    cwd: fileURLToPath(new URL("..", import.meta.url)),
    command: "pnpm dev --port 8801 --persist-to .wrangler/state-03c",
    env: { CLOUDFLARE_API_TOKEN: "" },
    url: "http://localhost:8801/api/health",
    timeout: 600_000,
    reuseExistingServer: false,
  },
});
