import { build } from "esbuild";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

/**
 * Instruments upstream `sucrase@3.35.1` at build time (zero forked source in git)
 * with strictly deterministic, counting-only budgets across BOTH parser and transform
 * phases (no wall-clock gating, so identical source always produces the same result
 * regardless of CPU speed or load):
 * - Parser: `State.prototype.restoreFromSnapshot` (backtracking) and `nextToken` (token work).
 * - Transform: `NameManager.findFreeName` (O(1) amortized suffix memoization + step counter),
 *   `TokenProcessor` (token scan / rewind steps, bounding nested class field & class rescan
 *   blowups), `identifyShadowedGlobals.markShadowedForScope`, `isAsyncOperation`, and
 *   `ReactDisplayNameTransformer.classNeedsDisplayName`.
 *
 * Fails the build immediately if a future Sucrase upgrade changes any anchor.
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
  if (++activeBudget.tokens > activeBudget.maxTokens) {
    throw new SproutCompileBudgetError(
      "Sprout compile budget exceeded (parser token work limit).",
    );
  }
}

export function checkTransformStep() {
  if (activeBudget === null) return;
  if (++activeBudget.transformSteps > activeBudget.maxTransformSteps) {
    throw new SproutCompileBudgetError(
      "Sprout compile budget exceeded (transform work limit).",
    );
  }
}

export function runWithCompileBudget(budget, fn) {
  const prev = activeBudget;
  activeBudget = {
    restores: 0,
    tokens: 0,
    transformSteps: 0,
    maxRestores: budget.maxRestores,
    maxTokens: budget.maxTokens,
    maxTransformSteps: budget.maxTransformSteps,
  };
  try {
    return fn();
  } finally {
    activeBudget = prev;
  }
}
`;

function replaceAnchor(src, filePath, anchor, replacement) {
  if (!src.includes(anchor)) {
    throw new Error(`sucrase-budget build failed: expected "${anchor}" in ${filePath}`);
  }
  return src.replace(anchor, replacement);
}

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
        return {
          contents:
            'import { checkRestore as __scR } from "__sprout_budget_runtime__";\n' +
            replaceAnchor(src, args.path, anchor, `${anchor}\n    __scR();`),
          loader: "js",
        };
      },
    );
    b.onLoad(
      { filter: /sucrase[\\/]dist[\\/]esm[\\/]parser[\\/]tokenizer[\\/]index\.js$/ },
      (args) => {
        const src = readFileSync(args.path, "utf8");
        const anchor = "export function nextToken() {";
        return {
          contents:
            'import { checkToken as __scT } from "__sprout_budget_runtime__";\n' +
            replaceAnchor(src, args.path, anchor, `${anchor}\n  __scT();`),
          loader: "js",
        };
      },
    );
    b.onLoad({ filter: /sucrase[\\/]dist[\\/]esm[\\/]NameManager\.js$/ }, (args) => {
      let src = readFileSync(args.path, "utf8");
      src = replaceAnchor(
        src,
        args.path,
        "__init() {this.usedNames = new Set()}",
        "__init() {this.usedNames = new Set();this.nextSuffix = new Map();}",
      );
      src = replaceAnchor(
        src,
        args.path,
        [
          "  findFreeName(name) {",
          "    if (!this.usedNames.has(name)) {",
          "      return name;",
          "    }",
          "    let suffixNum = 2;",
          "    while (this.usedNames.has(name + String(suffixNum))) {",
          "      suffixNum++;",
          "    }",
          "    return name + String(suffixNum);",
          "  }",
        ].join("\n"),
        [
          "  findFreeName(name) {",
          "    __scX();",
          "    if (!this.usedNames.has(name)) {",
          "      return name;",
          "    }",
          "    let suffixNum = this.nextSuffix.get(name) ?? 2;",
          "    while (this.usedNames.has(name + String(suffixNum))) {",
          "      __scX();",
          "      suffixNum++;",
          "    }",
          "    this.nextSuffix.set(name, suffixNum);",
          "    return name + String(suffixNum);",
          "  }",
        ].join("\n"),
      );
      return {
        contents:
          'import { checkTransformStep as __scX } from "__sprout_budget_runtime__";\n' + src,
        loader: "js",
      };
    });
    b.onLoad({ filter: /sucrase[\\/]dist[\\/]esm[\\/]TokenProcessor\.js$/ }, (args) => {
      let src = readFileSync(args.path, "utf8");
      for (const anchor of [
        "restoreToSnapshot(snapshot) {",
        "replaceToken(newCode) {",
        "replaceTokenTrimmingLeftWhitespace(newCode) {",
        "copyToken() {",
        "copyTokenWithPrefix(prefix) {",
        "nextToken() {",
      ]) {
        src = replaceAnchor(src, args.path, anchor, `${anchor}\n    __scX();`);
      }
      return {
        contents:
          'import { checkTransformStep as __scX } from "__sprout_budget_runtime__";\n' + src,
        loader: "js",
      };
    });
    b.onLoad({ filter: /sucrase[\\/]dist[\\/]esm[\\/]identifyShadowedGlobals\.js$/ }, (args) => {
      const src = readFileSync(args.path, "utf8");
      const anchor = "for (let i = scope.startTokenIndex; i < scope.endTokenIndex; i++) {";
      return {
        contents:
          'import { checkTransformStep as __scX } from "__sprout_budget_runtime__";\n' +
          replaceAnchor(src, args.path, anchor, `${anchor}\n    __scX();`),
        loader: "js",
      };
    });
    b.onLoad({ filter: /sucrase[\\/]dist[\\/]esm[\\/]util[\\/]isAsyncOperation\.js$/ }, (args) => {
      const src = readFileSync(args.path, "utf8");
      const anchor = "  do {";
      return {
        contents:
          'import { checkTransformStep as __scX } from "__sprout_budget_runtime__";\n' +
          replaceAnchor(src, args.path, anchor, `${anchor}\n    __scX();`),
        loader: "js",
      };
    });
    b.onLoad(
      { filter: /sucrase[\\/]dist[\\/]esm[\\/]transformers[\\/]ReactDisplayNameTransformer\.js$/ },
      (args) => {
        const src = readFileSync(args.path, "utf8");
        const anchor = "for (; index < this.tokens.tokens.length; index++) {";
        return {
          contents:
            'import { checkTransformStep as __scX } from "__sprout_budget_runtime__";\n' +
            replaceAnchor(src, args.path, anchor, `${anchor}\n      __scX();`),
          loader: "js",
        };
      },
    );
  },
};

const budgetOnly = process.argv.includes("--budget-only");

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
if (!budgetOnly) {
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
}
