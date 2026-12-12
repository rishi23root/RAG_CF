import { defineConfig } from "@playwright/test";

// Hand-run only: the remote variant of the integration suites against a deployed RAG Chat (ADR-028). It is API
// only (no browser), has no webServer, and is never part of CI. The two accounts are made by hand beforehand,
// because sign-up needs a real Turnstile challenge.
const REQUIRED = [
  "E2E_BASE_URL",
  "REMOTE_A_EMAIL",
  "REMOTE_A_PASSWORD",
  "REMOTE_B_EMAIL",
  "REMOTE_B_PASSWORD",
] as const;

const missing = REQUIRED.filter((name) => !process.env[name]);
if (missing.length > 0) {
  throw new Error(
    `pnpm test:remote needs these environment variables: ${missing.join(", ")}. ` +
      "Set them, then run it again. Values are never printed.",
  );
}

export default defineConfig({
  testDir: "./remote",
  workers: 1,
  retries: 0,
  // Ingestion and deletion are real: a receipt can take up to 10 minutes, so one test may take 15.
  timeout: 15 * 60 * 1000,
  use: { baseURL: process.env.E2E_BASE_URL },
});
