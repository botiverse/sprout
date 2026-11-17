# genui (working name)

Generative UI as a library: an agent writes JSX; a tolerant streaming compiler turns the
partial source into JS; a QuickJS sandbox runs a small React-like guest runtime and emits
a JSON tree; the host renders it. This repository is being extracted from a prototype
(slock repo, branch `agent/kirby/genui-exploration`, commit `64956a559d`,
`packages/web/src/features/genui`).

**Step 1:** the two pieces that were portable as they are (`@genui/compiler`,
`@genui/runtime`), moved without changes.
**Step 2:** the tree format as a versioned protocol (`@genui/protocol`,
`genui.tree/1`), the validator (`@genui/validator`), and the guest runtime changed to
emit that format, which is the first intentional behaviour change.
**Step 3:** the session (`@genui/session`): synchronous source / event /
state -> frame for one surface, without React; and the architect's 17 protocol decisions
applied across protocol, validator, runtime and session (profiles, node ids, runtime
epochs, atomic references, quotas).
**Step 4:** the web renderer (`@genui/renderer-react`), the raft-ui catalog
(`@genui/catalog-raft-ui`) and a playable page (`demo/`); and three changes to existing
packages: an import keeps its bindings (compiler, which is therefore no longer
byte-identical to the prototype: `emit.ts`, `streamCompiler.ts` and one parser file
changed), a `null` item is `INVALID_NODE` (validator), and `finishSource` is a
transaction into a new guest instance (session).
**Step 5 (this state):** the architect's 13 rulings on the session and the ruled
`portable-primitives/1` contract (SPEC section 15), plus the ruling on remote resources,
applied across protocol, validator, runtime, session, renderer and catalog: only a
dispatched event may write shared state or ask for an action; ids that do not repeat
across mounts; an overlay that follows one confirmation chain; one argument schema per
event (`INVALID_EVENT`); a picture that is not live says so (`inert`, with a reason); a
legal empty tree clears the block; a resumed clock does not jump; the portable layout,
units and SVG subset; resources denied unless the host's resolver returns a URL
(`RESOURCE_BLOCKED`). NOTES.md has the ruling-by-ruling table, what is not done, and the
open decisions; hand-derived vectors are in `packages/protocol/vectors/*-semantic.json`.

Architecture rule: core packages (compiler, protocol, validator, runtime, session) do
not depend on React DOM, raft-ui, the Raft app, sockets or message ids. React is in
`renderer-react` and `catalog-raft-ui` only; raft-ui in `catalog-raft-ui` only.

**Nothing in this repository has been run in a browser.** The renderer and the catalog
are tested in jsdom; the demo was built with `vite build` and never opened (`demo/README.md`).

## Packages

| Package | What it is | Runtime dependencies |
|---|---|---|
| `@genui/compiler` (`packages/compiler`) | The tolerant streaming JSX compiler: `StreamCompiler` (`update(source)` per chunk; statements that cannot change are read once; optional cells mode), `compileTolerant`, `compileStrict` (one-shot, completes nothing), and `streamDisplayText` (what to draw of a message whose fence line is still arriving). Includes the vendored fork of the sucrase 3.35.1 parser (`src/sucrase`, with its `LICENSE` and `VENDORED.txt`). Pure string -> string: no DOM, no Node APIs; it typechecks with `lib: ["ES2022"]` and no `types`. | none |
| `@genui/protocol` (`packages/protocol`) | `genui.tree/1` as pure data: types and constants for the frame envelope, the compact node `{i,g,t,p,e,c}` and its long-key mapping, text nodes, the optional reference mode, event bindings, handler arguments (host to guest), diagnostics and their codes, the catalog model, limits; JSON Schemas (draft 2020-12) in `schema/`; test vectors in `vectors/` that another implementation (Kotlin) runs unchanged. See `packages/protocol/README.md`. | none |
| `@genui/validator` (`packages/validator`) | `validateFrame(raw, catalog, options) -> { tree, diagnostics, stats, envelope }`: the prototype's `validateTree`, driven by a catalog (plain data: component name -> prop schemas, events, children policy; optional open-mode policy). Also `TreeRefs` / `MissingPartError` (reference mode), `shareTree`, `boundHandlerArguments`, the prop checks, the open-mode floor (`WEB_OPEN_POLICY`), `scopeCss`, `parseTransform`. Pure functions, no React, no component implementations. Uses one platform global, the WHATWG `URL` parser. | `@genui/protocol` |
| `@genui/runtime` (`packages/runtime`) | The guest runtime (`SANDBOX_RUNTIME`, one ES2020 string evaluated in each QuickJS context: `h`, hooks, frame emit, handler table, timers, cells/references, shared state) and the web host on quickjs-emscripten (`initEngine`, `createBlock` -> `SandboxBlock`: load / loadParts / render / dispatch / tick / schedule / loadShared / sharedDefaults / memory, with the prototype's limits: 32 MB memory, 256 KB stack, 50 ms per call, 2000 ms for context start), plus `TickBudget`. render / dispatch / tick return `genui.tree/1` frames as JSON text. A block shares one QuickJS runtime (the prototype's behaviour, still the default of `createBlock`) or, with `isolated: true`, has a runtime of its own; the session always asks for its own. | `@genui/protocol` (types only), `quickjs-emscripten-core`, `@jitl/quickjs-wasmfile-release-sync`, `@jitl/quickjs-asmjs-mjs-release-sync`, all `0.32.0` (the prototype's versions) |
| `@genui/session` (`packages/session`) | `prepare(options) -> Prepared` (the one async entry: instantiates the QuickJS WebAssembly module, or takes an injected guest factory) and `prepared.createSurface({ surfaceId, surfaceGeneration?, catalog, profile?, limits?, initialState?, host, scheduling?, compiler? }) -> Surface`. Every `Surface` method is synchronous and returns a `FrameResult { changed, frame, diagnostics, effects, status }`: `setSource` / `appendSource` / `finishSource`, `dispatch`, `tick`, `setVisibility`, `applyState` / `applyResult`, `dispose`. What the guest asks of the host (shared-state writes, `raft.reply`, `raft.openLink`) comes out as `effects` data and is never executed here. The host's clock and timers are injected; the default scheduling is immediate, `coalescePerFrame` (the prototype's `FrameGate`) is an explicit option. No React, no DOM types (it builds with `lib: ["ES2022"]`), no sockets, no message ids. See "Session" below and `packages/session/BENCH.md`. | `@genui/compiler`, `@genui/protocol`, `@genui/runtime`, `@genui/validator` |

