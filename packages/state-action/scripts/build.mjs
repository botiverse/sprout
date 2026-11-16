// Builds dist/index.js (ESM, one file; external packages stay external).
// Type declarations come from `tsc -p tsconfig.build.json`.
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
  tsconfig: join(root, "tsconfig.build.json"),
  format: "esm",
  target: "es2022",
  platform: "neutral",
  logLevel: "warning",
  outfile,
});
console.log(`@sprout-ui/state-action dist/index.js: ${readFileSync(outfile).length} bytes`);
