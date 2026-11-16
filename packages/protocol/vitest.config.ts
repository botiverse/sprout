import { defineConfig } from "vitest/config";

// Run as `pnpm exec vitest run <file> --maxWorkers=1` (see the root README).
export default defineConfig({
  test: {
    environment: "node",
    include: ["tests/**/*.test.ts"],
    pool: "forks",
    maxWorkers: 1,
    testTimeout: 0,
    hookTimeout: 0,
  },
});
