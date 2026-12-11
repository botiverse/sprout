import { build } from "esbuild";
import { rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
rmSync(join(root, "dist"), { recursive: true, force: true });
const reactExternal = ["react", "react-dom", "react/jsx-runtime"];
const fullExternal = [
  ...reactExternal,
  "@sprout-build/core",
  "@sprout-build/core/types",
  "@sprout-build/protocol",
  "@sprout-build/protocol/vnode",
];

await Promise.all([
  // Full package entry (Sprout V2)
  build({
    entryPoints: [join(root, "src/index.ts")],
    bundle: true,
    format: "esm",
    target: "es2022",
    platform: "neutral",
    jsx: "automatic",
    external: fullExternal,
    outfile: join(root, "dist/index.js"),
    logLevel: "warning",
  }),
  // V2 lazy-hydrating view entry: dynamically imports `@sprout-build/core` only on hydration.
  build({
    entryPoints: [join(root, "src/view.ts")],
    bundle: true,
    format: "esm",
    target: "es2022",
    platform: "neutral",
    jsx: "automatic",
    external: [...reactExternal, "@sprout-build/core", "@sprout-build/protocol", "@sprout-build/protocol/vnode"],
    outfile: join(root, "dist/view.js"),
    logLevel: "warning",
  }),
  // Zero-QuickJS V2 static subpath (`@sprout-build/react/static`, budget <= 7.8 KB br / 8.8 KB gz):
  // MUST NEVER import `@sprout-build/core` or `@sprout-build/compiler`.
  build({
    entryPoints: [join(root, "src/static.ts")],
    bundle: true,
    minify: true,
    charset: "utf8",
    format: "esm",
    target: "es2022",
    platform: "neutral",
    jsx: "automatic",
    external: [...reactExternal, "@sprout-build/protocol/vnode"],
    outfile: join(root, "dist/static.js"),
    logLevel: "warning",
  }),
  // Zero-QuickJS shared host text sanitizer & confirm-label rules (`@sprout-build/react/host-text`)
  build({
    entryPoints: [join(root, "src/hostText.ts")],
    bundle: true,
    minify: true,
    format: "esm",
    target: "es2022",
    platform: "neutral",
    outfile: join(root, "dist/hostText.js"),
    logLevel: "warning",
  }),
  // Zero-QuickJS thin-passthrough component registry, portal bridge & `<HostSecretInput>` (`@sprout-build/react/registry`)
  build({
    entryPoints: [join(root, "src/registry.tsx")],
    bundle: true,
    format: "esm",
    target: "es2022",
    platform: "neutral",
    jsx: "automatic",
    external: [...reactExternal, "@sprout-build/protocol", "@sprout-build/protocol/vnode"],
    outfile: join(root, "dist/registry.js"),
    logLevel: "warning",
  }),
]);
