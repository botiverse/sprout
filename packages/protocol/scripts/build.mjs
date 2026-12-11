import { build } from "esbuild";
import { rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const distDir = join(root, "dist");
rmSync(distDir, { recursive: true, force: true });
await build({
  entryPoints: {
    index: join(root, "src/index.ts"),
    vnode: join(root, "src/vnode.ts"),
    stream: join(root, "src/stream.ts"),
  },
  bundle: true,
  format: "esm",
  target: "es2022",
  platform: "neutral",
  outdir: distDir,
  logLevel: "warning",
});
