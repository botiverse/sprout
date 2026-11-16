/**
 * TEST ONLY. The prototype's legacy one-shot compile (`compile` of
 * packages/web/src/features/genui/compile.ts at 64956a559d, copied unchanged): npm sucrase,
 * JSX + TypeScript -> plain JS calling h()/Fragment, ESM -> CommonJS. The prototype's
 * runtime tests load their sources through it and the streaming tests use it as the
 * reference output, so it stays here as a dev-only helper. It is not part of any package
 * (`compilePartial` and repair.ts were not taken).
 */
import { transform } from "sucrase";

/** JSX + TypeScript -> plain JS calling h()/Fragment, ESM -> CommonJS. Runs on the host. */
export function compile(source: string): string {
  return transform(source, {
    transforms: ["jsx", "typescript", "imports"],
    jsxPragma: "h",
    jsxFragmentPragma: "Fragment",
    production: true,
    // Every import must reach the sandbox's require stub, which rejects it with a clear error.
    keepUnusedImports: true,
  }).code;
}
