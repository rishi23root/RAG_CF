import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["packages/*/src/**/*.test.ts", "apps/api/src/**/*.test.ts", "scripts/**/*.test.ts"],
    passWithNoTests: true,
    // Parser, chunker and lint tests pass in a few seconds idle but exceed 5 s on a loaded machine.
    testTimeout: 30_000,
  },
});
