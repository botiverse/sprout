import { fileURLToPath } from "node:url";
import tailwindcss from "@tailwindcss/vite";
import { defineConfig } from "vite";

const pkg = (rel: string) => fileURLToPath(new URL(`../${rel}`, import.meta.url));

export default defineConfig({
  plugins: [tailwindcss()],
  resolve: {
    alias: {
      "@sprout-build/protocol/vnode": pkg("protocol/src/vnode.ts"),
      "@sprout-build/protocol/stream": pkg("protocol/src/stream.ts"),
      "@sprout-build/protocol": pkg("protocol/src/index.ts"),
      "@sprout-build/compiler/extract": pkg("compiler/src/extract.ts"),
      "@sprout-build/compiler": pkg("compiler/src/index.ts"),
      "@sprout-build/core/ax": pkg("core/src/ax.ts"),
      "@sprout-build/core/types": pkg("core/src/types.ts"),
      "@sprout-build/core": pkg("core/src/index.ts"),
      "@sprout-build/react/static": pkg("react/src/static.ts"),
      "@sprout-build/react/host-text": pkg("react/src/hostText.ts"),
      "@sprout-build/react/registry": pkg("react/src/registry.tsx"),
      "@sprout-build/react/view": pkg("react/src/view.ts"),
      "@sprout-build/react": pkg("react/src/index.ts"),
    },
  },
  server: {
    proxy: {
      "/api": { target: `http://127.0.0.1:${process.env.SPROUT_PORT ?? "8787"}`, changeOrigin: false, ws: true },
    },
  },
  oxc: { jsx: { runtime: "automatic" } },
  build: {
    outDir: "dist/web",
    emptyOutDir: true,
    target: "es2022",
    sourcemap: false,
  },
});
