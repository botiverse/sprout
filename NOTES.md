# Notes for step 3 (session; the 17 protocol decisions)

Design source: SPEC-latest (v0.4) sections 2, 3, 4, 6, 10 for the session; the architect's
17 rulings (DECISIONS-17, "v5 section 14") for the protocol. Prototype source: slock
`64956a559d`, `packages/web/src/features/genui` (`GenUI.tsx`, `frameGate.ts`,
`sharedState.ts`, `tickBudget.ts`). **Where the step 2 or step 1 notes below say something
else, this section holds** (in particular: what `runtimeEpoch` is, the form of a node id,
which tags are kind "p", how a missing reference is reported).

## What exists

`packages/session` (`@genui/session`), no React, no DOM types (its build uses
`lib: ["ES2022"]`), timers and clock injected:

| File | What it is |
|---|---|
| `src/prepare.ts` | `prepare(options)`: the one async entry. Default: `initEngine` of `@genui/runtime` (wasm QuickJS, asm.js fallback) and a guest factory that gives every surface its own QuickJS runtime. `options.runtime` injects another `GuestRuntimeFactory` (an engine that is not wasm); `options.compiler` another compiler. |
| `src/surface.ts` | `SurfaceImpl`: the orchestration of `GenUI.tsx` (`runSource` -> `runPreview` / `finish`, `readTree` -> `read`, `dispatch`, `arm` / `runTick` -> `arm` / `tick`, the visibility effect -> `setVisibility`, the shared-state effect -> `applyState`). |
| `src/eventValidity.ts` | `staleEventReason`: the one function that decides whether an event may reach the guest. `collectBindings`. |
| `src/sharedOps.ts` | The guest's whole-object write -> per-key `set` operations (the mapping is written out at the top of the file); `SharedState`: confirmed snapshot + bounded pending list, accept / rollback. |
| `src/frameGate.ts`, `src/scheduling.ts` | The prototype's `FrameGate` (clock always injected) and the policy objects `immediate()` (default) / `coalescePerFrame(clock)`. |
| `src/types.ts` | The public types (`Surface`, `FrameResult`, `Effect`, `StateReceipt`, `SurfaceHost`, `SurfaceLimits`, ...). |
| `scripts/bench.mjs`, `BENCH.md` | The measurement script and its last output. |

## Behaviour, and where it differs from the prototype

Kept from the prototype (the spec is silent or agrees): the compile modes `incremental`
(default on) and `cells` (default off; "stream-full" is `incremental: false`; the legacy
compiler is not taken); a chunk that changes no compiled code does not reach the guest;
with cells nothing is loaded before the default export; a program with a top-level
statement, or a finished statement that needs a later one, is loaded whole on every
update; a streaming render with an empty tree keeps the tree that is there
(`EMPTY_TREE`); a failed compile / load / render keeps the last tree and is a diagnostic;
`TickBudget` (200 ms per rolling second, back-off after an interrupt); an interval that
fell behind runs once; limits 32 MiB / 256 KiB / 50 ms per call; `raft` is still the
guest global and no hook returns anything different.

Changed, with the reason:

