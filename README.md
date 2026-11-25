# Sprout

A minimal, host-agnostic library that compiles agent-authored React/JSX (streaming or complete), runs it synchronously inside a hardened **QuickJS** sandbox with a mini-React runtime, sanitizes the emitted **JSON UI tree**, and renders it natively with **arbitrary safe HTML, CSS, SVG, and host-registered React components**.

## Architecture

```
JSX / TSX (streaming or complete)
   │
   ▼  @sprout/compiler     Tolerant streaming JSX/TSX -> JS compiler
   │
   ▼  @sprout/core         QuickJS mini-React -> JSON VNode tree -> Security sanitizer
   │
   ▼  @sprout/react        React renderer (<Sprout> interactive + @sprout/react/tree zero-QuickJS)
```

One TypeScript core and renderer serves Web directly and Mobile (Android/iOS) via a sandboxed offline WebView — giving **100% arbitrary HTML/CSS/SVG parity** across all platforms with zero dual-renderer maintenance.

## Packages

| Package | Responsibility |
| --- | --- |
| `@sprout/compiler` | Tolerant incremental streaming JSX/TSX compiler + strict compilation with source positions |
| `@sprout/core` | QuickJS-WASM (+ asm.js fallback) mini-React runtime, frozen `host.*` bridge, CSS/URL/HTML sanitizer, `SproutSurface` |
| `@sprout/react` | `<Sprout>` interactive component + `@sprout/react/tree` zero-QuickJS static/historical renderer + IME guard + CSS theme tokens |
| `@sprout/catalog-raft-ui` | Optional Raft UI component registry and concise LLM authoring guide |
| `@sprout/playground` | Standalone multi-chat Playground package (Vite web app + HTTP/WebSocket server + DevLab + multi-DS switching) |

## Quick Usage

```tsx
import { Sprout } from "@sprout/react";
import { RAFT_UI_COMPONENTS } from "@sprout/catalog-raft-ui";

<Sprout
  source={jsxCode}
  streaming={isStreaming}
  components={RAFT_UI_COMPONENTS}
  theme="light"
  sharedState={state}
  onSharedStateChange={setState}
  onDraft={(text) => setComposer(text)}
  onSend={(payload) => submitToAgent(payload)}
  onOpenLink={(url) => window.open(url, "_blank", "noopener,noreferrer")}
/>;
```

For static cards or chat history snapshots (zero QuickJS bytes loaded):

```tsx
import { SproutTree } from "@sprout/react/tree";

<SproutTree frame={savedFrame} components={RAFT_UI_COMPONENTS} readOnly />;
```

## Sandbox Host API

Inside agent-authored JSX, React hooks (`useState`, `useEffect`, `useMemo`, `useRef`, `useReducer`, `useCallback`, `useSharedState`, `useChatContext`, `useReducedMotion`) and the frozen `host` global are available without imports:

- `host.chat.draft(text)` — fill the host composer so the reader can review/edit before sending
- `host.chat.send({ text?, action?, data? })` — submit a visible reply (`text`) or quiet structured action (`action` + `data`) behind a host confirmation gate
- `host.openLink(url)` — ask the host to open an `http(s)` URL

Strict origin enforcement ensures only real user event handlers can trigger `host.*` or `useSharedState` writes; render, module, effect, and timer bodies can only update local state.

## Development

```bash
pnpm install
pnpm build
pnpm test
pnpm typecheck
pnpm lint
pnpm dev
```
