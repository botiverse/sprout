# Changelog

All notable changes to Sprout are documented in this file.

## [Unreleased]

### Added
- **`framed={false}` on `<SproutView>` (`@sprout-build/react`, #83):** Renders only the themed, contained content box (`[data-sprout-unframed]` > `[data-sprout-content]` > `[data-sprout-root]`) without the frame border, label header, or body padding, so hosts can embed cards in their own chrome without overriding internal class names. `<SproutStaticView framed={false}>` / `<SproutFallbackView framed={false}>` now render the same box (previously a bare fragment without theme variables or the `[data-sprout-content]` containment wall), and also keep `status` / `footer` rows as unstyled siblings.
- **Opt-in stable node ids in the DOM (`@sprout-build/react`, #82):** `<SproutView nodeIds>` / `<SproutStaticView nodeIds>` (and `renderStaticTree(..., { nodeIds: true })`) write each HTML/SVG element's stable VNode id to `data-sprout-node`. New helpers `findSproutNode(container, nodeId)`, `getSproutNodeId(element)`, and `SPROUT_NODE_ATTR` are exported from `@sprout-build/react` and `/view`.
- **Stable author-id mapping (`@sprout-build/react`, `@sprout-build/core`, `@sprout-build/protocol`, #85):** Elements with an author-written `id` now also render `data-sprout-id="<author id>"` next to the scoped DOM `id`. New helpers `findSproutElement(container, authorId)`, `getSproutAuthorId(element)`, `toDomId(container, authorId)`, `fromDomId(container, domId)`, and `SPROUT_ID_ATTR` (from `@sprout-build/react` and `/view`). `V2SurfaceFrame` and `StaticTreeSnapshot` gain an optional `idScope` (the runtime's author-id prefix, propagated by `toStaticTreeSnapshot`) so renderers recover author ids exactly.
- **Live host data (`@sprout-build/core`, `@sprout-build/react`, #81):** New `<SproutView hostData={json}>` prop (and `SproutRuntime` option `hostData` / method `setHostData(value)`) feeds JSON to guest code, read via the new global hook `useHostData()` or the `host.data` getter (deep-frozen). Changes re-render in place without recompiling (compared by serialized JSON; `memo()` components are refreshed too). Bounded by its own limit `SPROUT_WORKLOAD_LIMITS.maxHostDataChars` (1 MiB, overridable via `maxHostDataChars`), separate from the source budget; rejected values clear the data and emit a `RESOURCE_BLOCKED` diagnostic.
- **Awaitable host actions (`@sprout-build/core`, `@sprout-build/react`, #84):** `host.invoke(action, params)` now returns a promise resolving to `{ ok: true, value }` or `{ ok: false, error }`. `onHostAction` (React prop and `SproutRuntimeCallbacks`) may return a value or a promise; its JSON result (<= 64 KiB) is delivered to the awaiting guest code, and throws/rejections become `{ ok: false, error }`. Manifest validation and per-event rate limits are unchanged; rejected calls resolve `{ ok: false }` instead of being silently dropped. New `SproutRuntimeCallbacks.onAsyncFrame(frame)` delivers the re-render after guest code resumes. Existing fire-and-forget usage is unaffected.

### Changed
- **Guest promise jobs now run (`@sprout-build/core`, #84):** QuickJS pending jobs (guest `await` continuations) are drained under the normal CPU/memory budget after each user event dispatch and after a host action result is delivered, then the card re-renders if state changed. Previously `async` event handlers never resumed after their first `await`. Resumed code runs with no privileged origin (`host.*` and `useShared` writes stay limited to the synchronous part of user event handlers).

### Documentation
- **Host CSS ordering (`@sprout-build/react`, #86):** Documented Sprout's existing cascade layers (`sprout-host` base defaults, `sprout-guest` card styles, unlayered frame chrome) and how hosts must order or scope global resets (`@layer reset, base, sprout-host, sprout-guest;`, or `:where(...):not(:where([data-sprout-root] *))`). Sprout's CSS is unchanged: unlayered host rules beat any layered CSS, so no Sprout-side layer can win over them, and un-layering card CSS would break hosts that rely on today's ordering.

## [0.0.3] - 2026-12-15

### Fixed
- **First-click silent-drop elimination (`@sprout-build/core`, `@sprout-build/react`, #79):**
  - Skipped the initial mount pass in `useSyncViewRefs`'s `cardIdentityKey` reset `useEffect` so clicks arriving between DOM commit/paint and React's passive mount effect flush are never wiped from `pendingActivationQueueRef`.
  - Tracked `syncedRuntimeRef` so clicks arriving between `runtimeRef.current = rt` and the first `updateSource()` completion keep queueing (and are not drained while `waitingOnModules`); updated `executeDispatch()` in `@sprout-build/core` so dispatching to an uncompiled or disposed runtime returns an explicit `RUNTIME_ERROR` (`replayed: false`) that surfaces `actionFailed` instead of an empty silent result.
  - Surfaced `VIEW_HOST_COPY.actionFailed` in `useRuntimeLifecycle`'s `catch` handler when `loadCore()` / `initEngine()` rejects after a user click on a warm-cached view (while preserving retry on the next click).
  - Preserved `sessionEpoch` / `cardIdentityKey` and queued clicks in `SproutView` when an unresolved viewer (`""` or `"anonymous"`) finishes sign-in to a real user ID, while continuing to reset card state on real-to-real user switches, sign-out (`real -> unresolved`), or role-flag changes.

## [0.0.2] - 2026-12-12

### Security
- **Cross-card `SandboxPool` hard isolation (`@sprout-build/core`, `@sprout-build/react`, #77):** Decoupled `SandboxPool` keying from `scopeId` completely by allocating an internal, private per-runtime `poolKey` (monotonic counter + random entropy) that cannot be specified or influenced by caller options or snapshot props. Removed `detectSnapshotScopePrefix()` / `preservedScopeId` from `useRuntimeLifecycle` so snapshot content never feeds back into `SproutRuntime` options.

### Fixed
- **First-click replay on `selfCheckSprout` (`sc_`-prefixed) and fragment snapshots (`@sprout-build/react`, #77):** Replaced global JSON regex substitution in `normalizeScopePrefixesJson()` with structural VNode normalization restricted exclusively to sanitizer-scoped HTML/SVG attributes (`id`, `name` on form/details tags, `ID_LIST_HTML_ATTRS`, local `#href`, SVG paint/clip `url(#...)`, inline `style` `url(#...)`, and `<style>` ID refs), keeping body text and non-scoped props strictly compared byte-for-byte. Unwrapped `sp_frag_root` fragment snapshots during pre-hydration replay checks.
- **Mobile & WebView parity (`@sprout-build/react`, `@sprout-build/mobile-shell`, #75, #76):** Fixed React 19 `@layer sprout-guest` stylesheet hoisting in `SproutFrame`, container-responsive mobile narrow-card widths, pointer capture & ECharts tooltip confinement, narrow Mermaid alignment, and 5 `mobile-shell` WebView runtime fixes.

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
