# Changelog

All notable changes to Sprout are documented in this file.

## [0.0.1] - 2026-12-11

Initial `0.0.1` release of the Sprout V2 generative UI runtime and SDK.

### Highlights

- **Protocol (`protocol`)**: Declarative `shared` state schema, deterministic reducer (`applySharedOp`), optimistic projection, wake triggers, viewer-scoped privacy projection, plain-text fallback, and public HTML/CSS/SVG allowlists (`./vnode`) with cross-platform conformance vectors.
- **Compiler (`compiler`)**: Tolerant incremental streaming JSX/TSX compiler (vendored Sucrase 3.35.1 parser fork with deterministic counting-only compile budgets, hoisted JSX cell caching, and zero-exec static header extraction via `./extract`).
- **Core (`core`)**: Hardened QuickJS-WASM micro-React runtime with frozen `host.*` bridge, V2 VNode/CSS/SVG sanitizer, LRU `SandboxPool`, `SproutRuntime`, multi-CDN module resolver (`esm.sh` / `jsDelivr` / `unpkg` / `cdnjs`), `selfCheckSprout` verification harness, and agent-experience (AX) semantic view & diagnostic contracts (`./ax`).
- **React (`react`)**: Lazy-hydrating `<SproutView>` (`./view`), zero-QuickJS static renderer (`./static`), thin-passthrough `createComponentRegistry()` & `<HostSecretInput>` (`./registry`), and host text sanitizer (`./host-text`).
- **Mobile Shell (`mobile-shell`)**: Offline WebView rendering shell bundle (`sprout-shell.js` / `sprout-shell.html` / `manifest.json`) with zero unsafe DOM sinks, strict nonce CSP, IME input guard, and resize reporting.
- **Packaging**: ESM + TypeScript declarations with explicit `.js` relative specifiers across all emitted `.d.ts` files (verified under both `moduleResolution: "bundler"` and `"nodenext"`).