| `@genui/renderer-react` (`packages/renderer-react`) | `<SproutSurface>`: one session `Surface` per mounted component, drawn in the host's React tree inside `<SproutFrame>` (a host-drawn frame with a label slot; the content box is `contain: content; isolation: isolate; overflow: clip`). Source as `source` (whole) or `stream` (`createSourceStream()`: `appendSource` / `finishSource` / `reset`). Frames are committed in the call that made them. Elements are made only from the validated tree: catalog components through a supplied map, portable primitives and (profile `web-open/1`) HTML / SVG elements as DOM elements; no `dangerouslySetInnerHTML`. DOM events become bounded `$event` fields and go to `surface.dispatch`; links and form submits are stopped at the tree's root and handed to the host (`host.openLink`); text fields are under the input-method rule (`useTextInputGuard`); timers run through an injected environment (`createTickScheduler`), visibility through `IntersectionObserver` + `document.hidden`. A block that fails shows its own error state and never throws into the host. See "Renderer" below. | `@genui/protocol`, `@genui/validator`, `@genui/session`; peers `react`, `react-dom` ^19 |
| `@genui/catalog-raft-ui` (`packages/catalog-raft-ui`) | The prototype's registry as a `Catalog` (id `raft-ui`, version `0.102.2+2`: 32 components and the 10 SVG elements that are not portable primitives), the React implementation of each for `renderer-react` (`RAFT_UI_RENDERERS`), and `agentGuide(catalog, options)`: the prototype's AGENT_GUIDE.md generated from the catalog. `@genui/catalog-raft-ui/catalog` is the data alone. The host loads raft-ui's CSS (`packages/catalog-raft-ui/README.md`). | `@botiverse/raft-ui` 0.102.2, `@genui/protocol`, `@genui/renderer-react`; peers `react`, `react-dom` ^19 |
| `@sprout-ui/state-action` (`packages/state-action`) | Shared-state and action coordination on both sides of the wire: `ClientStateSession`, `StateCoordinator`, and `createSurfaceHostBridge` (single-in-flight queue, `revisionFence` / per-push `monotonicCasGuaranteed` pure-`init` push settlement, strict 4-field own-commit correlation, `local: true` never-external denial provenance, `withdrawn` / `uncertain` / `checkAgain` recovery, `SourceAuthority` fence, V1 -> V2 snapshot migration), plus `AuthoritativeStateEngine` (compare-and-set, actor+body-bound idempotency, action outbox, `exportSnapshot` / `fromSnapshot`). Used by `demo-server` and the demo's host adapter. | none |
| `@sprout-ui/esm-loader` (`packages/esm-loader`) | Locked ESM module-graph resolver (`resolveLockedEsmGraph`: allowlist, redirect/byte/timeout/content-type/top-level-await guards, and SHA-256 lock verification). Not wired into `@genui/session` yet. | none |
| `:sprout-protocol` (`kotlin/sprout-protocol`) | Kotlin Multiplatform (`commonMain` / `jvm`) port of `genui.tree/1` and `@genui/validator`: envelope/node codecs, `FrameValidator` (`portable-primitives/1` and `web-open/1`), `PropAndCssValidator` (`scopeCss`, URL/CSS/SVG/transform checks), `RAFT_UI_CATALOG` (`32` components + `10` SVG extras lockstep-tested against `@genui/catalog-raft-ui`), `DroppedOperationReason`, and `SuspensionCause`. Runs `packages/protocol/vectors/*.json` unchanged. | `kotlinx-serialization-json` |
| `:sprout-runtime-kotlin` (`kotlin/sprout-runtime-kotlin`) | Kotlin/JVM host session (`SproutSessionEngine`, `SproutSurfaceSession`) on `quickjs-kt` JNI, embedding the SHA-256-verified canonical `packages/runtime/dist/guest-runtime.js` (ABI v2: `__enter`, `repeatedDiagnostics()`, `TIMERS_DROPPED`) and `packages/compiler/dist/compiler.iife.js`. Synchronous source/event/tick/state/action lifecycle, `SurfaceAdapters`, `PendingStateOperation`, `StateReceipt.Withdrawn`, `incomplete = true` streaming preview diagnostics, and shared `session-semantic.json` conformance. | `:sprout-protocol`, `quickjs-kt` `1.0.18`, `kotlinx-coroutines-core` |
| `:sprout-renderer-compose` (`kotlin/sprout-renderer-compose`) | Kotlin Multiplatform Compose (`commonMain` / `jvm`) host frame and renderer (`SproutHostFrame`, `SproutComposeRenderer`, `ImeSafeTextField`, `SproutWithdrawnNotice`): renders `portable-primitives/1` (`div`, `span`, and all 22 SVG elements on Skia `Canvas` + `TextMeasurer`) and all 32 `RAFT_UI_COMPONENTS` using pure `compose.foundation` + `compose.ui` (zero Material dependency). | `:sprout-protocol`, `compose.{runtime,foundation,ui}` `1.8.2` |
| `demo-server` (`demo-server/`, not a package anyone depends on) | The demo's host: shared state and actions on `AuthoritativeStateEngine` with one durable file, pushes over SSE, the agent loop (`read_state` / `patch_state`), `POST /api/generate`, three model providers (`scripted`, `claude-cli`, `anthropic`: the last is UNTESTED). node:http on 127.0.0.1 only, behind an access token. See NOTES.md (step 6) for how to start it and what was verified | `@anthropic-ai/sdk` (loaded only for that provider) |
| `demo` (`demo/`, not a package anyone depends on) | A Vite + React page on the packages above: editor, replayed stream or whole source, three blocks between paragraphs, two panes that share state through `demo-server`, toggles, hostile samples, per-call timings and diagnostics. No model API. `demo/README.md` says which acceptance scenarios it covers. | the packages above, `react`, `vite`, `tailwindcss` |

