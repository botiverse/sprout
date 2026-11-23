// Builds dist/index.js and dist/catalog.js (ESM; react, raft-ui and the @genui packages
// stay external imports). dist/catalog.js is the catalog data alone: no React, no raft-ui. Type declarations come from `tsc -p tsconfig.build.json`.
import { build } from "esbuild";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const outfile = join(root, "dist/index.js");
await build({
  entryPoints: [join(root, "src/index.ts"), join(root, "src/catalog.ts")],
  bundle: true,
  packages: "external",
  // Not tsconfig.json: its paths point at the other packages' sources (for tests).
  tsconfig: join(root, "tsconfig.build.json"),
  jsx: "automatic",
  format: "esm",
  target: "es2020",
  platform: "neutral",
  logLevel: "warning",
  outdir: join(root, "dist"),
});
const indexText = readFileSync(outfile, "utf8");
if (!indexText.includes("@genui/renderer-react/tree")) {
  throw new Error("catalog-raft-ui dist/index.js must import from @genui/renderer-react/tree");
}
if (/from\s+["']@genui\/renderer-react["']/.test(indexText) || /@genui\/session|quickjs/i.test(indexText)) {
  throw new Error("catalog-raft-ui dist/index.js must not import root @genui/renderer-react, @genui/session, or quickjs");
}
console.log(`dist/index.js: ${indexText.length} bytes`);
