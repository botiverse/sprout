import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

// Run as `pnpm exec vitest run <file> --maxWorkers=1` (see the root README).
// jsdom, for this package only: the tests draw real session frames into a document.
const pkg = (rel: string) => fileURLToPath(new URL(`../${rel}`, import.meta.url));
export default defineConfig({
  resolve: {
    alias: {
      "@sprout/protocol/vnode": pkg("protocol/src/vnode.ts"),
      "@sprout/protocol": pkg("protocol/src/index.ts"),
      "@sprout/compiler": pkg("compiler/src/index.ts"),
      "@sprout/core/ax": pkg("core/src/ax.ts"),
      "@sprout/core/types": pkg("core/src/types.ts"),
      "@sprout/core": pkg("core/src/index.ts"),
      "@sprout/react/static": pkg("react/src/static.ts"),
      "@sprout/react/view": pkg("react/src/view.ts"),
      "@sprout/react/registry": pkg("react/src/registry.tsx"),
      "@sprout/react/host-text": pkg("react/src/hostText.ts"),
      "@sprout/react": pkg("react/src/index.ts"),
    },
  },
  oxc: { jsx: { runtime: "automatic" } },
  test: {
    environment: "jsdom",
    include: ["tests/**/*.test.ts", "tests/**/*.test.tsx"],
    pool: "forks",
    maxWorkers: 1,
    testTimeout: 0,
    hookTimeout: 0,
  },
});