The names `@genui/*` are placeholders; all packages are `private: true`.

## Dependency direction

```
@genui/protocol   <--  @genui/validator  <--+
@genui/protocol   <--  @genui/runtime    <--+--  @genui/session  <--+
@genui/compiler   <-------------------------+                      |
@genui/protocol   <-------------------------+                      |
                                                                   |
@genui/protocol, @genui/validator  <-------------------------------+--  @genui/renderer-react  <--+
                                                                        (react, react-dom)        |
@genui/protocol, @botiverse/raft-ui  <-------------------------------------  @genui/catalog-raft-ui
                                                                                                  ^
                                                             demo  ---------------------------------+
                                                             (also session, renderer-react, protocol)
```

`A <-- B`: B imports A. No cycles. The session is the only package that sees compiler
and runtime; the renderer sees the session, the validator (`isSafeUrl`, `VOID_ELEMENTS`)
and the protocol, and never the compiler or QuickJS; the catalog sees the renderer (the
`RendererMap` type and the input-method hook), the protocol and raft-ui, and never the
session. Nothing in a core package imports React. Tests may reach further: the runtime's
tests use the compiler and the validator (devDependencies). Data flows
source -> compiler -> runtime (guest) -> validator -> session's `FrameResult` -> (renderer,
a later step); the only way back is `dispatch`, checked against the committed frame.

## Session

```ts
const prepared = await prepare();                       // once; loads the wasm QuickJS
const surface = prepared.createSurface({ surfaceId: "todos", catalog, host: { now: () => performance.now() } });
let r = surface.appendSource({ revision: 1, offset: 0, text: chunk });   // synchronous, r.frame or r.changed === false
r = surface.finishSource({ revision: 1 });              // strict compile; r.status "ready" | "final-invalid"
r = surface.dispatch({ epoch, frameRevision, nodeId, name: "click", handler, args: [] });  // from the committed frame's binding
for (const effect of r.effects) host.send(effect);       // proposeState / initState / emitAction / navigate: data
surface.applyState({ type: "accepted", operationId, revision, state });         // re-renders from confirmed state
surface.tick(); surface.setVisibility({ visible: false }); surface.dispose();
```

- **Source.** A duplicate segment is a no-op; a gap is `SOURCE_GAP` and nothing is
  applied; text that differs from what was received is `SOURCE_CONFLICT` (an edit is a
  new revision).
- **Finish.** `finishSource` compiles the complete source strictly and runs it in a NEW
  guest instance (a new `runtimeEpoch`, the confirmed shared state loaded) whenever the
  surface's instance executed anything else (a prefix, statements one by one), also when
  a person clicked in the preview. The instance is kept only if all it ever executed is
  that same strict output loaded whole AND no event or tick has reached it. The switch is
  a transaction: the new instance's first frame is built and validated before the old
  instance goes; with a page budget (`prepare({ budget })`) the second instance needs
  room, else the finish fails with `LIMIT_EXCEEDED`. If the finish fails the status is
  `final-invalid`, the old picture stays and is inert until a new revision.
- **Inert.** `FrameResult.inert` / `inertReason`: the picture on screen is not live.
  `final-invalid` (a failed finish: no tick, a receipt draws nothing), `frame-rejected`
  (the guest rendered a frame the session did not commit; the guest goes on, the next
  valid frame makes the surface live again; nothing is retried or replayed),
  `source-replaced` (a new revision started; the old picture stays until its first
  frame), `disposed`. Every event of an inert picture is `STALE_EVENT`.
- **Empty tree.** A legal frame with an empty root is committed and clears the block,
  also in a preview. Only a preview whose source is not yet a complete program keeps the
  old tree (`EMPTY_TREE`), as does a program without a root (`NO_ROOT_COMPONENT`).
- **Events.** One function (`staleEventReason`, `src/eventValidity.ts`) decides whether an
  event may reach the guest: surface (and generation, when given), runtime epoch, frame
  revision, node id, event name and handler id must all be the committed frame's.
  Anything else is `STALE_EVENT` and the guest is not called. `args` is always an array;
  every event has one argument schema (`@genui/protocol` `events.ts`), and arguments
  that do not fit refuse the whole dispatch with `INVALID_EVENT`: nothing is cut or
  partly passed.
- **Effects.** Only a dispatched event may write shared state or ask for an action
  (`raft.reply`, `raft.openLink`). A module body, a render, a `useEffect` body or cleanup
  and a timer / frame callback change LOCAL state only: such a request is dropped in the
  guest before anything changes and reported as `EFFECT_SUPPRESSED` naming its origin;
  nothing is queued. Agent code cannot call the guest's entry points (a timer cannot
  dispatch to itself). While the source streams (before a successful `finishSource`)
  nothing leaves either: a shared-state write is taken back in the same call.
