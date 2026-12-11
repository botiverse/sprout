# @sprout-build/mobile-shell

Sandboxed offline WebView rendering shell for Sprout V2 on Android WebView and iOS WKWebView. Provides zero-`innerHTML` DOM morphing, strict nonce-pinned CSP templates, safe URL validation, IME input guards, and resize reporting.

## Entry Points & Assets

- `@sprout-build/mobile-shell` — TypeScript protocol types, `buildShellHtmlDocument`, `buildStrictShellCsp`, `MobileDomMorpher`, `MobileInputGuard`, `MobileResizeReporter`, `mountSproutShell`.
- `@sprout-build/mobile-shell/sprout-shell.js` — Pre-built minified IIFE shell bundle (checked against zero unsafe DOM sinks and <= 18 KiB gzip budget).
- `@sprout-build/mobile-shell/sprout-shell.html` — Strict nonce-placeholder HTML shell template (`__SPROUT_NONCE__`).
- `@sprout-build/mobile-shell/manifest.json` — Shell version, byte sizes, SHA-256 integrity hash, and security audit summary.

## License

MIT — see [LICENSE](./LICENSE).
