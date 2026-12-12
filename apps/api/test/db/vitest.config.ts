import { readFileSync } from "node:fs";
import path from "node:path";
import { defineConfig } from "vitest/config";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";

const here = import.meta.dirname;
const repoRoot = path.resolve(here, "../../../..");
// The real fixture report, base64, for the insights test. Read here: the Worker runtime has no file system.
const reportPdf = readFileSync(path.join(repoRoot, "fixtures/pdfs/text-report.pdf")).toString("base64");
// The 40-page financial report with a 3-page table and a borderless table, base64, for the table suite.
const financialPdf = readFileSync(path.join(repoRoot, "fixtures/pdfs/financial-report.pdf")).toString("base64");

export default defineConfig(async () => ({
  plugins: [
    cloudflareTest({
      remoteBindings: false,
      main: path.join(here, "entry.ts"),
      wrangler: { configPath: path.join(repoRoot, "wrangler.jsonc") },
      miniflare: {
        bindings: {
          BETTER_AUTH_SECRET: "test-only-secret-0123456789abcdef0123456789abcdef",
          TURNSTILE_SECRET_KEY: "1x0000000000000000000000000000000AA",
          TEST_MIGRATIONS: await readD1Migrations(path.join(repoRoot, "apps/api/migrations")),
          TEST_REPORT_PDF: reportPdf,
          TEST_FINANCIAL_PDF: financialPdf,
        },
      },
    }),
  ],
  test: {
    root: here,
    include: ["*.test.ts"],
    setupFiles: [path.join(here, "apply-migrations.ts")],
    // The makeTextPdf parse test in ingest.test.ts took 5.8 s on a loaded machine, over the 5 s default.
    // 30 s matches the root vitest.config.ts.
    testTimeout: 30_000,
  },
}));
