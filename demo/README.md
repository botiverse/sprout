# Sprout demo (playable page)

A Vite + React page built on the extracted packages only: `@genui/session` (`prepare`),
`@genui/renderer-react` (`SproutSurface`, the stream handle), `@genui/catalog-raft-ui`
(the catalog, its implementations), `@genui/protocol` (types) and this repository's
`test-fixtures/`. Nothing of the prototype's web app is imported. Private; no package
depends on it.

**State of verification: it was BUILT, never opened.** `vite build` succeeds (below) and
the page typechecks. The author of this step was not allowed to start a dev server or a
browser, so nothing on this page has been looked at or clicked: layout, raft-ui styling
through Tailwind, and every behaviour described here are as written and as the packages'
jsdom tests cover them, not as observed in a browser. The first person to run it should
expect to find page-level bugs.

## Run

```sh
pnpm install
pnpm --filter demo dev        # http://localhost:5173
pnpm --filter demo build      # demo/dist
```

No `pnpm -r run build` is needed first: `vite.config.ts` aliases the `@genui/*` packages
to their sources. The QuickJS WebAssembly file is a Vite asset
(`@jitl/quickjs-wasmfile-release-sync/wasm?url`) handed to `prepare({ engine: { wasmUrl } })`.
`src/styles.css` loads Tailwind v4 and raft-ui's stylesheet the way
`packages/catalog-raft-ui/README.md` says a host must.

## What is on the page

1. **Source** (left): a textarea, the samples (the fixture corpus and a few written for the
   demo), "Stream it" with chunk size 16 / 64 / 256 and four speeds, "Send whole", "Stop".
2. **A message** (right): paragraphs with three blocks between them, each in a host frame
   with the host's label.
3. **Under every block**: status, node count, frames, runtime epoch; a table of the
   session calls by kind (source / append / finish / dispatch / tick / state) with calls,
   frames, p50 / p95 / max of the session call and p95 of the React commit; the
   diagnostics the surface reported.
4. **Shared state**: block 1 is drawn twice (pane A and a viewer pane) with the same
   surface id on one in-memory store with compare-and-set. **In-memory demo, not a real
   server**: gone on reload, no identity, no permissions. A latency switch makes conflicts
   reproducible; "patch as an agent would" writes from outside the panes.
5. **Toggles**: profile `portable/1` / `web-open/1`, cells, `coalescePerFrame`. "References"
   is shown and disabled: off by default, and in this build the session turns them on
   together with cells (there is no separate switch to offer).
6. **Hostile samples** (block 3): a remote image (needs `web-open/1`), infinite loop in
   render and in a handler, huge tree, deep tree, timer flood, memory bomb, forbidden
   tags and attributes, fake system dialog via CSS, link navigation, sandbox probes, a
   source that does not compile. Each says what should happen; the block's diagnostics
   show what did.
7. **Resources** (step 5): the page's `resolveResource` adapter returns null for
   everything, so the "remote image" sample shows each image as its alt text
   (`RESOURCE_BLOCKED`) and the block is still drawn. The checkbox "allow images from the
   demo's own origin" makes the adapter return the URL unchanged for an image whose URL
   is on this page's origin (`public/demo-image.svg`); the block is made again and that
   one image loads, the other stays blocked. A real host would return its proxy's URL.
8. A block that is not live says why (a failed finish, a rejected frame, a source being
   replaced), and a streaming block says that it is a preview (step 5).

`src/modelStream.ts` is the adapter interface `ModelStream` with one implementation,
`ReplayModelStream` (a known text cut into chunks on a timer), and a TODO for a real
streaming API. **No model API is called anywhere.**

## Build result (2026-11-16, step 5, vite 8.3.8, `NODE_OPTIONS=--max-old-space-size=2048`, 1.0 s)

