// Builds dist/index.js and dist/tree.js (ESM, each a standalone file; react, react-dom
// and the @genui packages stay external imports). dist/tree.js has ZERO `@genui/session`
// or QuickJS imports. Type declarations come from `tsc -p tsconfig.build.json`.
import { build } from "esbuild";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const shared = {
  bundle: true,
  packages: "external",
  // Not tsconfig.json: its paths point at the other packages' sources (for tests).
  tsconfig: join(root, "tsconfig.build.json"),
  jsx: "automatic",
  format: "esm",
  target: "es2020",
  platform: "neutral",
  logLevel: "warning",
};

for (const [entry, out] of [
  ["src/index.ts", "dist/index.js"],
  ["src/tree.ts", "dist/tree.js"],
]) {
  const outfile = join(root, out);
  await build({ ...shared, entryPoints: [join(root, entry)], outfile });
  const text = readFileSync(outfile, "utf8");
  if (out === "dist/tree.js") {
    for (const forbidden of ["@genui/session", "@genui/runtime", "@genui/compiler", "quickjs"]) {
      if (text.toLowerCase().includes(forbidden)) {
        throw new Error(`dist/tree.js must not reference ${forbidden}`);
      }
    }
  }
  console.log(`${out}: ${text.length} bytes`);
}
