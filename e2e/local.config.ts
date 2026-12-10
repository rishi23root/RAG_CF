import { fileURLToPath } from "node:url";
import { defineConfig, devices } from "@playwright/test";

// The whole local path: `pnpm dev` with no Cloudflare token, so local fakes for AI and Vectorize.
const PORT = Number(process.env.E2E_PORT ?? 8801);
const BASE_URL = `http://localhost:${PORT}`;
const STATE = process.env.E2E_STATE ?? ".wrangler/state-e2e-local";

export default defineConfig({
  testDir: ".",
  testMatch: "local-flow.spec.ts",
  workers: 1,
  retries: 0,
  use: { baseURL: BASE_URL },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
  webServer: {
    cwd: fileURLToPath(new URL("..", import.meta.url)),
    command: `pnpm dev --port ${PORT} --persist-to ${STATE}`,
    env: { CLOUDFLARE_API_TOKEN: "" },
    url: `${BASE_URL}/api/health`,
    timeout: 600_000,
    reuseExistingServer: false,
  },
});
