import { fileURLToPath } from "node:url";
import tailwindcss from "@tailwindcss/vite";
import { defineConfig } from "vite";

const pkg = (rel: string) => fileURLToPath(new URL(`../${rel}`, import.meta.url));

export default defineConfig({
  plugins: [tailwindcss()],
  resolve: {
    alias: {
      "@sprout/protocol/vnode": pkg("protocol/src/vnode.ts"),
      "@sprout/protocol": pkg("protocol/src/index.ts"),
      "@sprout/compiler/extract": pkg("compiler/src/extract.ts"),
      "@sprout/compiler": pkg("compiler/src/index.ts"),
      "@sprout/core/ax": pkg("core/src/ax.ts"),
      "@sprout/core/types": pkg("core/src/types.ts"),
      "@sprout/core": pkg("core/src/index.ts"),
      "@sprout/react/static": pkg("react/src/static.ts"),
      "@sprout/react/host-text": pkg("react/src/hostText.ts"),
      "@sprout/react/registry": pkg("react/src/registry.tsx"),
      "@sprout/react/view": pkg("react/src/view.ts"),
      "@sprout/react": pkg("react/src/index.ts"),
      "@sprout/catalog-raft-ui/policy": pkg("catalog-raft-ui/src/policy.ts"),
      "@sprout/catalog-raft-ui/guide": pkg("catalog-raft-ui/src/guide.ts"),
      "@sprout/catalog-raft-ui": pkg("catalog-raft-ui/src/index.ts"),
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
