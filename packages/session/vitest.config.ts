import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

// Run as `pnpm exec vitest run <file> --maxWorkers=1` (see the root README).
export default defineConfig({
  resolve: {
    // Tests use the other packages' sources, so they do not need a build first.
    alias: {
      "@genui/compiler": fileURLToPath(new URL("../compiler/src/index.ts", import.meta.url)),
      "@genui/protocol": fileURLToPath(new URL("../protocol/src/index.ts", import.meta.url)),
      "@genui/runtime": fileURLToPath(new URL("../runtime/src/index.ts", import.meta.url)),
      "@genui/validator": fileURLToPath(new URL("../validator/src/index.ts", import.meta.url)),
    },
  },
  test: {
    environment: "node",
    include: ["tests/**/*.test.ts"],
    pool: "forks",
    maxWorkers: 1,
    testTimeout: 0,
    hookTimeout: 0,
  },
});
