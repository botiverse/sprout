import { build } from "esbuild";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
await build({
  entryPoints: [join(root, "src/server/main.ts")],
  bundle: true,
  format: "esm",
  target: "node24",
  platform: "node",
  external: ["@anthropic-ai/sdk", "@botiverse/oar", "@sprout-build/core", "ws"],
  outfile: join(root, "dist/server.mjs"),
  logLevel: "warning",
});