- **Shared state.** A setter is one `{ op: "set", key, value }` operation per key
  (`src/sharedOps.ts`). At most ONE write is out per surface; later ones are shown and
  wait (bounded). An `accepted` receipt whose state is exactly the confirmed state plus
  that operation keeps the later ones and sends the next on the new revision. A newer
  snapshot from elsewhere (or an accepted state that is not that) is shown as it is: the
  operations computed on older data are dropped with `STATE_CONFLICT` and handed back in
  `FrameResult.droppedOperations`, never recomputed or resent; the request that is out
  stays outstanding and its late receipt only moves the state forward. After a finish
  with no saved state the defaults are PROPOSED once (`initState { expectedRevision: 0,
  defaults, schemaVersion }`); the host answers with a snapshot.
- **Ids.** Operation and request ids are `host.newId(kind)` or, by default,
  `<sessionInstanceId>.<n>`: 128 random bits made in `prepare()` and one counter for all
  its surfaces, so a remount or a reload does not repeat one. An id that repeats, or no
  generator, makes the write / action unavailable (`UNSUPPORTED_CAPABILITY`). Receipts
  may name `surfaceId` / `surfaceGeneration` and are refused for another surface.
- **Time.** `tick(now)` runs what is due on the host's clock; with `host.scheduler` the
  surface arms itself and delivers through `host.onFrame`. Not visible / not foreground:
  no tick reaches the guest and its clock stands still; back, it goes on from the point
  where it stopped (`maxCatchUpMs` 0 by default; a host may choose up to 1000 ms). An
  overdue interval runs once.
- **Capabilities.** `surface.capabilities()` says what exists (`sharedState`, `reply`,
  `openLink`, `timers`) and what does not (`useAction`, `actionResults`, `modules`,
  `reducedMotion`). One that is asked for and not implemented is a diagnostic, never
  accepted and ignored; a program that calls `useAction` gets an error with that code.
- **Resources.** `host.resolveResource(url, kind)`: a URL the page would load is in a
  tree only as the URL this returns; without it every remote resource is
  `RESOURCE_BLOCKED` (packages/protocol/README.md, "Resources").
- **Isolation.** Each surface has its own QuickJS runtime (memory limit, stack limit,
  interrupt deadline, heap). All of them live in ONE WebAssembly module instance and share
  its linear memory: this is not a separate wasm instance or process per surface, and an
  engine fault is not isolated (NOTES.md).
- **Profiles.** `profile: "portable/1"` (default) or `"web-open/1"`, fixed at creation.

## Renderer

```tsx
const prepared = await prepare({ engine: { wasmUrl } });          // once per page
const stream = createSourceStream();                             // or pass source={wholeText} sourceRevision={n}
<SproutSurface
  engine={prepared} surfaceId="todos" catalog={RAFT_UI_CATALOG} components={RAFT_UI_RENDERERS}
  profile="portable/1" stream={stream} label="Generated by <agent>"
  host={{ proposeState, subscribeState, emitAction, openLink, resolveResource }}
  onDiagnostics={...} onTiming={...} />
const run = stream.start({ sourceRevision: message.sourceRevision }); // the HOST's revision, fixed for this run
transport.onChunk = (text) => run.appendSource(text);             // committed before this returns
transport.onDone = () => run.finishSource();
```

