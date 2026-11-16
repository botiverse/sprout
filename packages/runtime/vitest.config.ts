import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

// Run as `pnpm exec vitest run <file> --maxWorkers=1` (see the root README).
export default defineConfig({
  resolve: {
    // Tests use the compiler's source, so they do not need a build first.
    alias: { "@genui/compiler": fileURLToPath(new URL("../compiler/src/index.ts", import.meta.url)) },
  },
  test: {
    environment: "node",
    include: ["tests/**/*.test.ts"],
    pool: "forks",
    maxWorkers: 1,
    // As in the prototype: the every-prefix tests take longer than the default 5 s.
    testTimeout: 0,
    hookTimeout: 0,
  },
});
