// Builds dist/index.js (ESM, one file; react, react-dom and the @genui packages stay
// external imports). Type declarations come from `tsc -p tsconfig.build.json`.
import { build } from "esbuild";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const outfile = join(root, "dist/index.js");
await build({
  entryPoints: [join(root, "src/index.ts")],
  bundle: true,
  packages: "external",
  // Not tsconfig.json: its paths point at the other packages' sources (for tests).
  tsconfig: join(root, "tsconfig.build.json"),
  jsx: "automatic",
  format: "esm",
  target: "es2020",
  platform: "neutral",
  logLevel: "warning",
  outfile,
});
console.log(`dist/index.js: ${readFileSync(outfile).length} bytes`);
