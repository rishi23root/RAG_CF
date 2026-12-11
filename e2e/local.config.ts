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
    // The state path goes through the environment, so the shell never reads it as part of the command.
    command: `pnpm dev --port ${PORT} --persist-to "$E2E_STATE"`,
    env: { CLOUDFLARE_API_TOKEN: "", E2E_STATE: STATE },
    url: `${BASE_URL}/api/health`,
    timeout: 600_000,
    reuseExistingServer: false,
  },
});
