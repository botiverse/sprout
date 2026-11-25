import { build } from "esbuild";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const external = ["react", "react-dom", "react/jsx-runtime", "@sprout/core", "@sprout/core/types"];

await Promise.all([
  build({
    entryPoints: [join(root, "src/index.ts")],
    bundle: true,
    format: "esm",
    target: "es2022",
    platform: "neutral",
    jsx: "automatic",
    external,
    outfile: join(root, "dist/index.js"),
    logLevel: "warning",
  }),
  // Zero-QuickJS subpath: must NEVER import @sprout/core (only @sprout/core/types).
  build({
    entryPoints: [join(root, "src/tree.ts")],
    bundle: true,
    format: "esm",
    target: "es2022",
    platform: "neutral",
    jsx: "automatic",
    external: ["react", "react-dom", "react/jsx-runtime", "@sprout/core/types"],
    outfile: join(root, "dist/tree.js"),
    logLevel: "warning",
  }),
]);
