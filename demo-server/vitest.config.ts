import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

// Run as `pnpm exec vitest run <file> --maxWorkers=1` (see the root README).
const src = (name: string) => fileURLToPath(new URL(`../packages/${name}/src/index.ts`, import.meta.url));
export default defineConfig({
  resolve: {
    // The other packages' sources, so the tests need no build first.
    alias: {
      "@genui/protocol": src("protocol"),
      "@sprout-ui/state-action": src("state-action"),
    },
  },
  test: {
    environment: "node",
    include: ["tests/**/*.test.ts"],
    pool: "forks",
    maxWorkers: 1,
    testTimeout: 20000,
    hookTimeout: 20000,
  },
});
