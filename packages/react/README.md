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

### Stable element anchors (`nodeIds`)

Every rendered element has a stable VNode id: a key path such as `n0:r:n2:k_42` that depends on the component tree and author `key`s, not on sibling position, so it survives re-renders, reloads, and reordering of keyed items. Opt in with `<SproutView nodeIds>` (or `<SproutStaticView nodeIds>`) to write it to the DOM as `data-sprout-node` on every HTML/SVG element (host-registered components are not annotated), then resolve it with the helpers exported from `@sprout-build/react` and `@sprout-build/react/view` (kept out of `/static` to hold its bundle budget):

```ts
import { findSproutNode, getSproutNodeId } from "@sprout-build/react/view";

const id = getSproutNodeId(event.target as Element); // nearest annotated element, e.g. "n0:r:n2:k_42"
const el = findSproutNode(hostWrapper, id);            // Element | null
```

### Author ids (`data-sprout-id`, `toDomId` / `fromDomId`)

Author-written `id`s are scoped twice in the DOM (per runtime session and per mount, e.g. `sp_3f…_r1_spv2_4_email`) so cards can never collide with each other or with host ids; `<label htmlFor>`, `aria-*` id refs, `href="#id"`, and SVG `url(#id)` are rewritten consistently. The scoped value is not stable across reloads, so every element with an author id also carries the author's own id as `data-sprout-id="email"` (always on). Helpers:

```ts
import { findSproutElement, fromDomId, getSproutAuthorId, toDomId } from "@sprout-build/react/view";

findSproutElement(container, "email"); // Element | null (stable across reloads)
getSproutAuthorId(element);            // "email" | null
toDomId(container, "email");           // current scoped DOM id, e.g. for building a URL fragment
fromDomId(container, element.id);      // "email"
```

Frames and static snapshots carry the runtime prefix as `idScope` so the author id is recovered exactly (snapshots saved by older versions fall back to stripping the default `spv2_<n>_` prefix).

### Live host data (`hostData` + `useHostData()`)

Pass live page data as JSON instead of splicing it into `source`:

```tsx
<SproutView source={agentJsx} hostData={{ streams, since, decisions }} />
```

```jsx
// agent-authored card
export default function Board() {
  const data = useHostData(); // deep-frozen JSON, or null when unset
  return <ul>{data.streams.prs.items.map((pr) => <li key={pr._key}>{pr.title}</li>)}</ul>;
}
```

- Changing `hostData` re-renders the card in place (local `useState` survives); the source is not recompiled. Values are compared by serialized JSON, so passing a new object with equal content does nothing.
- `host.data` returns the same value from a getter, for helper code outside components (read it during render, not at module top level, to see updates).
- Size is bounded separately from the 512 KB source budget: `SPROUT_WORKLOAD_LIMITS.maxHostDataChars` (1 MiB of serialized JSON; `SproutRuntime` option `maxHostDataChars`). Oversized or unserializable values are dropped (the guest sees `null`) with a `RESOURCE_BLOCKED` diagnostic.

### Host action results (`onHostAction` + `await host.invoke()`)

`onHostAction` may return a value or a promise; guest code can await the outcome to show "sent" / "confirmed" / error states:

```tsx
<SproutView
  manifest={{ hostId: "ottie", actions: { "ottie.ask": { description: "Ask the agent", params: { text: "string" }, maxPerEvent: 1 } } }}
  onHostAction={async (action, params) => {
    if (action === "ottie.ask") return api.ask(params); // value must be JSON (<= 64 KiB)
    throw new Error(`Unknown action ${action}`);
  }}
/>
```

```jsx
// agent-authored card
<button onClick={async () => {
  setStatus("sending");
  const r = await host.invoke("ottie.ask", { text }); // { ok: true, value } | { ok: false, error }
  setStatus(r.ok ? "sent" : r.error);
}}>Ask</button>
```

- Manifest validation and per-event limits (`maxPerEvent`, `maxHostActionsPerDispatch`) are unchanged; a rejected call resolves `{ ok: false, error }` immediately instead of reaching the host.
- `host.invoke()` must be called synchronously inside a user event handler; calls from render, effects, timers, or code after an `await` resolve `{ ok: false }`.
- A thrown error or rejected promise resolves `{ ok: false, error: message }`; a non-JSON or oversized result resolves `{ ok: false }` too. Results arriving after the card unmounted or its sandbox was evicted are dropped.
- Existing fire-and-forget handlers (returning nothing) keep working; the guest promise resolves `{ ok: true }`.

### Host CSS and cascade layers

Sprout already injects its stylesheets into two named cascade layers, declared in this order:

| Layer / origin | What | Where |
| --- | --- | --- |
| `@layer sprout-host` | Base defaults inside cards (`box-sizing`, media `max-width`, `touch-action`; zero-specificity `:where()` selectors) | `<style href="sp-frame" precedence="sprout">`, hoisted to `<head>` by React 19 |
| `@layer sprout-guest` | The card author's own `<style>` (scoped to `.sp_<…>_root`) | Inside the card, after `@layer sprout-host,sprout-guest;` |
| unlayered | Frame chrome (`[data-sprout-frame]`, label/status/footer rows) | Same `sp-frame` sheet; not rendered with `framed={false}` |
| inline `style` | Card `style={{…}}` props and theme variables (`--sprout-*`) | Element attributes |

Per CSS Cascade Level 5, **any unlayered host rule beats every layered rule, whatever its specificity**. A global reset such as `button { all: unset }` or `table { border-collapse: separate }` therefore overrides the card author's `<style>` rules. (Card inline styles still win.) Sprout cannot fix this from its side: putting its CSS in any layer, `@layer sprout` included, keeps it below unlayered host CSS, and moving it out of layers would let card CSS compete with host CSS by specificity and override host layers that hosts rely on today. Instead, keep host resets out of cards in one of two ways:

1. **Put resets in a layer ordered before Sprout's** (recommended). Pin the order once at the very top of the first stylesheet the page loads, so it holds no matter when Sprout's sheets are inserted:

   ```css
   @layer reset, base, sprout-host, sprout-guest;   /* host layers first, then Sprout's */
   @layer reset { button { all: unset; } table { border-collapse: separate; } }
   ```

   With Tailwind v4: `@layer theme, base, sprout-host, sprout-guest, components, utilities;` (preflight lives in `base`).

2. **Scope unlayered resets away from cards**, keeping zero specificity:

   ```css
   :where(button):not(:where([data-sprout-root] *)) { all: unset; }
   ```

Avoid `!important` in resets: important declarations in earlier layers beat later layers, including card styles.

Host-wide defaults that should apply to card content but still yield to the card author (fonts, heading sizes, link colors) belong in a host layer ordered before `sprout-guest`, e.g. `.my-card :where(h2) { … }` inside `@layer my-card-base`.

## Peer Dependencies

- `react` `^19`
- `react-dom` `^19`

## License

MIT — see [LICENSE](./LICENSE).
