import { build } from "esbuild";
import { rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const distDir = join(root, "dist");
rmSync(distDir, { recursive: true, force: true });

// Build public entry points (`dist/index.js` bundles the tolerant incremental parser
// and deterministic budget engine inline; `dist/extract.js` stays 100% free of the
// parser/compiler for lightweight server-side header extraction).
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
  external: ["@sprout-build/protocol"],
  outdir: distDir,
  logLevel: "warning",
});
