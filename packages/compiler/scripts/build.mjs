import { build } from "esbuild";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

/**
 * Instruments upstream `sucrase@3.35.1` at build time (zero forked source in git)
 * with hard, re-entrancy-safe backtracking, token-work, and wall-clock budgets
 * directly inside `State.prototype.restoreFromSnapshot` and `nextToken`.
 *
 * Fails the build immediately if a future Sucrase upgrade changes either anchor.
 */
const BUDGET_RUNTIME_MODULE = `
export class SproutCompileBudgetError extends RangeError {
  constructor(message) {
    super(message);
    this.name = "SproutCompileBudgetError";
    this.code = "COMPILE_BUDGET_EXCEEDED";
  }
}

let activeBudget = null;

export function checkRestore() {
  if (activeBudget === null) return;
  if (++activeBudget.restores > activeBudget.maxRestores) {
    throw new SproutCompileBudgetError(
      "Sprout compile budget exceeded (parser backtracking limit).",
    );
  }
}

export function checkToken() {
  if (activeBudget === null) return;
  const tokens = ++activeBudget.tokens;
  if (tokens > activeBudget.maxTokens) {
    throw new SproutCompileBudgetError(
      "Sprout compile budget exceeded (parser token work limit).",
    );
  }
  if ((tokens & 1023) === 0 && Date.now() > activeBudget.deadlineMs) {
    throw new SproutCompileBudgetError(
      "Sprout compile budget exceeded (parser time limit).",
    );
  }
}

export function runWithCompileBudget(budget, fn) {
  const prev = activeBudget;
  activeBudget = {
    restores: 0,
    tokens: 0,
    maxRestores: budget.maxRestores,
    maxTokens: budget.maxTokens,
    deadlineMs: Date.now() + budget.budgetMs,
  };
  try {
    return fn();
  } finally {
    activeBudget = prev;
  }
}
`;

const sucraseBudgetPlugin = {
  name: "sprout-sucrase-budget",
  setup(b) {
    b.onResolve({ filter: /^__sprout_budget_runtime__$/ }, () => ({
      path: "__sprout_budget_runtime__",
      namespace: "sprout-budget",
    }));
    b.onLoad({ filter: /.*/, namespace: "sprout-budget" }, () => ({
      contents: BUDGET_RUNTIME_MODULE,
      loader: "js",
    }));
    b.onLoad(
      { filter: /sucrase[\\/]dist[\\/]esm[\\/]parser[\\/]tokenizer[\\/]state\.js$/ },
      (args) => {
        const src = readFileSync(args.path, "utf8");
        const anchor = "restoreFromSnapshot(snapshot) {";
        if (!src.includes(anchor)) {
          throw new Error(
            `sucrase-budget build failed: expected "${anchor}" in ${args.path}`,
          );
        }
        return {
          contents:
            'import { checkRestore as __scR } from "__sprout_budget_runtime__";\n' +
            src.replace(anchor, `${anchor}\n    __scR();`),
          loader: "js",
        };
      },
    );
    b.onLoad(
      { filter: /sucrase[\\/]dist[\\/]esm[\\/]parser[\\/]tokenizer[\\/]index\.js$/ },
      (args) => {
        const src = readFileSync(args.path, "utf8");
        const anchor = "export function nextToken() {";
        if (!src.includes(anchor)) {
          throw new Error(
            `sucrase-budget build failed: expected "${anchor}" in ${args.path}`,
          );
        }
        return {
          contents:
            'import { checkToken as __scT } from "__sprout_budget_runtime__";\n' +
            src.replace(anchor, `${anchor}\n  __scT();`),
          loader: "js",
        };
      },
    );
  },
};

// 1. Emit the budget-instrumented upstream sucrase bundle (`dist/sucrase-budget.js`)
//    used directly by `#sucrase-budget` in both Vitest (`src/`) and `dist/index.js`.
await build({
  absWorkingDir: root,
  stdin: {
    contents: [
      'import { transform } from "sucrase";',
      'import { SproutCompileBudgetError, runWithCompileBudget } from "__sprout_budget_runtime__";',
      "export { SproutCompileBudgetError };",
      "export function transformWithBudget(source, options, budget) {",
      "  return runWithCompileBudget(budget, () => transform(source, options));",
      "}",
    ].join("\n"),
    resolveDir: root,
    loader: "js",
  },
  bundle: true,
  format: "esm",
  target: "es2022",
  platform: "neutral",
  mainFields: ["module", "main"],
  legalComments: "none",
  plugins: [sucraseBudgetPlugin],
  outfile: join(root, "dist/sucrase-budget.js"),
  logLevel: "warning",
});

// 2. Build public entry points (`dist/index.js` bundles `#sucrase-budget` inline;
//    `dist/extract.js` stays 100% free of sucrase for lightweight server extraction).
await build({
  absWorkingDir: root,
  entryPoints: {
    index: "src/index.ts",
    extract: "src/extract.ts",
  },
  bundle: true,
  format: "esm",
  target: "es2022",
  platform: "neutral",
  external: ["@sprout/protocol"],
  outdir: join(root, "dist"),
  logLevel: "warning",
});
