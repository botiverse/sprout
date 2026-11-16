# Sprout demo (playable page)

**The main page is a chat channel now** (`src/chat/`): a raft-ui shell, a timeline in
which every answer of the agent carries its own generated interface inside the message,
a composer with a "Streaming" switch (streamed or one-shot delivery), a second viewer,
and "Details" per block. What it is, the server's message log behind it, what was seen in
Chromium and what is not done: root `NOTES.md`, "Notes for the chat demo". **Everything
below describes the developer tools, which are the earlier page at `#/dev`**
(`http://.../#/dev&token=<token>`; the chat links to it from its left column).

A Vite + React page built on the extracted packages: `@genui/session` (`prepare`),
`@genui/renderer-react` (`SproutSurface`, the stream handle), `@genui/catalog-raft-ui`
(the catalog, its implementations), `@genui/protocol` (types), `@sprout-ui/state-action`
(the client coordinator) and this repository's `test-fixtures/`. Shared state, actions,
the agent and the model stream are `demo-server`'s (step 6): the page simulates none of
them. Nothing of the prototype's web app is imported. Private; no package depends on it.

**Step 6b: the page was opened in Chromium** (Playwright, through the runner's job
`tools/browser/job-sprout-loop.mjs`) served by demo-server itself
(`SPROUT_STATIC_DIR=demo/dist`): render, generate, shared state between the two readers,
action -> agent -> reply, reload, server restart, no token. Results per step and
provider, and the bugs it found, are in the root `NOTES.md`, "Notes for step 6b". What
follows about "never opened" describes steps 4 to 6.

**Step 7b: step 7 was opened in Chromium** with the same job (long poll asked for and by
fallback behind a buffering proxy, Stop, reduced motion, blocked resources with a request
counter, class isolation, the Input limit, rewritten built-ins, the token file, one run
with the real model). Results and what it found: root `NOTES.md`, "Notes for step 7b".
The job takes `--server=` / `--static=` so that a build in `dist-next` can be checked
while `dist` is being served.

**Step 6:** `src/hostAdapter.ts` and `ServerModelStream` (`src/modelStream.ts`) are tested
in node against a real server (`demo-server/tests/adapter.test.ts`, 11 tests). The React
wiring around them, the gesture listeners on a real DOM and the Vite `/api` proxy have
never run. How to start the server, the environment variables and what was verified with
which provider: the root `NOTES.md`, "Notes for step 6".

**State of verification: it was BUILT, never opened.** `vite build` succeeds (below) and
the page typechecks. The author of this step was not allowed to start a dev server or a
browser, so nothing on this page has been looked at or clicked: layout, raft-ui styling
through Tailwind, and every behaviour described here are as written and as the packages'
jsdom tests cover them, not as observed in a browser. The first person to run it should
expect to find page-level bugs.

## Run

```sh
pnpm install
(cd demo-server && pnpm start)   # http://127.0.0.1:8787 ; prints the access token and the page URL once
pnpm --filter demo dev           # http://localhost:5173 ; /api is proxied to the server
#   open http://localhost:5173/#token=<the token the server printed>
pnpm --filter demo build         # demo/dist
```

No `pnpm -r run build` is needed first: `vite.config.ts` aliases the `@genui/*` packages
to their sources. The QuickJS WebAssembly file is a Vite asset
(`@jitl/quickjs-wasmfile-release-sync/wasm?url`) handed to `prepare({ engine: { wasmUrl } })`.
`src/styles.css` loads Tailwind v4 and raft-ui's stylesheet the way
`packages/catalog-raft-ui/README.md` says a host must.

### Behind a tunnel or proxy that holds streamed responses back

The page reads two things as streamed response bodies: the scope's events and a generate
turn's text. Through a Cloudflare quick tunnel those bodies arrived only when the response
ended, so the page stayed on "Connecting...". The page therefore has a second transport,
long polls (each a response that ends):

- it switches by itself when a streaming connect has not said `hello` within 4 s, and
  stays on polls until the page is reloaded; the status line then ends with "· polling";
- `#token=<token>&transport=poll` asks for polls from the start (no 4 s wait).

Same events, same order and completion rules, same token and caps; "Stop" stops the
server's turn through `POST /api/generate/<streamId>/cancel`. Text arrives in steps (one
poll's worth at a time) rather than chunk by chunk. Endpoints: NOTES.md, "Notes for step 6c".

## What is on the page

1. **Source** (left): a textarea, the samples (the fixture corpus and a few written for the
   demo), "Stream it" with chunk size 16 / 64 / 256 and four speeds, "Send whole", "Stop".
2. **A message** (right): paragraphs with three blocks between them, each in a host frame
   with the host's label.
3. **Under every block**: status, node count, frames, runtime epoch; a table of the
   session calls by kind (source / append / finish / dispatch / tick / state) with calls,
   frames, p50 / p95 / max of the session call and p95 of the React commit; the
   diagnostics the surface reported.
