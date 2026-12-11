# @sprout-build/protocol

Shared-state protocol, viewer projection, plain-text fallback, and VNode/HTML/CSS/SVG sanitization allowlists for Sprout V2. Pure TypeScript with zero DOM or Node runtime dependencies.

## Entry Points

- `@sprout-build/protocol` — Declarative `shared` state schema validation, reducer (`applySharedOp`), optimistic projection, wake triggers, per-viewer visibility/privacy projection, plain-text fallback, and VNode sanitization helpers.
- `@sprout-build/protocol/vnode` — Lightweight HTML/CSS/SVG allowlists, CSS scoping (`scopeCss`), SVG reference graph analysis (`analyzeSvgRefGraph`), and VNode frame inspection (zero reducer/shared-state overhead).
- `@sprout-build/protocol/stream` — Wire protocol types for streaming Sprout frames and shared-state updates.
- `@sprout-build/protocol/vectors/*` — Conformance test vectors for cross-host and mobile implementations.

## License

MIT — see [LICENSE](./LICENSE).