1. **finishSource starts a new guest instance** unless (a) the strict output is
   byte-identical to a program that was loaded WHOLE and whose render is the frame on
   screen (then nothing runs: reuse), or (b) a person's event reached the guest during
   this revision's preview (then the instance and their local state are kept and the
   strict program is loaded into it; if it cannot render there, a new instance is used
   after all). Reason: the test this step was asked for, "streaming equals one-shot", is
   false with the prototype's in-place load. A guest that ran prefixes of a program can
   hold state only a prefix could make: `seen.current = seen.current || 1` is, one
   character earlier, `seen.current = seen` (fixture `hooks`, 16-character chunks: the
   finished tree was "Objects are not valid as a UI child"). Cost: about what
   `createSurface` costs (2 ms here, BENCH.md), and local state / animations of an
   untouched preview restart at finish. A program loaded by statements is never reused,
   even with identical bytes: the statement loader differs from the whole load for a name
   reassigned by a closure of its own statement (sandboxRuntime.ts, "a program that
   arrives statement by statement").
2. **A new source revision is a new guest instance** under a new runtime epoch (decision
   6: "换 source ... session 更新运行世代"). The prototype reset the stream compiler and
   kept hook state by path. The tree on screen stays until the new instance renders; its
   handlers are stale at once.
3. **Effects.** The prototype called `onSharedWrite` / `onReply` / `onOpenLink` from
   anywhere, at once. Now they are `effects` of the call's `FrameResult`, and by origin:
   - before the strict program of the revision has rendered (preview, `final-invalid`,
     `error`): nothing leaves, nothing is queued (`EFFECT_SUPPRESSED`); a shared-state
     write is taken back in the same call (`__sharedLoad` of the session's view, one more
     render), so the tree never shows a value that was not sent;
   - from a render or a module body (also the render after `applyState`): nothing leaves;
   - from a timer: shared-state writes leave, `raft.reply` / `raft.openLink` do not;
   - from an event: all leave. `raft.openLink` with a URL that is not http(s) is `LINK_BLOCKED`.
4. **Shared state.** `__sharedWrite(whole object)` -> one `{ op: "set", key, value }` per
   key whose JSON differs from the session's view (`src/sharedOps.ts`); a setter that
   stores an equal value sends nothing. One `proposeState { operationId, baseRevision,
   operations }` per call, `baseRevision` = the confirmed revision the surface held.
   Pending operations are bounded (32; over it `STATE_QUEUE_FULL`, taken back).
   `applyState`: `accepted` removes the operation and takes the snapshot as the base (later
   pending operations stay on top); `conflict` takes the server's snapshot and drops the
   operation and every later one (`STATE_CONFLICT`, ids in the message); `denied` drops
   them and keeps the base; `snapshot` is a newer confirmed state (older: `STALE_RECEIPT`).
   After a successful finish with no saved state (revision 0) the defaults of the
   program's `useSharedState` keys come out once as `initState { expectedRevision: 0 }`
   (guest: `__sharedDefaults`). The prototype's debounce, HTTP and socket are not here.
5. **Time.** `tick(nowMs)` on `host.now()`; `host.scheduler` + `host.onFrame` make the
   surface arm itself (the prototype's `arm`). `setVisibility({ visible, foreground })`:
   while either is false no tick reaches the guest (`NOT_VISIBLE`) and the guest's clock
   stands still; on return it goes on from where it stood plus at most `maxCatchUpMs`
   (1000). The prototype resumed on the real clock (an unbounded jump for an animation
   that reads `performance.now()`).
6. **Scheduling.** Default immediate, as the spec requires. `coalescePerFrame(clock)`:
   text is taken at once (offsets answered by the call), compile and render run once in
   the next frame (200 ms fallback timer) and go to `host.onFrame`; `finishSource` cancels
   what waits and runs at once.

### Where the epoch is produced and consumed

| | Where |
|---|---|
| Assigned | `packages/session/src/surface.ts`, `createGuest()`: `epoch: ++this.runtimeEpoch`. Called from the constructor and from `resetGuest()` (a new source revision: `startRevision`; a finish that starts clean: `finish`). Nowhere else. |
| Told to the guest | `BlockOptions.epoch` -> `packages/runtime/src/sandbox.ts` (`__epoch`, after `__defineHosts`) -> `sandboxRuntime.ts` variable `runtimeEpoch` (default 1 for a block made without a session). |
| Written | `sandboxRuntime.ts`: `renderTree` (`frame.runtimeEpoch`) and `serializeProps` (`e` of every binding). `codeVersion` (program loads) is separate and never leaves the guest. |
| Checked for shape | `packages/validator/src/validate.ts` (envelope: exact integer) and `openMode.ts` `checkBinding` (binding). |
| Compared | `surface.ts` `show()`: a frame is committed only if its `runtimeEpoch` is the current instance's and its `frameRevision` is later than the last one accepted. `eventValidity.ts` `staleEventReason`: rules 3 and 5. `shareTree` compares `e` objects when it decides whether a node is unchanged. |
| Handed out | `SurfaceFrame.envelope.runtimeEpoch`; a renderer sends it back as `DispatchInput.epoch`. |

Node ids are opaque to the session: they are map keys in `collectBindings` and nothing else.

## Changes in the other packages

`@genui/runtime`:

- `sandbox.ts`: `BlockOptions.isolated` (a QuickJS runtime per block: `newLimitedRuntime`
  with its own deadline object, memory limit, stack size; disposed with the block),
  `memoryLimit`, `maxStackSize`, `budgetMs`, `epoch`; `SandboxBlock.sharedDefaults()`,
  `SandboxBlock.memory()`. The module-level shared runtime is still what `createBlock`
  uses without `isolated`.
- `sandboxRuntime.ts`: `__epoch` / `runtimeEpoch` (decision 6); `__sharedDefaults` (records
  the initial value of each `useSharedState` key a render read); node id segments
  `n:<index>` / `k:<escaped key>`, a duplicate key takes `n:<index>` (decision 4);
  `references.baseFrameRevision` (decision 13).

`@genui/protocol`, `@genui/validator`: see the decisions table.

## Isolation: per-surface runtime, NOT per-surface WebAssembly instance

Done: every surface of the default factory has its own QuickJS runtime (`JSRuntime`): its
own heap accounting and memory limit, stack limit, interrupt deadline, garbage collector,
atoms and globals. `tests/sessionEvents.test.ts` shows a 2 MiB surface running out of
memory while its neighbour, and the neighbour after it is disposed, go on. The change in
`sandbox.ts` was small (listed above).

Not done, and not hidden: all runtimes are created in the ONE WebAssembly module instance
that `prepare` loaded. They share its linear memory, which grows in steps and never
shrinks, and a fault of the engine itself (not of agent code) is shared. A wasm instance
per surface is possible (`newQuickJSWASMModuleFromVariant` per surface) but is
asynchronous, so it would have to be a pool filled in `prepare`; its cost was not measured.

## Decided (Cody, v5 section 14)

| # | Ruling (short) | Implemented | Remains |
|---|---|---|---|
| 1 | The ten tags are `portable-primitives/1` | `PRIMITIVE_TAGS`, `PRIMITIVES_VERSION`, `PORTABLE_PRIMITIVES` (`protocol/src/primitives.ts`), `schema/genui.primitives.v1.json`; other SVG names only through a catalog, kind "c" | No renderer implements them yet |
| 2 | "p" has its own schema under `portable/1`; `web-open/1` is explicit; the host fixes the profile | `Profile`; `ValidateOptions.profile`, `SurfaceOptions.profile` (default `portable/1`); portable: primitive schema with a `style` prop kind (listed properties), unknown props / style properties / events dropped one by one with `PROP_DROPPED` / `EVENT_DROPPED`; web-open: every native tag is "h" under the open policy; the guest's `g` is never read; `vectors/portable.json` | **The content of the primitive schema is my proposal** (box style: flex, size, spacing, border, text; `id`, `ariaLabel`, `hidden`; SVG = the prototype's strict set): needs review before vectors freeze. No layout semantics beyond the property names. `validateFrame` without `profile` still defaults from `catalog.open` (for callers that only have a catalog); the session always passes one |
| 3 | `root` is an array; empty is legal | Empty root is not rejected and has no diagnostic (vector "an empty root") | The session still keeps the previous tree when a STREAMING render is empty (`EMPTY_TREE`, prototype behaviour); a finished empty tree is committed |
| 4 | Full-path ids, `n:` / `k:` with JSON-Pointer escapes, unique in the whole tree, never cut, over 1000 code points rejects | Guest writes them; validator: opaque, whole-frame uniqueness (references expanded, a kept part carries its id list), no id / duplicate / too long -> frame `rejected` (`INVALID_FRAME`, `LIMIT_EXCEEDED`); session keeps the previous frame | A third segment `r` (what a component returned) exists besides `n:` and `k:` (two components at one path would otherwise share hook state); listed below |
| 5 | Handler id: signed 32-bit, opaque, validated with surface / epoch / frame / node / event name | `checkBinding` (int32); `dispatch({ surfaceId?, epoch, frameRevision, nodeId, name, handler })`; `staleEventReason` | - |
| 6 | `runtimeEpoch` by the session, not per load | See "Where the epoch is produced and consumed" | - |
| 7 | `frameRevision` from 1 per epoch; only monotonic frames of the current epoch; exact integers | `show()` check; validator `isCount`; session inputs (`revision`, `offset`, receipts) refuse non-integers | - |
| 8 | Event names declared; web-open has an allow-list; arguments by schema | Catalog `events`, primitive `events`, `OpenPolicy.events` (default `WEB_OPEN_EVENTS`); the regex is gone | **Arguments are not checked per event**: `boundHandlerArguments` bounds every event the same way (24 fields, strings cut at 4000) |
| 9 | Bare `t`; identity = catalog id + version + `t`; a name twice is an error | `Catalog.id` / `version`, in the validated envelope and the session's (`catalogId`, `catalogVersion`, `profile`); `mergeCatalogs` throws `CatalogError` on a duplicate or reserved name | No alias mechanism (local JSX name -> `t`) beyond registering under another name; nothing invalidates a session when a catalog changes other than making a new surface |
| 10 | Guest 8 / host 32 diagnostics, exact counters, origin, structural ones kept | `Diagnostic.origin`, `stats.guestDiagnostics` / `hostDiagnostics` / `diagnosticsOmitted`; frame-level diagnostics replace the last when full; messages cut by code points | - |
| 11 | `$notice` reserved; a guest cannot send `$` types | Guest node with a `$` type -> `INVALID_NODE`; a catalog cannot register one (`mergeCatalogs`, catalog schema) | Inside `<svg>` a refused node still gives only the diagnostic (no notice node); "shown in the block's host diagnostic area" is the renderer's |
| 12 | `UNKNOWN_COMPONENT` / `UNSUPPORTED_CAPABILITY` / `INVALID_NODE` / `INVALID_FRAME` / `UNSUPPORTED_PROTOCOL` apart | As in the protocol README's table; identity or envelope problems reject the frame, a refused component is a local notice | A tag that is not a plain name (`my-element`) and a tag under the floor (`script`) are both `UNSUPPORTED_CAPABILITY` |
| 13 | References optional; `baseFrameRevision`; atomic; `needsFullSnapshot`; bounded | Guest emits the base; `TreeRefs` stage / commit / rollback, a part id once per epoch; `validateFrame` never throws (`MISSING_REFERENCE` / `FRAME_BASE_MISMATCH` + `needsFullSnapshot`); session: one full snapshot, then references off for the surface; off by default (`compiler.cells`) | The table is not keyed by catalog / profile: a surface has one of each for life |
| 14 | Guest diagnostics optional, strictly checked, kept apart | Code, phase, message checked; `origin: "guest"`; nothing is derived from them | - |
| 15 | `p` / `e` / `c` may be absent, never null; `maxFrameBytes` 1 MiB, `maxItems` 5000 | `INVALID_NODE` for null / wrong type; `MAX_ITEMS` counts nodes and texts, references expanded; `parseFrameText` (UTF-8 bytes, before parsing), `SurfaceLimits.maxFrameBytes` | **Still cut silently**: a `string` prop at its schema's `max`, an event's string fields at 4000 (both the prototype's). `MAX_NODES` is now implied by `MAX_ITEMS` |
| 16 | The catalog is the source; a generated manifest | `capabilityManifest(catalog, profile)` (catalog identity, profile, primitives, components, events, limits) | **No manifest file and no schema for it.** No session capabilities (actions, modules) in it. No cross-language vectors for URL / regex semantics |
| 17 | Phases `state` / `action` / `module`; the listed codes | `DIAGNOSTIC_CODES` / `DIAGNOSTIC_PHASES` and the schema; the session's codes are protocol codes; unknown codes are kept, not renamed | `MISSING_SURFACE_ID`, `DUPLICATE_SURFACE_ID`, `MODULE_NOT_READY`, `MODULE_ASYNC_INIT_UNSUPPORTED` are in the list and nothing here makes them (host adapter / ESM loader) |

Also from the ruling's "必要修正": string limits count code points (`validator/src/text.ts`:
ids, names in messages, diagnostic messages, `string` and `pattern` props) and byte quotas
count UTF-8; NaN / Infinity / fractions / unsafe integers are refused for revisions, epochs,
part ids and handler ids; `__proto__` / `constructor` / `prototype` are never keys (props,
style, events, attributes, shared-state keys). Not converted to code points: the
open-mode attribute and style value length checks (UTF-16 units, which is stricter).

## Spec points of the session that are NOT implemented

- Section 3: `capabilities` is accepted and not read. No `moduleManifest`, no ESM. There is
  no `useAction` in the guest: `applyResult` only closes the request and applies a state
  snapshot the receipt may carry; a result does not reach the program.
- Section 4: the session takes text (UTF-16 offsets); UTF-8 decoding state, `streamId` and
  reconnects are the transport adapter's. Segments that arrive out of order are not
  buffered: a gap is refused and the host sends the missing text (or the whole text so far
  with `setSource`). `digest` is checked only when the host gives a synchronous
  `host.digest` (otherwise `SOURCE_DIGEST_UNCHECKED`); `length` always is. "Keep local
  state only when component identity and hook signature are compatible" is not a check:
  see change 1.
- Section 6: no viewer state, no `schemaVersion`, no explicit path patch, no "save and
  submit" atom; dropped operations are named in the diagnostic and not kept as a draft.
  Action results: see section 3.
- Section 7: promise jobs are never run by the host (`executePendingJobs` is not called),
  so a `then` callback never runs; that is a bound, not a design. Host callbacks are
  bounded only by the 4000-character argument cut.
- Section 10: no work cap across the surfaces of a page; the compiler has a source size
  limit (`maxSourceChars`) and no operation budget; `reducedMotion` is stored and changes
  nothing; input-to-visible time cannot be measured without a renderer.
- No Kotlin run of anything. No renderer.

## DECISION NEEDED (new)

1. **Finish = a new guest instance** (change 1): correct final product, at about 2 ms and
   a restart of untouched local state. The spec's rule (reuse on identical bytes) is
   implemented only for programs loaded whole. Alternative: reuse statement-loaded programs
   too and accept that a prefix can corrupt state.
2. **A person's interaction in the preview keeps the instance** across finish (their
   state survives, the product may then differ from one-shot). Alternative: always reset.
