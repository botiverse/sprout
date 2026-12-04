import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

const root = dirname(fileURLToPath(import.meta.url));
const budgetBundle = join(root, "dist/sucrase-budget.js");
if (!existsSync(budgetBundle)) {
  execFileSync(process.execPath, [join(root, "scripts/build.mjs"), "--budget-only"], {
    stdio: "inherit",
  });
}

// Run as `pnpm exec vitest run <file> --maxWorkers=1` (see the root README).
export default defineConfig({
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
