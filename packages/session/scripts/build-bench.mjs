// Bundles scripts/bench-lib.ts (the session and the fixtures, from the sources) into
// dist-bench/lib.mjs for scripts/bench.mjs. The quickjs packages stay external.
import { build } from "esbuild";
import { copyFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const src = (name) => join(root, "..", name, "src/index.ts");
mkdirSync(join(root, "dist-bench"), { recursive: true });
await build({
  entryPoints: [join(root, "scripts/bench-lib.ts")],
  bundle: true,
  format: "esm",
  target: "es2022",
  platform: "node",
  external: ["quickjs-emscripten-core", "@jitl/*"],
  alias: { "@genui/compiler": src("compiler"), "@genui/protocol": src("protocol"), "@genui/runtime": src("runtime"), "@genui/validator": src("validator") },
  tsconfig: join(root, "tsconfig.build.json"),
  logLevel: "warning",
  outfile: join(root, "dist-bench/lib.mjs"),
});
copyFileSync(join(root, "scripts/bench.mjs"), join(root, "dist-bench/bench.mjs"));