3. **A suppressed preview write is taken back at once** (the click visibly does nothing)
   rather than shown locally until finish.
4. **Effect origins** (change 3): may a timer write shared state? may an effect (`useEffect`) ever?
5. **`initState`** as an effect with the guest's defaults, answered with a `snapshot`
   receipt; `operationId` / `requestId` default to `<surfaceId>/<n>` (unique per mount only;
   `host.newId` for real ones).
6. **Pending operations stay on top of a newer `snapshot` / `accepted` state** for display
   until their own receipt comes.
7. **`maxCatchUpMs` = 1000** and a clock that stands still while frozen; what `reducedMotion` should do.
8. **Isolation level**: a runtime per surface in one wasm instance (above).
9. **The primitive schema's content** (decision 2, "Remains").
10. **`dispatch` input** (`name`, `nodeId`, `event` / `args`) and **`FrameResult`** (`changed`,
    `frame: { envelope, tree, stats }`, `deferred`) are this step's shapes, not the spec's sketch.
11. **Envelope fields added to the schema**: `surfaceGeneration`, `catalogId`, `catalogVersion`, `profile`.
12. **The `r` id segment** (decision 4, "Remains").
13. **A rejected frame leaves the handlers of the tree on screen dead** (the guest already
    replaced its table): events are `STALE_EVENT` until the next committed frame. Alternative:
    ask the guest to render again.

