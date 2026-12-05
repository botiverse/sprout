import { build } from "esbuild";
import { copyFileSync, mkdirSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const dist = join(root, "dist");
mkdirSync(dist, { recursive: true });

// Copy QuickJS WASM binary alongside harness.js so `new URL("emscripten-module.wasm", import.meta.url)`
// resolves cleanly in headless Chromium (Sprout V2 is WASM-only with zero asm.js fallback).
const coreRequire = createRequire(join(root, "../../packages/core/package.json"));
const wasmSrc = coreRequire.resolve("@jitl/quickjs-wasmfile-release-sync/wasm");
copyFileSync(wasmSrc, join(dist, "emscripten-module.wasm"));

// 1. Bundle browser verification harness (Sprout + React + QuickJS)
const nodeBuiltinsShim = {
  name: "node-builtins-browser-shim",
  setup(b) {
    b.onResolve({ filter: /^(node:)?(module|fs|path|crypto|url)$/ }, (args) => ({
      path: args.path,
      namespace: "browser-shim",
    }));
    b.onLoad({ filter: /.*/, namespace: "browser-shim" }, () => ({
      contents: "export default {}; export const createRequire = () => () => ({});",
      loader: "js",
    }));
  },
};

await build({
  entryPoints: [join(root, "src/harnessPage.tsx")],
  bundle: true,
  format: "esm",
  target: "es2022",
  platform: "browser",
  jsx: "automatic",
  loader: { ".wasm": "file", ".css": "css" },
  publicPath: "/",
  define: {
    "process.env.NODE_ENV": '"production"',
  },
  plugins: [nodeBuiltinsShim],
  outfile: join(dist, "harness.js"),
  logLevel: "warning",
});

writeFileSync(
  join(dist, "harness.html"),
  `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>Sprout AX Eval Harness</title>
    <style>html, body { margin: 0; padding: 0; }</style>
  </head>
  <body>
    <div id="root"></div>
    <script type="module" src="/harness.js"></script>
  </body>
</html>
`,
  "utf8",
);

// 2. Bundle Node CLI runner
await build({
  entryPoints: [join(root, "src/cli.ts")],
  bundle: true,
  format: "esm",
  target: "node24",
  platform: "node",
  packages: "external",
  outfile: join(dist, "cli.mjs"),
  logLevel: "warning",
});
