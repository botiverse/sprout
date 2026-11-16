// Builds dist/index.js (ESM, one file) and dist/compiler.iife.js (+ .min.js): the same
// entry as one IIFE that sets the global `GenUICompiler`, for hosts that load a single
// file into QuickJS. Type declarations come from `tsc -p tsconfig.build.json`.
import { build } from "esbuild";
import { readFileSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const entry = join(root, "src/index.ts");
const common = { entryPoints: [entry], bundle: true, target: "es2020", platform: "neutral", logLevel: "warning" };

const outputs = [
  ["dist/index.js", { format: "esm" }],
  ["dist/compiler.iife.js", { format: "iife", globalName: "GenUICompiler" }],
  ["dist/compiler.iife.min.js", { format: "iife", globalName: "GenUICompiler", minify: true }],
];
for (const [file, options] of outputs) {
  const outfile = join(root, file);
  await build({ ...common, ...options, outfile });
  const raw = readFileSync(outfile);
  console.log(`${file}: ${raw.length} bytes, ${gzipSync(raw, { level: 9 }).length} gzip`);
}
