// Builds dist/server.mjs (ESM, node): this package and the workspace sources it uses in
// one file; @anthropic-ai/sdk stays an external import (loaded only for that provider).
import { build } from "esbuild";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const src = (name) => join(root, `../packages/${name}/src/index.ts`);
export async function buildServer(entry = "src/main.ts", outfile = "dist/server.mjs") {
  await build({
    entryPoints: [join(root, entry)],
    bundle: true,
    external: ["@anthropic-ai/sdk"],
    alias: { "@genui/protocol": src("protocol"), "@sprout-ui/state-action": src("state-action") },
    format: "esm",
    target: "node24",
    platform: "node",
    logLevel: "warning",
    outfile: join(root, outfile),
  });
  return join(root, outfile);
}
if (process.argv[1] === fileURLToPath(import.meta.url)) console.log(await buildServer());
