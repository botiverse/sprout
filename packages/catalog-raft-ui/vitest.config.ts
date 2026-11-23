import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

// Run as `pnpm exec vitest run <file> --maxWorkers=1` (see the root README).
// jsdom, for this package only: the tests draw real session frames into a document.
const src = (name: string) => fileURLToPath(new URL(`../${name}/src/index.ts`, import.meta.url));
export default defineConfig({
  resolve: {
    alias: {
      "@genui/compiler": src("compiler"),
      "@genui/protocol": src("protocol"),
      "@genui/runtime": src("runtime"),
      "@genui/session": src("session"),
      "@genui/validator": src("validator"),
      "@genui/renderer-react/tree": fileURLToPath(new URL("../renderer-react/src/tree.ts", import.meta.url)),
      "@genui/renderer-react": src("renderer-react"),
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
