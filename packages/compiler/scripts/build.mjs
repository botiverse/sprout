import { build } from "esbuild";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
await build({
  entryPoints: {
    index: join(root, "src/index.ts"),
    extract: join(root, "src/extract.ts"),
  },
  bundle: true,
  format: "esm",
  target: "es2022",
  platform: "neutral",
  external: ["@sprout/protocol", "sucrase"],
  outdir: join(root, "dist"),
  logLevel: "warning",
});