| File | Bytes | gzip | Loaded |
|---|---|---|---|
| `index-*.js` (the page: React, raft-ui, the seven packages, the fixtures) | 758,794 (step 4: 731,526) | 223,570 (214,642) | always |
| `index-*.css` (Tailwind + raft-ui's stylesheet) | 383,747 | 61,783 | always |
| `emscripten-module-*.wasm` (QuickJS) | 503,134 | 232,241 | always |
| `emscripten-module.browser-*.js`, `ffi-*.js` and three small chunks | 15,995 | 5,710 | always |
| `dist-*.js` + `index-*.mjs` (the asm.js build of QuickJS) | 979,166 + 1,104,470 | 326,742 + 337,800 | only when WebAssembly is refused |
| four `.webp` images (raft-ui's stylesheet refers to them; the page does not use them) | 230,112 | - | when a rule that uses them matches (never here) |

(The rows other than `index-*.js` and `index-*.css` are step 4's figures; the files have
the same names and sizes in the step 5 build where they were looked at: the wasm file,
`dist-*.js`.) `dist/` is 2.2 MB on disk, with `demo-image.svg` (336 bytes) from `public/`. The entry chunk imports raft-ui through its one barrel file;
no attempt was made to shrink it. The build printed `"use client"` directive warnings
for Base UI and lucide-react (harmless when bundling for the browser) and no errors.

## Section 12 acceptance scenarios: what this page covers

Honest reading, per row of the design's table. "Covered" would mean a person could
watch the pass condition hold on this page; nothing here is claimed as covered without
that having been seen in a browser, so the best grade below is "partly".

| Scenario | Grade | What is there | What is missing |
|---|---|---|---|
| Real model API stream + whole message | **Partly** | The same source streamed (16 / 64 / 256, four speeds) or sent whole into the same block; half tags / strings / expressions are previews; `final-invalid` is visible ("A source that does not compile") and leaves an inert picture; a duplicate segment and a gap are handled by the stream handle and the session (tests) | **No real model API** (replay only). No reconnect, no network chunk boundaries, no UTF-8 decoding across chunks. The page has no button for "resend a duplicate chunk" or "drop a chunk" |
| Cross-platform todo / form | **Partly (web only)** | Checklist and form samples with raft-ui components; the input-method guard on `Input` and on web-open `<input>` / `<textarea>`; unsupported tags show a notice | **No Kotlin anything.** Focus, keyboard and accessibility were not checked in a browser or with assistive technology |
| Two people + agent collaboration | **Partly** | Two panes on one compare-and-set store; a conflict is reported (`STATE_CONFLICT`) and the confirmed value is shown; a simulated agent patch reaches both panes and is not overlaid by a pane's unconfirmed write (step 5) | One page, one browser, memory only: nothing survives a reload; no actors, no permissions, no "unauthorised write is refused"; no agent reads the state |
| Submit and return | **Not covered** | `raft.reply` comes out as an `emitAction` effect with a request id and the confirmed state revision, and is logged | No agent is woken, no idempotent delivery, no outbox, no retry; a result cannot reach the block (the guest has no `useAction`) |
| Coexistence | **Partly** | Ordinary paragraphs and several blocks in one message; a failing block does not affect its neighbours (also a jsdom test) | No prepare / approval / question cards, no Artifact, no send path, no old-client fallback |
| Free creation and modules | **Partly** | Catalog components, custom HTML / CSS / SVG under `web-open/1`, animation by timers, frames and CSS | **No esm.sh, no module loading at all**: an `import` compiles to `require(...)` with its bindings and the guest still rejects every module (sample "import") |
| Hostile / runaway code | **Partly** | Loop (render, handler), memory, timer flood, huge and deep tree, CSS overlay and global CSS, forbidden tags / attributes / URLs, link navigation, a timer that tries to open a link, stale handlers after a new source | No Promise flood sample (the host never runs promise jobs, so `then` callbacks do not run at all); resource exfiltration: the "remote image" sample and the own-origin toggle (step 5), never watched in a browser's network panel; no "unauthorised state / action" (there are no permissions to violate); **no control run with a defence removed** |
| Lifecycle and performance | **Partly** | Per-call timing readout per block; timers stop off screen and in a hidden tab; unmount disposes (tests); toggles remount surfaces | Desktop browser only and never measured by the author; no cold / warm split, no N-block run, no scroll test, no memory or handle-release record, no Android |

## Files

| File | What it is |
|---|---|
| `src/App.tsx` | The page: editor, toggles, the message with its blocks, the host's link bar |
| `src/Block.tsx` | One block: `SproutSurface` + the readout (timings, diagnostics) |
| `src/samples.ts` | The samples and the hostile samples |
| `src/modelStream.ts` | `ModelStream`, `ReplayModelStream`, the TODO for a real API |
| `src/memoryState.ts` | The in-memory state "server" (compare-and-set, snapshots to the other panes) |
| `src/timing.ts` | p50 / p95 of what the renderer reports (`SproutTiming`) |
