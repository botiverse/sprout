import { build } from "esbuild";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const external = [
  "@sprout/compiler",
  "quickjs-emscripten-core",
  "@jitl/quickjs-wasmfile-release-sync",
  "@jitl/quickjs-asmjs-mjs-release-sync",
];

await Promise.all([
  build({
    entryPoints: [join(root, "src/index.ts")],
    bundle: true,
    format: "esm",
    target: "es2022",
    platform: "neutral",
    external,
    outfile: join(root, "dist/index.js"),
    logLevel: "warning",
  }),
  build({
    entryPoints: [join(root, "src/types.ts")],
    bundle: true,
    format: "esm",
    target: "es2022",
    platform: "neutral",
    outfile: join(root, "dist/types.js"),
    logLevel: "warning",
  }),
  build({
    entryPoints: [join(root, "src/ax.ts")],
    bundle: true,
    format: "esm",
    target: "es2022",
    platform: "neutral",
    outfile: join(root, "dist/ax.js"),
    logLevel: "warning",
  }),
]);
