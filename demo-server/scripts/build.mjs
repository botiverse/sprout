// Builds dist/server.mjs (ESM, node): this package and the workspace sources it uses in
// one file; @anthropic-ai/sdk stays an external import (loaded only for that provider),
// and so does @botiverse/oar (the oar provider: main.ts imports it only when it is chosen;
// it brings a dozen runtimes and their SDKs, which do not belong in this file).
import { build } from "esbuild";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const src = (name) => join(root, `../packages/${name}/src/index.ts`);
export async function buildServer(entry = "src/main.ts", outfile = "dist/server.mjs") {
  await build({
    entryPoints: [join(root, entry)],
    bundle: true,
    // ws is bundled; its two optional native helpers are not installed and not needed.
    external: ["@anthropic-ai/sdk", "@botiverse/oar", "bufferutil", "utf-8-validate"],
    // ws is CommonJS and requires node's own modules: an ESM bundle needs a real `require` for them.
    banner: { js: 'import { createRequire as __sproutCreateRequire } from "node:module";\nconst require = __sproutCreateRequire(import.meta.url);' },
    alias: { "@genui/protocol": src("protocol"), "@sprout-ui/state-action": src("state-action") },
    format: "esm",
    target: "node24",
    platform: "node",
    logLevel: "warning",
    outfile: join(root, outfile),
  });
  return join(root, outfile);
}
// `--outdir <dir>` (relative to this package) builds beside a dist/ that is being served.
// `--entry src/<name>.ts` builds that module instead, as <outdir>/<name>.mjs (its exports
// kept): scripts/oar-turns-check.mjs drives the oar provider that way.
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const value = (name) => {
    const at = process.argv.indexOf(name);
    if (at > 0 && !process.argv[at + 1]) throw new Error(`${name} needs a value`);
    return at > 0 ? process.argv[at + 1] : undefined;
  };
  const outdir = value("--outdir") ?? "dist";
  const entry = value("--entry");
  if (entry !== undefined && !/^src\/[\w-]+\.ts$/.test(entry)) throw new Error("--entry is src/<name>.ts");
  console.log(await buildServer(entry ?? "src/main.ts", `${outdir}/${entry ? entry.slice(4, -3) : "server"}.mjs`));
}
