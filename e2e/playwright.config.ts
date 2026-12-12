import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { defineConfig, devices } from "@playwright/test";

const PORT = Number(process.env.E2E_PORT ?? 8788);
const BASE_URL = `http://localhost:${PORT}`;
const STATE = process.env.E2E_STATE ?? ".wrangler/state-12";
// Cloudflare's public always-pass Turnstile test secret. The matching site key is in wrangler.jsonc.
const TURNSTILE_TEST_SECRET = "1x0000000000000000000000000000000AA";
// Generated per run; never stored.
const authSecret = randomBytes(32).toString("hex");

export default defineConfig({
  testDir: ".",
  // The remote variant is hand-run against a deployed URL (e2e/remote.config.ts), never by this config.
  testIgnore: ["local-flow.spec.ts", "remote/**"],
  workers: 1,
  retries: 0,
  use: { baseURL: BASE_URL },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
  webServer: {
    cwd: fileURLToPath(new URL("..", import.meta.url)),
    command: [
      "pnpm build",
      `pnpm exec wrangler d1 migrations apply DB --local --persist-to ${STATE} -c wrangler.jsonc`,
      `pnpm exec wrangler dev --local -c wrangler.jsonc --port ${PORT} --persist-to ${STATE}` +
        ` --var APP_URL:${BASE_URL} --var BETTER_AUTH_SECRET:${authSecret}` +
        ` --var TURNSTILE_SECRET_KEY:${TURNSTILE_TEST_SECRET} --var DOCCHAT_LOCAL_FAKES:1`,
    ].join(" && "),
    url: `${BASE_URL}/sign-in`,
    timeout: 600_000,
    reuseExistingServer: !process.env.CI,
  },
});
