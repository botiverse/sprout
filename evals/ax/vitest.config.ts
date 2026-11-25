import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

const pkg = (rel: string) => fileURLToPath(new URL(`../../packages/${rel}`, import.meta.url));

export default defineConfig({
  resolve: {
    alias: {
      "@sprout/compiler": pkg("compiler/src/index.ts"),
      "@sprout/core/ax": pkg("core/src/ax.ts"),
      "@sprout/core/types": pkg("core/src/types.ts"),
      "@sprout/core": pkg("core/src/index.ts"),
      "@sprout/react/tree": pkg("react/src/tree.ts"),
      "@sprout/react": pkg("react/src/index.ts"),
      "@sprout/catalog-raft-ui/guide": pkg("catalog-raft-ui/src/guide.ts"),
      "@sprout/catalog-raft-ui": pkg("catalog-raft-ui/src/index.ts"),
    },
  },
  test: {
    environment: "node",
    include: ["tests/**/*.test.ts"],
    pool: "forks",
    maxWorkers: 1,
    testTimeout: 30000,
    hookTimeout: 30000,
  },
});
