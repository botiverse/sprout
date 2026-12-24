# Sprout

A minimal, host-agnostic library that compiles agent-authored React/JSX (streaming or complete), extracts declarative shared-state schemas at zero runtime cost, runs UI code synchronously inside a hardened **QuickJS-WASM** sandbox with a micro-React runtime, sanitizes the emitted **JSON VNode tree**, and renders it natively with **allowlisted HTML, CSS, inline SVG, and host-registered React catalog components**.

## Architecture

```
JSX / TSX (streaming or complete)
   │
   ▼  @sprout-build/protocol     Declarative shared-state reducer, wake triggers, VNode/CSS/SVG allowlists
   │
   ▼  @sprout-build/compiler     Tolerant streaming JSX/TSX -> JS compiler + zero-QuickJS header extractor
   │
   ▼  @sprout-build/core         QuickJS-WASM micro-React runtime -> VNode sanitizer -> SandboxPool
   │
   ▼  @sprout-build/react        <SproutView> lazy-hydrating view + @sprout-build/react/static zero-QuickJS renderer
```

One TypeScript core and renderer serves Web directly and Mobile (Android/iOS) via a sandboxed offline WebView — giving **100% arbitrary allowlisted HTML/CSS/SVG parity** across all platforms with zero dual-renderer maintenance.

## Packages

| Package | Responsibility |
| --- | --- |
| `@sprout-build/protocol` | Declarative `shared` state reducer, `wake` triggers, viewer projection, plain-text fallback, public HTML/CSS/SVG allowlists |
| `@sprout-build/compiler` | Tolerant incremental streaming JSX/TSX compiler + zero-QuickJS static declaration extractor (`@sprout-build/compiler/extract`) |
| `@sprout-build/core` | QuickJS-WASM micro-React runtime, frozen `host.*` bridge, V2 VNode/CSS/URL sanitizer, `SproutRuntime`, `SandboxPool`, AX contract |
| `@sprout-build/react` | `<SproutView>` lazy-hydrating renderer + `@sprout-build/react/static` zero-QuickJS renderer + `createComponentRegistry()` thin-passthrough registration + `<HostSecretInput>` |
| `@sprout-build/mobile-shell` | Sandboxed offline WebView rendering shell bundle (`sprout-shell.js` / `sprout-shell.html` / `manifest.json`) for Android WebView and iOS WKWebView |
| `@sprout-build/playground` | Standalone multi-chat V2 Playground (Vite web app + HTTP/WebSocket server + Debug Inspector + thin-passthrough Pika/Raft-UI/ECharts/Canvas/Mermaid + Multi-CDN) |

## Quick Usage

```tsx
import { Button, Card } from "@pika-lab/react";
import { createComponentRegistry } from "@sprout-build/react/registry";
import { SproutView } from "@sprout-build/react/view";

const registry = createComponentRegistry({
  version: "pika@1",
  includeHostSecretInput: true,
  components: { Card, Button },
});

<SproutView
  messageId={messageId}
  source={jsxCode}
  streaming={isStreaming}
  catalog={registry.catalog}
  actor={viewerActor}
  snapshot={viewerSnapshot}
  theme="light"
  onSharedOp={(op) => submitOpToServer(op)}
  onDraft={(text) => setComposer(text)}
  onOpenLink={(url) => window.open(url, "_blank", "noopener,noreferrer")}
/>;
```

For cached static cards or chat history snapshots (zero QuickJS bytes loaded):

```tsx
import { SproutStaticView } from "@sprout-build/react/static";

<SproutStaticView frame={savedSnapshot} catalog={registry.catalog} readOnly />;
```

## Sandbox Host API

Inside agent-authored JSX, React hooks (`useState`, `useEffect`, `useMemo`, `useRef`, `useReducer`, `useCallback`, `useShared`, `useChatContext`, `useHostData`, `useReducedMotion`, `useColorScheme`) and the frozen `host` global are available without imports:

- `export const shared = { ... }` — declarative shared state (`field`, `perUser`, `set`, `list`, `counter`, `stage`) extracted statically at the file header
- `export const wake = [...]` — explicit agent wake rules (default: quiet)
- `useShared(name)` — read viewer-projected shared state and emit typed operations inside user event handlers
- `host.chat.draft(text)` — fill the host composer so the reader can review/edit before sending
- `host.openLink(url)` — ask the host to open an `http(s)` URL
- `host.invoke(action, params)` — ask the host to run a `HostManifest` action; returns a promise resolving to `{ ok: true, value }` (the host handler's JSON result) or `{ ok: false, error }` (denied, undeclared, rate limited, or the handler failed). Call it synchronously inside the event handler (before any other `await`); ignoring the promise keeps fire-and-forget behavior
- `useHostData()` / `host.data` — read-only (deep-frozen) JSON the host passes as `<SproutView hostData={...}>`; host updates re-render the card in place without recompiling (`host.data` is the same value as a plain getter, for helper modules that read it during render)

Hosts embedding cards in their own pages should read [Host Integration](packages/react/README.md#host-integration) (`hostData`, awaitable `host.invoke`, `framed={false}`, stable `data-sprout-node` / `data-sprout-id` anchors, and how to order global CSS resets against Sprout's `sprout-host` / `sprout-guest` cascade layers).

Strict origin enforcement ensures only real user event handlers can trigger `host.*` or `useShared` writes; render, module, effect, and timer bodies can only update local state. See [`docs/allowlist.md`](docs/allowlist.md) for the full public HTML/CSS/SVG allowlist and host-owned UI boundaries.

## Development

```bash
pnpm install
pnpm build
pnpm test
pnpm typecheck
pnpm lint
pnpm dev
```
