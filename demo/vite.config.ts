import { fileURLToPath } from "node:url";
import tailwindcss from "@tailwindcss/vite";
import { defineConfig } from "vite";

// The demo is built from the packages' SOURCES (the same aliases their tests use), so
// `pnpm --filter demo dev` needs no `pnpm -r run build` first. Nothing else is aliased:
// the page imports only the extracted packages and this repository's fixtures.
const src = (name: string) => fileURLToPath(new URL(`../packages/${name}/src/index.ts`, import.meta.url));
export default defineConfig({
  plugins: [tailwindcss()],
  resolve: {
    alias: {
      "@genui/compiler": src("compiler"),
      "@genui/protocol": src("protocol"),
      "@genui/runtime": src("runtime"),
      "@genui/session": src("session"),
      "@genui/validator": src("validator"),
      "@genui/renderer-react/tree": fileURLToPath(new URL("../packages/renderer-react/src/tree.ts", import.meta.url)),
      "@genui/renderer-react": src("renderer-react"),
      "@genui/catalog-raft-ui": src("catalog-raft-ui"),
      "@sprout-ui/state-action": src("state-action"),
    },
  },
  // demo-server (127.0.0.1:8787 unless SPROUT_PORT says otherwise): the page calls /api on its own origin.
  server: { proxy: { "/api": { target: `http://127.0.0.1:${process.env.SPROUT_PORT ?? "8787"}`, changeOrigin: false, ws: true } } },
  oxc: { jsx: { runtime: "automatic" } },
  build: { target: "es2022", sourcemap: false },
});