- **Source revisions are the host's.** The surface never counts for a host that has a
  source authority. A whole source comes with `sourceRevision={n}`; a stream binds one
  per run (`stream.start({ sourceRevision })`, `createSourceStream({ text, finished,
  sourceRevision })` for a persisted source); the handle's own `revision` is only its
  local run count. The number goes into the session unchanged and comes out on every
  frame's envelope, on every effect (`sourceRevision`) and with every result
  (`onResult(result, kind, info)`, `info = { revisionSpace, sourceRevision }`, also for a
  result without a frame). A late call of an old run does nothing and is never relabelled.

  | given | what happens |
  |---|---|
  | revision n, source S, first time (a mount, a remount, a second viewer) | the program of S at revision n (never 1) |
  | the same n and S again on a mounted surface | a replay: no new program, state and epoch as they are |
  | the same n, another source | refused: `SOURCE_CONFLICT`, said on the block; picture and program stay |
  | a greater revision, also with the same bytes | a new program at that revision (local state starts again) |
  | a smaller revision than the surface holds | refused: `SOURCE_STALE` |
  | revision n again after its stream was cancelled / failed (a reconnect) | a new session surface takes it at n |
  | NO revision (no `sourceRevision`, a run started without one) | a **preview**: drawn, can be tried, sends nothing (below) |
  | `sourceRevision="local"` | the surface numbers revisions itself (1, 2, ...) and sends effects under them: only for a host with no source authority |

  A preview has no state, action or navigation adapter whatever `host` holds: a shared
  write is not accepted, a reply or a link is not delivered, each said as
  `UNSUPPORTED_CAPABILITY` (and one `EFFECT_SUPPRESSED` when the surface is made with
  adapters it does not use). Navigation has one gate (`SproutSurface.tsx`, `openLink`):
  an `<a>` of the tree, a catalog component's anchor or its own
  `useSproutSurface().openLink`, and the guest's `raft.openLink` all end there, and in a
  preview none of them reaches `host.openLink`. A preview's links also have no `href`
  and no `target` in the document, so the browser has nothing to follow by itself
  (context menu, drag, middle click); the reader sees the link's words without a link
  (`a[data-sprout-link-held]` for the host's CSS). By construction: an `<a>` / `<area>`
  of the tree is rendered without them, and a catalog component gets the same from
  `useSproutSurface().linkProps(href)` (spread on its `<a>`; `linksHeld` says whether the
  surface is a preview). As a backstop for a component that writes a raw `<a href>` at
  any time: a `MutationObserver` on the root and capture-phase guards (pointerdown,
  mousedown, contextmenu, focus, keydown, dragstart, click, auxclick; React brings a
  portal's events to them) take the address off before it can be used. What is taken
  off is kept in the surface's memory only to say what was not opened; nothing is
  written back: when the surface gets its revision the tree is mounted anew. A guest
  element never carries a `data-sprout-*` attribute (the host's markers);
  `info.sourceRevision` is null and `data-sprout-revision-space`
  is `preview`. When the source is published, give it its revision: `stream.publish(n)`
  (the finished preview's text as a new run that is revision n), any
  `stream.start({ sourceRevision: n })`, or `source` + `sourceRevision={n}`. The surface
  then makes a NEW session surface and runs the program bound to n from its first frame:
  no frame of the preview is relabelled, and what a person changed in the preview
  (local state, values typed into it) is not carried over. The three kinds (authority /
  local / preview) never share a session surface, so their numbers cannot meet.

- **Synchronous commit, and where `flushSync` is.** The `source` prop (and what a stream
  handle already holds at mount) is fed from a layout effect: React flushes a state
  update made there before paint, and `flushSync` is not allowed inside a lifecycle. A
  pushed chunk, `finishSource`, a DOM event's dispatch, a timer tick, a state receipt and
  a coalesced frame arrive from outside React's render: `SproutSurface.tsx`, `apply()`,
  commits their frame inside `flushSync`. That is the one place. A host pushes chunks
  from a transport callback, a timer or an event handler, not from a render or an effect.
- **Host adapters** (`host`): `proposeState(effect, reply)` / `subscribeState(surfaceId,
  listener)` for shared state, `emitAction(effect, reply)` (NO default for either: without
  the adapter the block's shared state / actions / links are `UNSUPPORTED_CAPABILITY`,
  said in the block's status line, and nothing is accepted locally; local `useState`
  works; `createEphemeralState()` is an explicit this-window-only state adapter that the
  surface labels "Only in this window: ... not saved"),
  `openLink(url, { surfaceId, from })` (default: nothing happens). `environment`: clock,
  frames, timers, visibility (default: the browser's).
  `resolveResource(url, kind, info)`: remote resources are denied by default; an image,
  poster or media source is in the DOM only as the URL this returns (default: none, so an
  `<img>` with a remote URL is replaced by its alt text).
- **Not live.** A stale event is dropped and reported through `onDiagnostics`. An inert
  surface has `data-sprout-inert="<reason>"` on its frame, the HTML `inert` attribute on
  its tree, a sentence that says why (`data-sprout-inert-reason`), and sends nothing. A
  preview says that it is one (`data-sprout-preview-note`; `renderPreviewNote`).
- **Text fields.** A change the session refuses (`INVALID_EVENT`: over 4000 characters)
  is not cut and not lost: the field keeps the text as an unsent draft
  (`data-sprout-unsent`, `aria-invalid`) and the frame's status line says why.
- **Portable primitives.** `src/portable.ts` states the mapping: a box length n is
  `n px`, `fontSize` and `lineHeight` are `n px` (an absolute line height), a div is an
  explicit `display: flex; flex-direction: column; flex-wrap: nowrap; align-items:
  stretch; justify-content: flex-start; box-sizing: border-box; margin: 0; flex: 0 0
  auto` with its four paddings resolved; neighbouring strings / neighbouring spans are
  one block text item each; an svg root gets an explicit width and height (300 x 150, or
  the missing side from the viewBox); a `click` also answers Enter and Space.
- **Data attributes** on the frame: `data-sprout-surface`, `data-sprout-status`,
  `data-sprout-profile`, `data-sprout-inert`, `data-sprout-paused`; inside:
  `data-sprout-frame-label`, `data-sprout-content`, `data-sprout-tree`,
  `data-sprout-streaming`, `data-sprout-notice` (+ `data-code`), `data-sprout-problems`,
  `data-sprout-inert-reason`, `data-sprout-preview-note`, `data-sprout-box`,
  `data-sprout-text`, `data-sprout-item`, `data-sprout-unsent`.

## Kotlin Multiplatform & Compose

The `kotlin/` Gradle build (`build.raft.sprout`, Kotlin 2.4.21, Compose Multiplatform 1.8.2) implements the non-JS host stack against the exact same wire format, catalog schema, canonical JS guest assets, and conformance vectors:

- **`:sprout-protocol`** (`commonMain` / `jvm`): `FrameValidator`, `PropAndCssValidator`, `RAFT_UI_CATALOG` (`32` components + `10` SVG extras lockstep-checked against `packages/catalog-raft-ui/src/catalog.ts`), `DroppedOperationReason` (including `"source-unbound"` and custom reason normalization), and `SuspensionCause`. Validated against `packages/protocol/vectors/{valid,invalid,limits,refs,events,open,portable,semantic,portable-semantic,resources-semantic}.json`.
- **`:sprout-runtime-kotlin`** (`jvm`): `SproutSessionEngine` and `SproutSurfaceSession` on `quickjs-kt` JNI (`32 MB` heap, `256 KB` stack, `50 ms` call / `2000 ms` boot interrupt deadline). Verifies `packages/runtime/dist/guest-runtime.manifest.json` (SHA-256 + `abiVersion = 2`) before evaluating `guest-runtime.js` and `compiler.iife.js`. Enforces one-shot `__enter(kind)` permits, `repeatedDiagnostics()` (`__reports`) + `TIMERS_DROPPED`, `SurfaceAdapters` (`state`, `action`, `navigation`), `PendingStateOperation`, `StateReceipt.Withdrawn`, `incomplete = true` preview diagnostics, and `primitivesVersion = "portable-primitives/1"`. Validated against every scenario in `packages/protocol/vectors/session-semantic.json`.
- **`:sprout-renderer-compose`** (`commonMain` / `jvm`): `SproutHostFrame` (`clipToBounds()`, error boundary, inert overlay, `SproutWithdrawnNotice` banner) and `SproutComposeRenderer` using pure `compose.foundation` + `compose.ui` (zero Material dependency). Renders `portable-primitives/1` (`div`, `span`, and all 22 SVG elements on Skia `Canvas` with `TextMeasurer`, `linearGradient` / `radialGradient`, `clipPath`, `mask`, `strokeDasharray`) and all 32 `RAFT_UI_COMPONENTS` (including `ImeSafeTextField` composition guard and `PasswordVisualTransformation`).

### Verification boundaries

- **Verified in this repository (Linux x64 JVM / JNI / headless Skia):**
  - `:sprout-protocol:jvmTest` (all generated and hand-derived protocol, open-mode, portable, resource, and `RAFT_UI_CATALOG` lockstep vectors).
  - `:sprout-runtime-kotlin:test` (`quickjs-kt` JNI sandbox limits, ABI v2 `__enter` / `__reports`, `SurfaceAdapters`, `StateReceipt.Withdrawn`, and all `session-semantic.json` scenarios).
  - `:sprout-renderer-compose:jvmTest` (`runComposeUiTest` interactive dispatch, IME composition guard, withdrawn banner, plus offscreen Skia `ImageComposeScene` PNG rasterization across all 32 `RAFT_UI_COMPONENTS` and 22 SVG tags).
- **Not verified yet:**
  - Physical Android ARM64 devices or emulators (`androidTarget()`), Android TalkBack screen-reader traversal, and mobile hardware/soft Latin & CJK IME keyboards.
  - `"portable-primitives/2"` inline span group-opacity compositing on Compose (`SproutSessionEngine` explicitly refuses `primitivesVersion = "portable-primitives/2"` with `UNSUPPORTED_CAPABILITY` until group-layer inline span compositing is implemented and verified).

## Build

```sh
pnpm install
pnpm run build           # the packages; or: cd packages/<name> && pnpm run build
pnpm --filter demo build # the demo page (vite), separately
cd kotlin && ./gradlew assemble --no-daemon   # requires pnpm run build first + JDK 21 in JAVA_HOME/PATH
```

- `packages/compiler/dist/index.js` (ESM, one file) and `*.d.ts`.
- `packages/compiler/dist/compiler.iife.js` (es2020, one file, also `compiler.iife.min.js`):
  an IIFE that sets the global `GenUICompiler` (`{ StreamCompiler, compileStrict,
  compileTolerant, streamDisplayText }`). This is the file `:sprout-runtime-kotlin` loads
  into QuickJS alongside `packages/runtime/dist/guest-runtime.js` and `guest-runtime.manifest.json`.
- `packages/runtime/dist/index.js` (ESM, one file, the quickjs packages stay external), `dist/guest-runtime.js` + `dist/guest-runtime.manifest.json`, and `*.d.ts`.
- `packages/protocol/dist/index.js`, `packages/validator/dist/index.js`, `packages/session/dist/index.js` (ESM, one file each, the other `@genui` packages external) and `*.d.ts`.
- `packages/renderer-react/dist/index.js`, `packages/catalog-raft-ui/dist/{index,catalog}.js` (ESM; react, raft-ui and the `@genui` packages external) and `*.d.ts`.
- `packages/state-action/dist/index.js` and `packages/esm-loader/dist/index.js` (ESM, one file each) and `*.d.ts`.
- After a change to `packages/protocol/src/primitives.ts`: build, then `cd packages/protocol && node scripts/write-primitives.mjs`.
- `packages/protocol/vectors/semantic.json`, `portable-semantic.json`,
  `resources-semantic.json` and `session-semantic.json` are hand-derived: no script of
  this repository writes them, and `write-vectors.mjs` does not touch them.
  The schemas and vectors are used as they are (`@genui/protocol/schema/*`, `@genui/protocol/vectors/*`).
- After a change to the validator or to the vector inputs: `pnpm run build`, then
  `cd packages/validator && node scripts/write-vectors.mjs`, and read the diff of `packages/protocol/vectors`.

Typecheck (sources and tests): `pnpm run typecheck` (runs `pnpm -r run typecheck` via `tsrs`, the workspace's Rust-based TypeScript checker; per package: `cd packages/<name> && pnpm exec tsrs --noEmit -p tsconfig.json`). Steps 1 and 2 were checked with `tsc`; their recorded results are not relabelled.

## Test

Vitest; node environment, except `renderer-react` and `catalog-raft-ui` (jsdom, a devDependency of those two only). **Single-worker rule: run one or a few files at a time, with one
worker (`--maxWorkers=1`), and Gradle with `--no-daemon`. Never a bare full run with the default workers, never watch mode.**

```sh
cd packages/compiler
pnpm exec vitest run tests/genuiStreamCompiler.test.ts --maxWorkers=1
pnpm exec vitest run tests/genuiCells.test.ts tests/genuiStreamText.test.ts --maxWorkers=1
pnpm exec vitest run tests/genuiImports.test.ts --maxWorkers=1

cd packages/protocol
pnpm exec vitest run tests/protocol.test.ts --maxWorkers=1

cd packages/validator
pnpm exec vitest run tests/genuiOpenMode.test.ts tests/shareTree.test.ts tests/vectors.test.ts --maxWorkers=1
pnpm exec vitest run tests/semantic.test.ts tests/portableSemantic.test.ts tests/resourcesSemantic.test.ts --maxWorkers=1

cd packages/runtime
pnpm exec vitest run tests/genuiRuntime.test.ts tests/genuiTimers.test.ts tests/genuiSharedState.test.ts tests/genuiFrame.test.ts --maxWorkers=1
pnpm exec vitest run tests/genuiStreamCompiler.test.ts --maxWorkers=1
pnpm exec vitest run tests/genuiCells.test.ts --maxWorkers=1

cd packages/session          # one file per run
pnpm exec vitest run tests/sessionStreaming.test.ts --maxWorkers=1
pnpm exec vitest run tests/sessionSource.test.ts --maxWorkers=1
pnpm exec vitest run tests/sessionEvents.test.ts --maxWorkers=1
pnpm exec vitest run tests/sessionEffects.test.ts --maxWorkers=1
pnpm exec vitest run tests/sessionTimers.test.ts --maxWorkers=1
pnpm exec vitest run tests/frameGate.test.ts --maxWorkers=1
pnpm exec vitest run tests/semantic.test.ts --maxWorkers=1
pnpm exec vitest run tests/contract.test.ts --maxWorkers=1
pnpm exec vitest run tests/sessionSemantic.test.ts --maxWorkers=1      # the hand-derived scenarios
pnpm exec vitest run tests/sessionCapabilities.test.ts --maxWorkers=1

cd packages/renderer-react   # jsdom
pnpm exec vitest run tests/surface.test.tsx --maxWorkers=1
pnpm exec vitest run tests/input.test.tsx --maxWorkers=1
pnpm exec vitest run tests/host.test.tsx --maxWorkers=1
pnpm exec vitest run tests/portable.test.tsx --maxWorkers=1

cd packages/catalog-raft-ui  # jsdom
pnpm exec vitest run tests/catalog.test.ts --maxWorkers=1
pnpm exec vitest run tests/render.test.tsx --maxWorkers=1

cd packages/state-action
pnpm exec vitest run tests/stateAction.test.ts --maxWorkers=1
pnpm exec vitest run tests/hostBridgeAndMigration.test.ts --maxWorkers=1

cd packages/esm-loader
pnpm exec vitest run tests/esmLoader.test.ts --maxWorkers=1

cd packages/runtime          # the canonical guest runtime asset (writes dist/guest-runtime.js)
pnpm exec vitest run tests/guestAsset.test.ts --maxWorkers=1

cd demo-server               # real HTTP on an ephemeral 127.0.0.1 port; scripted provider
pnpm exec vitest run tests/store.test.ts --maxWorkers=1
pnpm exec vitest run tests/actions.test.ts tests/fence.test.ts --maxWorkers=1
pnpm exec vitest run tests/http.test.ts --maxWorkers=1
pnpm exec vitest run tests/adapter.test.ts --maxWorkers=1     # the demo page's adapters against a real server
pnpm exec vitest run tests/checkAgain.test.ts --maxWorkers=1  # reconnect, CAS pure-init push, uncertain/withdrawn recovery
node scripts/smoke.mjs       # not vitest: the loop against the built server, with a kill and restart

cd kotlin                    # requires pnpm run build first + JDK 21 in JAVA_HOME/PATH
./gradlew check --no-daemon  # :sprout-protocol:jvmTest, :sprout-runtime-kotlin:test, :sprout-renderer-compose:jvmTest
```

Measurements (not a test): `cd packages/session && pnpm run bench` writes
`packages/session/BENCH.md` (about 7 s, one process).

The two `genuiStreamCompiler` files and the runtime's `genuiCells` walk every prefix of
every source (about 26 s, 16 s and 36 s). Tests use the other packages' sources through
aliases, so no build is needed first (except `kotlin/`, whose resources embed `packages/{compiler,runtime}/dist`). Fixtures shared by both packages are in `test-fixtures/`.

## Left for later steps

Not in this repository yet (see NOTES.md for the files and the tests that wait for them):

- Fence detection helpers (`genuiSource.ts`: which part of a message is a block, is it closed).
- Physical Android ARM64 target (`androidTarget()`), Android TalkBack screen-reader traversal, hardware/mobile IME verification, and `"portable-primitives/2"` inline span group-opacity compositing on Compose (`kotlin/` is verified on Linux x64 JVM/JNI + headless Skia `ImageComposeScene` only).
- The block frame's host controls (view source, replay: `GenUIBlock.tsx`) and the lab page's
  measurement harness (`labRun.ts`): the demo has its own, smaller ones.
- Wiring `@sprout-ui/esm-loader` into `@genui/session` and `:sprout-runtime-kotlin` (both runtimes currently refuse `modules` with `UNSUPPORTED_CAPABILITY`).
- Testing `demo-server`'s `anthropic` SDK provider against live credentials (`scripted` and `claude-cli` are exercised).
- The legacy compile path (`compile.ts`, `repair.ts`, npm sucrase) is not taken at all.

## Prototype file -> new location

Prototype paths are relative to `packages/web/` at `64956a559d`.

| Prototype file | New location |
|---|---|
| `src/features/genui/stream/streamCompiler.ts` | `packages/compiler/src/streamCompiler.ts` |
| `src/features/genui/stream/emit.ts` | `packages/compiler/src/emit.ts` |
| `src/features/genui/stream/sucrase/**` (25 files, with `LICENSE`, `VENDORED.txt`) | `packages/compiler/src/sucrase/**` |
| `src/features/genui/streamText.ts` | `packages/compiler/src/streamText.ts` |
| (new) | `packages/compiler/src/index.ts` (re-exports only) |
| `src/features/genui/sandboxRuntime.ts` | `packages/runtime/src/sandboxRuntime.ts` |
| `src/features/genui/sandbox.ts` | `packages/runtime/src/sandbox.ts` |
| `src/features/genui/tickBudget.ts` | `packages/runtime/src/tickBudget.ts` |
| `src/features/genui/GenUI.tsx` (the pipeline: `runSource`, `readTree`, `dispatch`, the tick scheduler `arm` / `runTick`, visibility, the shared-state effect; not the React rendering) | `packages/session/src/surface.ts` |
| `src/features/genui/frameGate.ts` | `packages/session/src/frameGate.ts` (no default browser clock), used through `coalescePerFrame` (`scheduling.ts`) |
| `src/features/genui/sharedState.ts` (what a block's write means; not the HTTP / socket store) | `packages/session/src/sharedOps.ts` (per-key operations, bounded pending list) |
| `tests/genuiCells.test.ts`, `describe("FrameGate")` | `packages/session/tests/frameGate.test.ts` |
| (new) | `packages/session/src/{prepare,eventValidity,scheduling,types,index}.ts`, `packages/session/tests/*`, `packages/session/scripts/*`, `packages/session/BENCH.md`, `packages/protocol/src/primitives.ts`, `packages/protocol/schema/genui.primitives.v1.json`, `packages/protocol/vectors/{portable,semantic}.json`, `packages/validator/src/{catalog,text}.ts`, `packages/validator/tests/semantic.test.ts` |
| (new) | `packages/runtime/src/index.ts` (re-exports only) |
| `tests/genuiStreamCompiler.test.ts` | `packages/compiler/tests/genuiStreamCompiler.test.ts` (compiler only) and `packages/runtime/tests/genuiStreamCompiler.test.ts` (the test that needs the sandbox) |
| `tests/genuiCells.test.ts` | `packages/compiler/tests/genuiCells.test.ts` (the emitter part), `packages/runtime/tests/genuiCells.test.ts` (every prefix with and without cells; cells under state and timers) |
| `tests/genuiOpenMode.test.ts` | `packages/validator/tests/genuiOpenMode.test.ts` |
| `tests/genuiStreamCompiler.test.ts`, `describe("shareTree")` | `packages/validator/tests/shareTree.test.ts` |
| `src/features/genui/registry.tsx` (`validateTree`, `TreeRefs`, `MissingPartError`, limits, notices; not the React wrappers) | `packages/validator/src/validate.ts`, `treeRefs.ts`; limits in `packages/protocol/src/limits.ts` |
| `src/features/genui/propSchema.ts` | schema model: `packages/protocol/src/catalog.ts`; checks: `packages/validator/src/propSchema.ts` |
| `src/features/genui/openMode.ts` | `packages/validator/src/openMode.ts` (lists as a policy) |
| `src/features/genui/scopeCss.ts`, `motion.ts` | `packages/validator/src/scopeCss.ts`, `motion.ts` (byte-identical) |
| `src/features/genui/shareTree.ts` | `packages/validator/src/shareTree.ts` |
| `src/features/genui/GenUI.tsx` (`plainArgument`, `EVENT_FIELDS` only) | `packages/validator/src/eventArgs.ts`, `packages/protocol/src/events.ts` |
| `src/features/genui/registry.tsx` + `svgRegistry.tsx` (names and schemas only) | `test-fixtures/prototypeCatalog.ts` (step 2, still what the core packages' tests use); the real catalog: `packages/catalog-raft-ui/src/catalog.ts` |
| `src/features/genui/registry.tsx` (the 32 React wrappers), `svgRegistry.tsx` (`element`) | `packages/catalog-raft-ui/src/components.tsx` (inline styles instead of Tailwind classes; the SVG root and the primitive tags are drawn by the renderer) |
| `src/features/genui/AGENT_GUIDE.md`, `agentGuideReference.ts`, `tests/genuiAgentGuide.test.ts` | `packages/catalog-raft-ui/src/agentGuide.ts` (a function of a catalog and a profile), `tests/catalog.test.ts` |
| `src/features/genui/GenUI.tsx` (the React half: `renderNode`, `renderOpenElement`, `eventArgument`, `Notice`, `TreeBoundary`, flushSync on dispatch, the visibility effect, `arm` / `runTick`) | `packages/renderer-react/src/{renderTree.tsx,events.ts,SproutSurface.tsx,scheduler.ts,environment.ts}` |
| `src/features/genui/GenUIBlock.tsx`, `GenUIMarkdownBlock.tsx`, `genui.css` (the frame and the wall; not the app's buttons, replay or Markdown glue) | `packages/renderer-react/src/SproutFrame.tsx` (inline styles) |
| `src/features/genui/lab/GenUILab.tsx`, `labRun.ts` (the idea of a lab page) | `demo/` (written new on the packages) |
| (new) | `packages/renderer-react/src/{sourceStream.ts,textInput.tsx,context.ts}`, `packages/compiler/README.md`, `packages/compiler/tests/genuiImports.test.ts` |
| `src/features/genui/lab/cellSources.ts`, `lab/labSources.ts` | `test-fixtures/cellSources.ts`, `test-fixtures/labSources.ts` |
| (new) | `packages/protocol/**`, `packages/validator/src/index.ts`, `packages/validator/tests/vectors.test.ts`, `packages/runtime/tests/genuiFrame.test.ts` |
| `tests/genuiStreamText.test.ts` | `packages/compiler/tests/genuiStreamText.test.ts` (the `streamDisplayText` part) |
| `tests/genuiRuntime.test.ts` | `packages/runtime/tests/genuiRuntime.test.ts` |
| `tests/genuiTimers.test.ts` | `packages/runtime/tests/genuiTimers.test.ts` |
| `tests/genuiSharedState.test.ts` | `packages/runtime/tests/genuiSharedState.test.ts` (the `useSharedState` part) |
| `src/features/genui/compile.ts` (`compile` only) | `packages/runtime/tests/helpers/legacyCompile.ts` (test helper only) |
| `tests/fixtures/genuiExamples.ts` | `test-fixtures/genuiExamples.ts` |
| `src/features/genui/lab/largeSource.ts` | `test-fixtures/largeSource.ts` |
| `src/features/genui/lab/adversarialSources.ts` | `test-fixtures/adversarialSources.ts` |