4. **Shared state and actions**: block 1 is drawn twice (pane A and a viewer pane) with
   the same surface id; each pane is a separate viewer of `demo-server` with its own
   coordinator. A write is accepted only on the revision it was made on; the other pane
   gets it as a push; a reload and a server restart keep the state. "delay before a write
   is sent" makes a conflict reproducible. A button of the block that calls `raft.reply`
   sends an action (it needs a real click inside the pane); the receipt says "queued for
   the agent", the agent's turn is listed when it runs, and what it writes reaches both
   panes. Without the `#token=` the page says so and refuses writes and actions: nothing
   is accepted locally.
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

`src/modelStream.ts`: `ModelStream` with two implementations. "Stream it (server)" is
`ServerModelStream`: `POST /api/generate`, the agent's answer as numbered segments, the
block's source cut out of it as it arrives; a source is finished only by the server's
explicit completion with a matching length, and a stream that ends, fails or is cancelled
leaves an unfinished preview that the page labels as such. "Replay locally (offline)" is
`ReplayModelStream` (a known text cut into chunks on a timer; no server, no model).

## Build result (step 5; not measured again in step 6, where the build only was checked to succeed) (2026-11-16, step 5, vite 8.3.8, `NODE_OPTIONS=--max-old-space-size=2048`, 1.0 s)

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
| Real model API stream + whole message | **Partly** (step 6: a real model stream exists through the `claude-cli` provider, run twice from the smoke script, never from the page) | The same source streamed (16 / 64 / 256, four speeds) or sent whole into the same block; half tags / strings / expressions are previews; `final-invalid` is visible ("A source that does not compile") and leaves an inert picture; a duplicate segment and a gap are handled by the stream handle and the session (tests) | **No real model API** (replay only). No reconnect, no network chunk boundaries, no UTF-8 decoding across chunks. The page has no button for "resend a duplicate chunk" or "drop a chunk" |
| Cross-platform todo / form | **Partly (web only)** | Checklist and form samples with raft-ui components; the input-method guard on `Input` and on web-open `<input>` / `<textarea>`; unsupported tags show a notice | **No Kotlin anything.** Focus, keyboard and accessibility were not checked in a browser or with assistive technology |
| Two people + agent collaboration | **Partly** | Two panes as two viewers of demo-server (step 6): compare-and-set, a conflict is reported and the confirmed value shown, state survives a reload and a server restart, the agent reads and patches through the same engine as its own actor (tests over real HTTP) | Never watched in a browser; viewers are claims, not accounts; no permissions beyond "the agent cannot emit actions" |
| Submit and return | **Partly** | An action from a real click is validated, saved with an outbox entry, wakes the agent (at-least-once, idempotent turn, resumed after a restart); the agent's patch returns to the block as shared state and its reply is listed (step 6, tests over real HTTP) | Never watched in a browser; the guest has no `useAction` (only `raft.reply`), so a result reaches the block only as shared state |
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
| `src/modelStream.ts` | `ModelStream`, `ServerModelStream` (demo-server), `ReplayModelStream` (offline) |
| `src/hostAdapter.ts` | One pane's adapter: `@sprout-ui/state-action`'s coordinator between the surface and demo-server, with the host-side guards NOTES.md lists |
| `src/serverClient.ts` | The access token, JSON requests, the scope's events and a generate turn's events over the transport in use ("stream" or "poll") |
| `src/Root.tsx` | `#/dev` -> the developer tools (`App`), else the chat |
| `src/chat/ChatApp.tsx`, `ChannelView.tsx`, `MessageRow.tsx`, `ChatBlock.tsx`, `Prose.tsx`, `icons.tsx`, `chat.css` | The chat page: shell, one viewer of the channel, a message, a message's interface with its "Details", prose |
| `src/chat/chatStore.ts`, `prose.ts`, `surfaceFeed.ts`, `composer.ts`, `scrollStick.ts`, `errors.ts` | The chat's logic without a DOM (tested in `demo-server/tests/chatPage.test.ts`) |
| `src/timing.ts` | p50 / p95 of what the renderer reports (`SproutTiming`) |

## Streaming

The chat page gets an answer over a WebSocket (`/api/ws`; then a streamed fetch, then long polls: `&transport=ws|stream|poll`
in the fragment forces one) and reveals its words at a smooth pace behind the network; the interface is drawn at
network pace. The agent's words are Markdown. `&trace=1` keeps arrival and paint times in `window.__sproutTrace`.
See NOTES.md, "Notes for the chat demo's streaming".

## NOTICE

The streaming behaviour of the chat page (how text follows the network, Markdown re-parsed while it streams, the
follow-the-end rule, one send / stop button) was designed after studying deepseek-ai/chat-demo (MIT License,
Copyright (c) DeepSeek). No source code of it is included here; the same parser family is used
(mdast-util-from-markdown, mdast-util-gfm, micromark-extension-gfm: MIT, their authors), and, as there, indented
code is switched off in the parser.

