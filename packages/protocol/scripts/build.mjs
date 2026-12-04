import { build } from "esbuild";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
await build({
  entryPoints: {
    index: join(root, "src/index.ts"),
    vnode: join(root, "src/vnode.ts"),
  },
  bundle: true,
  format: "esm",
  target: "es2022",
  platform: "neutral",
  outdir: join(root, "dist"),
  logLevel: "warning",
});
