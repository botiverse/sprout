import { build } from "esbuild";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const external = [
  "react",
  "react-dom",
  "react/jsx-runtime",
  "@botiverse/raft-ui",
  "@sprout/core/ax",
  "@sprout/react",
  "@sprout/react/tree",
];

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
  build({
    entryPoints: [join(root, "src/guide.ts")],
    bundle: true,
    format: "esm",
    target: "es2022",
    platform: "neutral",
    external: ["@sprout/core/ax"],
    outfile: join(root, "dist/guide.js"),
    logLevel: "warning",
  }),
]);