## Tests

Each run as `pnpm exec vitest run <file> --maxWorkers=1` in the package directory
(node v24.22.2, vitest 5.1.0), after the last source change of this step:

| File | Tests passed |
|---|---|
| `packages/compiler/tests/genuiCells.test.ts` | 18 / 18 |
| `packages/compiler/tests/genuiStreamCompiler.test.ts` | 57 / 57 (25 s) |
| `packages/compiler/tests/genuiStreamText.test.ts` | 3 / 3 |
| `packages/protocol/tests/protocol.test.ts` | 15 / 15 |
| `packages/validator/tests/genuiOpenMode.test.ts` | 20 / 20 |
| `packages/validator/tests/semantic.test.ts` | 5 / 5 |
| `packages/validator/tests/shareTree.test.ts` | 3 / 3 |
| `packages/validator/tests/vectors.test.ts` | 55 / 55 |
| `packages/runtime/tests/genuiCells.test.ts` | 29 / 29 (33 s) |
| `packages/runtime/tests/genuiFrame.test.ts` | 9 / 9 |
| `packages/runtime/tests/genuiRuntime.test.ts` | 12 / 12 |
| `packages/runtime/tests/genuiSharedState.test.ts` | 3 / 3 |
| `packages/runtime/tests/genuiStreamCompiler.test.ts` | 13 / 13 (16 s) |
| `packages/runtime/tests/genuiTimers.test.ts` | 9 / 9 |
| `packages/session/tests/sessionStreaming.test.ts` | 64 / 64 (7 s): 21 sources x 3 compile modes, whole vs 16 / 64 / 256 chunks |
| `packages/session/tests/sessionSource.test.ts` | 14 / 14: duplicate, gap, conflict, limit, frame quota, envelope, reuse vs reload, final-invalid, digest |
| `packages/session/tests/sessionEvents.test.ts` | 15 / 15: the validity rule, retained part after an append, replaced tree, epoch change, dispose, isolation |
| `packages/session/tests/sessionEffects.test.ts` | 13 / 13: preview suppression, per-key operations, accepted / conflict / denied / snapshot, queue bound, actions, origins |
| `packages/session/tests/sessionTimers.test.ts` | 7 / 7: tick, self-arming, visibility freeze / bounded resume, budget pause |
| `packages/session/tests/frameGate.test.ts` | 6 / 6: the prototype's 3 FrameGate tests, the two policies |
| `packages/session/tests/semantic.test.ts` | 12 / 12 (hand-derived events) |
| `packages/session/tests/contract.test.ts` | 60 / 60: real guest frames, trees and envelopes against the JSON Schema |

