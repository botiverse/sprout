# @sprout-build/react

Host-agnostic React renderer for Sprout V2: lazy-hydrating `<SproutView>`, zero-QuickJS static renderer (`@sprout-build/react/static`), thin-passthrough component registry (`@sprout-build/react/registry`), and `<HostSecretInput>`.

## Entry Points

- `@sprout-build/react` — Full React integration (`SproutView`, `SproutStaticView`, `SproutFallbackView`, `createComponentRegistry`, `HostSecretInput`, `initEngine`, `getEngine`).
- `@sprout-build/react/view` — Lazy-hydrating `<SproutView>` that dynamically imports `@sprout-build/core` only when interactive execution is needed.
- `@sprout-build/react/static` — Zero-QuickJS static VNode renderer (`SproutStaticView`, `SproutFallbackView`, `renderStaticTree`) for cached history frames and SSR.
- `@sprout-build/react/registry` — Thin-passthrough `createComponentRegistry()`, portal bridge, and `<HostSecretInput>` secret vault input.
- `@sprout-build/react/host-text` — Zero-QuickJS host text sanitizer and confirmation-label helpers.

## Peer Dependencies

- `react` `^19`
- `react-dom` `^19`

## License

MIT — see [LICENSE](./LICENSE).
