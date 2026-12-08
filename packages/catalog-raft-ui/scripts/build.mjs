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
  "@sprout/protocol",
  "@sprout/protocol/vnode",
  "@sprout/react",
  "@sprout/react/static",
  "@sprout/react/view",
  "@sprout/react/registry",
  "@sprout/react/host-text",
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
  // Zero-React / zero-DOM policy subpath (`@sprout/catalog-raft-ui/policy`)
  build({
    entryPoints: [join(root, "src/policy.ts")],
    bundle: true,
    format: "esm",
    target: "es2022",
    platform: "neutral",
    external: ["@sprout/protocol"],
    outfile: join(root, "dist/policy.js"),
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
