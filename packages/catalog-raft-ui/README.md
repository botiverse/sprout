# @genui/catalog-raft-ui

The raft-ui catalog for Sprout / genui: what an agent may render (data), how the web
draws it (React, `@botiverse/raft-ui` 0.102.2), and the guide an agent is given.

```ts
import { RAFT_UI_CATALOG, RAFT_UI_RENDERERS, agentGuide } from "@genui/catalog-raft-ui";
import { RAFT_UI_CATALOG } from "@genui/catalog-raft-ui/catalog";   // the data alone: no React, no raft-ui

<SproutSurface engine={prepared} surfaceId="todos" catalog={RAFT_UI_CATALOG} components={RAFT_UI_RENDERERS} source={source} />
const text = agentGuide(RAFT_UI_CATALOG, { profile: "portable/1" });   // Markdown for the agent's prompt
```

| Export | What it is |
|---|---|
| `RAFT_UI_CATALOG` | A `Catalog` of `@genui/protocol`: id `raft-ui`, version `0.102.2+1` (the raft-ui release, `+` this catalog's own revision). 32 components (`RAFT_UI_COMPONENTS`: Stack, Row, Grid, Box, Text, Heading, Divider, Button, Badge, Card and its five parts, Input, Checkbox, Switch, Tabs and its three parts, Progress, Table and its five parts, Avatar, Separator, Link) and 10 SVG elements beyond the portable primitives (`RAFT_UI_SVG_EXTRAS`: ellipse, line, polyline, polygon, tspan, defs, radialGradient, clipPath, mask, title). Props, events and children rules are the prototype registry's, unchanged. |
| `RAFT_UI_RENDERERS`, `createRaftUiComponents(options)` | Catalog name -> React component, one for every entry (a test keeps the two lists equal). `options.progressLabel`: the accessible name of a Progress without a label (default "Progress"; the prototype took it from the app's translations). |
| `agentGuide(catalog, options)`, `componentReference(catalog)`, `elementReference(catalog)` | The prototype's AGENT_GUIDE.md as a function of a catalog and a profile. The component list (and, under `portable/1`, the element list) is written from the catalog; tests parse it back and compare. `options`: `profile`, `catalogName`, and the host's own sentences for how a block is written, what happens to shared state and what `raft.reply` does (defaults: the prototype's, i.e. Raft's). |

## The profile decides what a lower-case tag is

- `portable/1` (default): `div`, `span`, `svg`, `g`, `path`, `circle`, `rect`, `text`,
  `linearGradient`, `stop` are the protocol's portable primitives (their schema is the
  protocol's, drawn by the renderer). The 10 SVG extras of this catalog are catalog
  components (kind "c"), allowed only inside `<svg>`. Every other tag is refused.
- `web-open/1`: every lower-case tag is the element itself under the validator's floor;
  the SVG entries of this catalog are not consulted.

## CSS: the host loads raft-ui's, this package ships none

The layout primitives of this catalog (Stack, Row, Grid, Box, Text, Heading) use inline
styles only. The raft-ui components are styled by raft-ui's stylesheet, which is built
with Tailwind CSS v4 utilities that must be generated from raft-ui's own files. A host
that does not already use raft-ui adds, in its Tailwind entry stylesheet:

```css
@import "tailwindcss";
@import "@botiverse/raft-ui/styles.css";
/* Relative to this CSS file; it must resolve to the installed package. */
@source "../node_modules/@botiverse/raft-ui/dist/**/*.{js,mjs}";
```

(`styles.css` imports raft-ui's `foundation.css`: the theme variables this catalog's
`Text` tones use, `--foreground-muted`, `--danger-strong`, `--success-strong`. Optional:
`@botiverse/raft-ui/fonts.css`.) Put `class="light"` or `class="dark"` on the root to pick
a mode. Nothing of raft-ui's CSS is copied here. Without it the components still work
(they are Base UI underneath) and look unstyled.

`react` and `react-dom` ^19 are peer dependencies (raft-ui 0.102.2 requires ^19; it also
lists `@babel/parser` as a peer, which only its lint entry uses).

## Differences from the prototype's registry.tsx

- Tailwind classes of the wrappers' own markup became inline styles; `Grid` folds with
  `repeat(auto-fit, minmax(...))` instead of a container query in a stylesheet.
- `Input` uses the renderer's input-method guard (`useTextInputGuard`).
- `Checkbox` / `Switch` hand `true` / `false` to the guest (raft-ui's `indeterminate` is `false`).
- `Link` does not open anything itself: the surface stops the click and calls the host's `openLink`.
- The SVG root and the eight primitive SVG tags are not here (the renderer draws the primitives).
- `react-intl` is gone (one string, see `progressLabel`).
