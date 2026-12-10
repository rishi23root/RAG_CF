import path from "node:path";
import { defineConfig } from "vitest/config";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";

const here = import.meta.dirname;
const repoRoot = path.resolve(here, "../../../..");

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
        },
      },
    }),
  ],
  test: {
    root: here,
    include: ["*.test.ts"],
    setupFiles: [path.join(here, "apply-migrations.ts")],
  },
}));
