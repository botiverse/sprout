# Changelog

All notable changes to Sprout are documented in this file.

## [0.0.1] - 2026-12-11

Initial `0.0.1` release of the `@sprout-build/*` V2 generative UI runtime and SDK.

### Packages

- `@sprout-build/protocol` — Declarative `shared` state schema, deterministic reducer (`applySharedOp`), optimistic projection, wake triggers, viewer-scoped privacy projection, plain-text fallback, and public HTML/CSS/SVG allowlists (`./vnode`) with cross-platform conformance vectors.
- `@sprout-build/compiler` — Tolerant incremental streaming JSX/TSX compiler (vendored Sucrase 3.35.1 parser fork with deterministic counting-only compile budgets, hoisted JSX cell caching, and zero-exec static header extraction via `./extract`).
- `@sprout-build/core` — Hardened QuickJS-WASM micro-React runtime with frozen `host.*` bridge, V2 VNode/CSS/SVG sanitizer, LRU `SandboxPool`, `SproutRuntime`, multi-CDN module resolver (`esm.sh` / `jsDelivr` / `unpkg` / `cdnjs`), `selfCheckSprout` verification harness, and agent-experience (AX) semantic view & diagnostic contracts (`./ax`).
- `@sprout-build/react` — Lazy-hydrating `<SproutView>` (`./view`), zero-QuickJS static renderer (`./static`), thin-passthrough `createComponentRegistry()` & `<HostSecretInput>` (`./registry`), and host text sanitizer (`./host-text`).
- `@sprout-build/mobile-shell` — Offline WebView rendering shell bundle (`./sprout-shell.js`, `./sprout-shell.html`, `./manifest.json`) with zero unsafe DOM sinks, strict nonce CSP, IME input guard, and resize reporting.

### Packaging & Release Engineering

- All 5 published packages ship clean ESM + TypeScript declarations with explicit `.js` relative specifiers across emitted `.d.ts` files (verified under both `moduleResolution: "nodenext"` and `"bundler"`).
- Automated OIDC Trusted Publishing via `.github/workflows/publish.yml` on `v*` tags (zero stored `NPM_TOKEN`).