Typecheck: `tsrs --noEmit -p tsconfig.json` (tsrs 0.18.0-ts7.1.0-dev.20260929, the version
slock's root `package.json` pins) passes in all five packages. It was introduced in this
step; the tsc results recorded for steps 1 and 2 below are tsc results. `pnpm -r run build`
(esbuild + `tsc` for declarations) builds all five.

Test changes in existing files: `genuiFrame` / `genuiRuntime` literal ids and epochs;
`genuiCells` reads `needsFullSnapshot` instead of catching `MissingPartError` and clears the
table with `TreeRefs.clear()`; `genuiOpenMode` gives each test node its own id, expects
kind "h" under web-open and "p" for div / span under portable (one test rewritten, five added).

## Not done in this step

- Everything under "Spec points ... NOT implemented" and the "Remains" column.
- `packages/state-action`, `packages/esm-loader`: not in this checkout, not touched.
- The bench has no timer sample from the fixtures (it uses one written for it), reports no
  peak memory and no wasm linear-memory size.
- `validateFrame` vectors for the session-level behaviours (source offsets, effects) do
  not exist as JSON: they are tests of this implementation only.

---

# Notes for step 2 (protocol, validator, the guest emits genui.tree/1)

(Written at step 2. Step 3 changed: `runtimeEpoch`, node ids, kinds / profiles, references, the vector format. See above.)

Design source: SPEC-v3 sections 2, 3 ("JSON 树契约") and 7, plus the architect's v4
decision on node kinds. Prototype source: slock `64956a559d`, `packages/web/src/features/genui`.
The step 1 notes follow below, unchanged; where they say the runtime sources are
byte-identical to the prototype, that held until this step (the compiler's still are).

## Decided (not open)

- **Node kind `g` has exactly three values**: `"c"` registered catalog component, `"p"`
  cross-platform primitive, `"h"` web open-mode HTML / CSS extension element.
- **Text children are bare strings.**
- **The validator sets `g`** from the catalog and the open policy; the guest's value is
  not read at all. Rule (`validate.ts`, `kindOf`): a tag in `PRIMITIVE_TAGS` is `"p"`; any
  other node that came through the open policy is `"h"`; any other node that came
  through a catalog entry is `"c"`. The guest still writes a `g` (the schema requires
  one): `"c"` for a host component marker, `"p"` / `"h"` for a lower-case tag by the same tag list.
- A renderer that meets `"h"`, or a `"c"` type it does not implement, can fall back
  deterministically: what the validator refuses is a `$notice` node whose only child is a text.

## Wire format: old -> new

Every change to `packages/runtime/src/sandboxRuntime.ts`:

| | Prototype | Now |
|---|---|---|
| What a render returns (`__render`, `__dispatch`, `__sharedLoad`, `t` of `__tick`) | JSON of an array `[header?, item*]` | JSON of `{ protocol: "genui.tree/1", runtimeEpoch, frameRevision, references?, diagnostics?, root: [item*] }` |
| `runtimeEpoch` | - | new field: the existing `codeVersion` (successful `__load` / `__loadParts` calls) |
| `frameRevision` | - | new counter `frameSeq`: frames that came out; a render that throws takes none |
| Node | `{ t, k, p, c }` | `{ i, g, t, p, e?, c }` (key order as written) |
| Node key / id | `k`: path relative to the nearest host element (`"0"`, `"k:a"`, `"0/r/2"`) | `i`: the full path from the root, the one that already keyed hook state (`"/0/r"`, `"/0/r/k:a/r"`). `k` is gone. |
| Kind | - | `g`: `"c"` for `{ $host }` types, else `"p"` if the tag is in the primitive list, else `"h"` |
| Handlers | in props: `p.onClick = { $fn: id }` | out of props: `e.click = { h: id, e: runtimeEpoch }`. `e` is absent when the node has no handler. The id numbering is unchanged (0.. by position, children before their parent; negative inside a kept part). |
| Event name | the prop name | the prop name without `on`, first letter lowered (`eventName`) |
| A function under a prop name that is not `on` + capital letter (`render`, `onclick`) | sent as `{ $fn }` (the host dropped it) | not sent, no handler id is taken; the frame gets a `PROP_DROPPED` diagnostic |
| Duplicate React key among siblings | made unique with `#index`, silently | the same, plus a `DUPLICATE_KEY` diagnostic |
| `diagnostics` | - | new: at most 8 per frame (`note`), only for what was rendered in that frame (a kept part is not walked again, so it reports nothing again) |
| Reference mode header | first array item `{ $e: refEpoch }` | envelope field `references: { epoch: refEpoch }`; present exactly when references are on |
| Part definition | `i: id` on the node | `d: id` on the node (`i` is now the node id) |
| Reference | `{ r: id }` | unchanged |
| `__tick` result | `{ t: tree or null, r, n, c }` | `{ t: frame or null, r, n, c }` |

Not changed: the guest global `raft`, hooks, cells, timers, shared state, `__dispatch(id, argsJson)`
and its argument format (`$event`), the handler tables, when a ref epoch ends, limits.

`packages/runtime/src/sandbox.ts`: comments only, plus `import type { GuestFrame }` and the
exported type `TickResult`. It returns the guest's JSON text as it is (no parse on the
hot path). **The host envelope fields are not added here**: marked `TODO(session step)` in
the file header. `validateFrame` takes them as `options.envelope` and returns the complete
`envelope`. `dispatch()` still takes a bare handler id and nobody checks a binding's epoch
or the frame revision yet; that check belongs to the session.

## Validator: differences from the prototype's `validateTree`

- Input is a frame; the envelope is checked first (`UNSUPPORTED_PROTOCOL`, `INVALID_FRAME`: empty tree, `envelope: null`).
- The registry is the `catalog` argument. Open mode is on when the catalog has `open` (it was `options.open`).
- Output node is `{ i, g, t, p, e, c }` (it was `{ t, k, p, c, o? }`); `o: true` became `g: "h"` or `"p"`.
- `$unknown` (`p.name`) and `$notice` (`p.code` `tooDeep` / `tooLarge`, `p.limit`) are one type now:
  `$notice`, kind `"c"`, `p.code` a diagnostic code, the English text fallback as the only child.
- Everything that was only counted is also a diagnostic. `stats` has `droppedEvents` and `diagnosticsOmitted` in addition.
- Handlers: the `handler` prop kind is gone; a component lists `events`. In open mode an event name must match
  `^[a-z][A-Za-z]{1,40}$` (the prototype's `on[A-Z][A-Za-z]{1,40}` without `on`); any `on*` attribute left in props is a string handler and is dropped.
- A reference in a frame when no `TreeRefs` was given throws `MissingPartError` (the prototype would have shown an unknown node).
- A node without a string `t` is an `INVALID_NODE` notice (it was `$unknown` with the name `?`).
- A registered name in the wrong place (svg child outside svg, component inside svg) is `UNSUPPORTED_CAPABILITY`, an unregistered capitalised name `UNKNOWN_COMPONENT`.
- `propSchema`: a pattern's `chars` is the regex source text (a catalog is JSON). `openMode`: the lists are a policy object; `WEB_OPEN_POLICY` is the prototype's.
- `scopeCss.ts` and `motion.ts` are byte-identical. Neither they nor `openMode.ts` need the DOM. `isSafeUrl` and `openUrl` call `new URL(...)`
  as in the prototype: the WHATWG URL parser is the validator's one platform dependency (declared in `src/url.d.ts`; a Kotlin port needs an equivalent).
- Kept as it was, on purpose: unknown inside `<svg>` gives no notice node (only the diagnostic); a children array below level 40 is too deep even when empty;
  string cut / number clamp rules; `ariaLabel` from `<title>`; ids prefixed; `<a>` gets `target` / `rel`.

## DECISION NEEDED

The 17 items that were listed here were ruled on (DECISIONS-17): they are in the table
"Decided (Cody, v5 section 14)" of the step 3 notes above, each with what was implemented
and what remains.

## Tests

Brought back from the prototype (bodies changed only for the encoding; each file says how):

| Prototype | Now |
|---|---|
| `tests/genuiCells.test.ts`: "every prefix: the tree with cells is the tree without" (21 sources + "the cells do skip work"), "cells under state, handlers, effects and timers" (7) | `packages/runtime/tests/genuiCells.test.ts` |
| `tests/genuiOpenMode.test.ts` (whole file) | `packages/validator/tests/genuiOpenMode.test.ts` |
| `tests/genuiStreamCompiler.test.ts`, `describe("shareTree")` | `packages/validator/tests/shareTree.test.ts` (+1 test for kind / id / epoch) |

Still skipped: `describe("FrameGate")` (session step); the react-markdown, legacy-repair and agent-guide tests (as in step 1).

Changed runtime tests: `genuiRuntime`, `genuiTimers`, `genuiSharedState` read `.root` of the frame and `e.<event>.h` instead of `p.<prop>.$fn`; two literal trees were rewritten.
`genuiStreamCompiler` compares the frames' `root` (two blocks that reach the same program by different ways do not count loads alike).
New: `packages/runtime/tests/genuiFrame.test.ts`, `packages/protocol/tests/protocol.test.ts` (ajv, draft 2020-12, a devDependency of that package only), `packages/validator/tests/vectors.test.ts`.

Results, each as `pnpm exec vitest run <file> --maxWorkers=1` in the package directory (node v24.22.2, vitest 5.1.0), after the last source change:

| File | Tests passed |
|---|---|
| `packages/protocol/tests/protocol.test.ts` | 13 / 13 |
| `packages/validator/tests/genuiOpenMode.test.ts` | 14 / 14 |
| `packages/validator/tests/shareTree.test.ts` | 3 / 3 |
| `packages/validator/tests/vectors.test.ts` | 37 / 37 |
| `packages/compiler/tests/genuiStreamCompiler.test.ts` | 57 / 57 (27 s) |
| `packages/compiler/tests/genuiCells.test.ts` | 18 / 18 |
| `packages/compiler/tests/genuiStreamText.test.ts` | 3 / 3 |
| `packages/runtime/tests/genuiRuntime.test.ts` | 12 / 12 |
| `packages/runtime/tests/genuiTimers.test.ts` | 9 / 9 |
| `packages/runtime/tests/genuiSharedState.test.ts` | 3 / 3 |
| `packages/runtime/tests/genuiFrame.test.ts` | 7 / 7 |
| `packages/runtime/tests/genuiStreamCompiler.test.ts` | 13 / 13 (17 s) |
| `packages/runtime/tests/genuiCells.test.ts` | 29 / 29 (35 s) |

`tsc --noEmit -p tsconfig.json` passes in all four packages; `pnpm -r run build` builds all four.

Checked once by hand, not an automated test: every frame the guest produced while streaming the 13 corpus and adversarial sources with cells and references on passed `genui.tree.v1.schema.json`, and every validated tree passed `$defs/validatedItems` (the runtime package has no JSON Schema validator among its dependencies).

## Not done in this step

- Session, renderers, state / actions, ESM loading (out of scope).
- The host envelope fields are not stamped by `sandbox.ts`, and stale events are not refused (session step).
- No Kotlin run of the vectors. Their expected values come from this validator (`scripts/write-vectors.mjs`) and were read case by case, not derived independently.
- No measurement of what the longer ids and the envelope cost per frame.
- `packages/protocol/vectors/limits.json` is 389 KB (two frames of 5000 nodes).

---

# Notes for step 1 (faithful move)

Source of truth: slock repo, commit `64956a559d`, `packages/web/src/features/genui` and
`packages/web/tests`. Paths below are relative to `packages/web/` there.

## Deviations from the prototype source

Library sources: **none**. Checked with `diff -r` / `cmp` against the files at the commit:

- `packages/compiler/src/{streamCompiler.ts,emit.ts,sucrase/**}` = `src/features/genui/stream/**`, byte-identical (the relative imports between them did not need to change because the directory moved as a whole).
- `packages/compiler/src/streamText.ts`, `packages/runtime/src/{sandboxRuntime.ts,sandbox.ts,tickBudget.ts}`: byte-identical.

New files (not in the prototype):

- `packages/compiler/src/index.ts`: re-exports `StreamCompiler`, `compileTolerant`, `compileStrict`, the types `StreamCompileResult`, `CellOptions`, `CellDefinition`, `CompiledStatement` (everything `streamCompiler.ts` exports) and `streamDisplayText`.
- `packages/runtime/src/index.ts`: `export *` of `sandbox.ts` and `tickBudget.ts`, and `SANDBOX_RUNTIME`.
- Build scripts, `package.json`, `tsconfig*.json`, `vitest.config.ts`.

Things that are not source changes but are choices of this step:

- The IIFE global is named `GenUICompiler` (the name the earlier benchmark, `bench-compiler/compiler-only.ts`, used). It additionally carries `streamDisplayText` because the bundle is built from the package entry.
- `dist/index.js` of each package is bundled by esbuild rather than emitted by tsc: the prototype's imports have no file extensions (`moduleResolution: bundler`), and adding them would have touched every vendored file.
- `tsconfig` flags are the prototype's (`strict`, target ES2022, bundler resolution). The compiler is checked with `lib: ["ES2022"]` and `types: []`; the runtime with `lib: ["ES2022", "DOM"]` because `sandbox.ts` uses `performance.now()` and `console.error`.
- `vitest` resolved to 5.1.0 (`^5.0.3` as in the prototype), `typescript` 6.0.3, `esbuild` 0.28.2. `testTimeout: 0` / `hookTimeout: 0` / `pool: "forks"` as in the prototype's config; `maxWorkers: 1` is also set in the config files.

## Cut dependencies

None were needed: `streamCompiler.ts`, `emit.ts`, the parser fork, `streamText.ts`, `sandboxRuntime.ts`, `sandbox.ts` and `tickBudget.ts` import nothing app-specific at the commit. `sandbox.ts` imports only `quickjs-emscripten-core` (and, dynamically, the two `@jitl` variants) and `./sandboxRuntime`. So no injected interface was introduced.

Kept as it is, to be looked at in later steps (not changed here, because that would be a redesign):

- The guest global is still called `raft` (`raft.reply`, `raft.openLink`), and `BlockCallbacks` still has `onReply` / `onOpenLink`. They are already callbacks injected by the caller, with no import of the app; only the name is app-flavoured.
- `sandbox.ts` keeps module-level state (one shared QuickJS runtime, one deadline) and calls `console.error` when a host callback throws.
- The parser fork keeps module-level singleton state (one parse at a time).

## Left out

- Legacy compile path: `compile.ts` (`compilePartial`), `repair.ts`, the npm `sucrase` dependency. The streaming compiler does not import them. The 9-line `compile` function alone is copied into `packages/runtime/tests/helpers/legacyCompile.ts` because the prototype's runtime tests load their sources with it and the streaming test uses it as the reference; `sucrase@3.35.1` is a devDependency of `@genui/runtime` for that only.
- Everything else in the feature directory (registry, validators, shareTree, frameGate, open mode, CSS scoping, motion, GenUI components, shared-state store, replay, lab): later steps.

## Tests

Changes in ported tests are import paths, plus the removal of the blocks listed as skipped. Test bodies are unchanged.

| Prototype test file | Ported | Skipped, and why |
|---|---|---|
| `tests/genuiStreamCompiler.test.ts` | `compileTolerant` cases, `StreamCompiler` freezing, "every prefix: valid JavaScript, incrementally the same" -> `packages/compiler/tests/`. "every prefix: the tree never shrinks ... the end is the reference's" -> `packages/runtime/tests/` (needs the sandbox; `@genui/compiler` is a devDependency there). | `describe("shareTree")` (2 tests): `shareTree.ts` and the `VNode` type of `registry.tsx` belong to the protocol step. |
| `tests/genuiCells.test.ts` | `describe("the emitter: which elements become cells")` -> `packages/compiler/tests/`. | "every prefix: the tree with cells is the tree without", "cells under state, handlers, effects and timers": their `Streamer` needs `validateTree`, `TreeRefs`, `MissingPartError`, `HOST_COMPONENT_NAMES` (`registry.tsx`, imports React and raft-ui) and `shareTree`. `describe("FrameGate")`: `frameGate.ts` is not in this step. **Consequence: the guest's cells and references (`__c`, `__f`, `__delta`, `cellStats`, `render(true)`) are moved but have no test here until the validator step.** |
| `tests/genuiStreamText.test.ts` | `describe("streamDisplayText")` -> `packages/compiler/tests/`. | "a genui fence in a message that is still arriving": needs react, react-dom/server, react-markdown and `genuiSource.ts`. |
| `tests/genuiRuntime.test.ts` | whole file -> `packages/runtime/tests/`. | - |
| `tests/genuiTimers.test.ts` | whole file -> `packages/runtime/tests/`. | - |
| `tests/genuiSharedState.test.ts` | `describe("useSharedState")` -> `packages/runtime/tests/`. | `describe("genuiBlockIndexAt")`: tests `genuiSource.ts`. |
| `tests/genuiStreaming.test.ts` | - | react-markdown, `genuiSource.ts`, legacy `compilePartial`. |
| `tests/genuiRepair.test.ts` | - | legacy path only. |
| `tests/genuiOpenMode.test.ts` | - | registry, open mode, CSS scoping, motion. |
| `tests/genuiAgentGuide.test.ts` | - | registry and the agent guide. |

Fixtures: `tests/fixtures/genuiExamples.ts` (one import path changed), `lab/largeSource.ts`, `lab/adversarialSources.ts`, copied to `test-fixtures/`. `lab/cellSources.ts` and `lab/labSources.ts` are only used by the skipped parts.

## Test results

Each run as `pnpm exec vitest run <file> --maxWorkers=1` in the package directory (node v24.22.2, vitest 5.1.0).

| File | Tests passed |
|---|---|
| `packages/compiler/tests/genuiStreamCompiler.test.ts` | 57 / 57 (26 s) |
| `packages/compiler/tests/genuiCells.test.ts` | 18 / 18 |
| `packages/compiler/tests/genuiStreamText.test.ts` | 3 / 3 |
| `packages/runtime/tests/genuiRuntime.test.ts` | 12 / 12 |
| `packages/runtime/tests/genuiTimers.test.ts` | 9 / 9 |
| `packages/runtime/tests/genuiSharedState.test.ts` | 3 / 3 |
| `packages/runtime/tests/genuiStreamCompiler.test.ts` | 13 / 13 (15 s) |

`tsc --noEmit` passes for both packages (sources and tests).

Bundle: `packages/compiler/dist/compiler.iife.js` 271,564 bytes (39,807 gzip); `compiler.iife.min.js` 93,846 bytes (23,457 gzip). Both were loaded once into a QuickJS context (quickjs-emscripten 0.32.0, wasm) by hand: `GenUICompiler.compileStrict` and `new GenUICompiler.StreamCompiler(true, {}).update(...)` gave the outputs the tests expect. That check is not an automated test yet.
