# @sprout-build/react

Host-agnostic React renderer for Sprout V2: lazy-hydrating `<SproutView>`, zero-QuickJS static renderer (`@sprout-build/react/static`), thin-passthrough component registry (`@sprout-build/react/registry`), and `<HostSecretInput>`.

## Entry Points

- `@sprout-build/react` — Full React integration (`SproutView`, `SproutStaticView`, `SproutFallbackView`, `createComponentRegistry`, `HostSecretInput`, `initEngine`, `getEngine`).
- `@sprout-build/react/view` — Lazy-hydrating `<SproutView>` that dynamically imports `@sprout-build/core` only when interactive execution is needed.
- `@sprout-build/react/static` — Zero-QuickJS static VNode renderer (`SproutStaticView`, `SproutFallbackView`, `renderStaticTree`) for cached history frames and SSR.
- `@sprout-build/react/registry` — Thin-passthrough `createComponentRegistry()`, portal bridge, and `<HostSecretInput>` secret vault input.
- `@sprout-build/react/host-text` — Zero-QuickJS host text sanitizer and confirmation-label helpers.

## Host Integration

### Frameless rendering (`framed={false}`)

`<SproutView framed={false}>` (and `<SproutStaticView framed={false}>`) skips the built-in card chrome (border, label header, body padding) and renders only the content box, so a host can place the card inside its own card or page layout without overriding Sprout's internal styles:

```
[data-sprout-unframed]          theme variables (--sprout-*), className/style
  [data-sprout-content]         containment wall (contain: layout style paint; overflow: clip)
    [data-sprout-root]          the card's rendered tree
  ...status / footer rows       host notices (pending, conflicts, undo, stage confirm) when present
```

`label` is ignored when unframed. Host status/footer rows still render (as unstyled siblings after `[data-sprout-content]`) whenever there is something to show, because they carry user-facing shared-state controls.

## Peer Dependencies

- `react` `^19`
- `react-dom` `^19`

## License

MIT — see [LICENSE](./LICENSE).
