# @genui/protocol

`genui.tree/1` as pure data: TypeScript types and constants (`src/`), JSON Schemas
(`schema/`, draft 2020-12) and test vectors (`vectors/`). No dependencies, no DOM or Node
APIs; it does not know React, QuickJS, Raft or HTTP. The schemas and vectors are plain
JSON so that a Kotlin implementation uses the same files.

| File | What it fixes |
|---|---|
| `schema/genui.tree.v1.schema.json` | The frame (root schema: as the guest emits it; `$defs/completeFrame`: with the host fields), `$defs/node`, `text`, `reference`, `eventBinding`, `diagnostic`, `diagnosticCode`, `handlerArguments` / `eventArgument` (host to guest), `validatedItems` (the tree after validation). `x-genui-keys` is the compact-to-long key mapping, `x-genui-primitive-tags` the kind "p" set. |
| `schema/genui.catalog.v1.schema.json` | A catalog: its `id` and `version`, component name to prop schemas, events, children policy; the optional open policy (the floor and the event list of `web-open/1`). |
| `schema/genui.primitives.v1.json` | The portable primitives (`portable-primitives/1`): for each of the ten tags its props, style properties and events; the profiles; the default event list of `web-open/1`. The same data as `src/primitives.ts`. |
| `schema/genui.limits.v1.json` | Every limit by name (the same numbers as `src/limits.ts`). |
| `schema/genui.vectors.v1.schema.json` | The vector file format below. |

## The frame

```json
{
  "protocol": "genui.tree/1",
  "surfaceId": "todos-7", "sourceRevision": 1, "stateRevision": 12,
  "runtimeEpoch": 3, "frameRevision": 18,
  "root": [
    { "i": "/n:0/r", "g": "c", "t": "Checkbox",
      "p": { "checked": true, "label": "Write the report" },
      "e": { "change": { "h": 23, "e": 3 } },
      "c": [] }
  ]
}
```

- Envelope, long keys. The guest writes `protocol`, `runtimeEpoch`, `frameRevision`, `root`,
  and when they apply `references` and `diagnostics`. The host adds `surfaceId`,
  `sourceRevision`, `stateRevision`, and may add `surfaceGeneration`, `catalogId`,
  `catalogVersion`, `profile` (`HostEnvelope` in `src/frame.ts`; the schema's property
  list and the type are kept equal by a test). A field of the same name in a guest's
  frame never overrides the host's.
- `surfaceGeneration` is the host's PERSISTENT generation of a surface id (a reused id
  starts a new one). It is independent of `runtimeEpoch`: replacing the guest instance
  does not change it. A local-only surface has none: absent is not generation 0. A host
  counter that is present and not an exact integer refuses the frame (`INVALID_FRAME`).
  Hand-derived cases: `vectors/semantic.json`, `envelopes`.
- `runtimeEpoch` is the epoch of the guest instance. The session assigns it when it
  creates or replaces an instance and tells the guest, which echoes it in every frame and
  every event binding. A streamed load or append does not change it; how many programs a
  guest has loaded is internal to the guest. `frameRevision` counts the frames of one
  guest instance from 1 and restarts with a new epoch. Every revision, epoch and part id
  is an exact integer in 0..`Number.MAX_SAFE_INTEGER` (no fractions, no rounding).
- `root` is an array of items (a root component may return several nodes, or text). An
  empty array is legal and is a visible clearing: a host commits it like any other frame.
- Quotas at the boundary: the JSON text of a frame is at most `MAX_FRAME_BYTES` (1 MiB,
  UTF-8 bytes, checked before parsing); a frame has at most `MAX_ITEMS` (5000) items,
  counting nodes and text items, references expanded. Limits on strings count Unicode
  code points. `__proto__`, `constructor` and `prototype` are never taken as a prop,
  style property, event or state key.
- An item is a **text node** (a bare string; neighbours are not merged), a **node**, or in
  reference mode a **reference**.
- A node uses compact keys. The mapping is fixed:

  | Key | Long name | Value |
  |---|---|---|
  | `i` | id | String made by the guest: the path of the node from the root, one segment per level: `n:<index>` for a child without a key, `k:<key>` for an explicit React key with `~` written `~0` and `/` written `~1` (as in a JSON Pointer), and `r` for what a component returned. These are the only three kinds of segment (grammar: `/n:<integer>`, `/k:<escaped key>`, `/r`); `r` is the fixed component-return boundary and never a user key (the key `r` is `k:r`, the key `n:0` is `k:n:0`); a fragment adds no segment. No function name or source position is part of an id. Hand-derived cases: `vectors/semantic.json`, `idCases`. A key that occurs twice among siblings gives the later child the identity of its position (`n:<index>`) and a `DUPLICATE_KEY` diagnostic. To everyone but the guest the id is opaque: compared, never parsed, never cut. It is unique in the whole frame (references expanded) and at most 1000 code points; a frame with a node without an id, with one id twice, or with a longer id is refused as a whole. |
  | `g` | kind | `"c"` catalog component, `"p"` portable primitive (profile `portable/1`), `"h"` HTML / SVG element (profile `web-open/1`). From the guest it is a claim; the validator sets it from the catalog and the surface's profile and never reads the claim. |
  | `t` | type | Component name or tag. Its full identity is (catalog id, catalog version, `t`). A name that starts with `$` is the host's: a guest node with one is `INVALID_NODE`. |
  | `p` | props | JSON values only. Never a handler. May be absent (= `{}`); `null` or a non-object is `INVALID_NODE`. |
  | `e` | events | Event name to `{ "h": handler id, "e": epoch }`. The name is the JSX prop without `on`, first letter lowered (`onClick` is `click`, `onCheckedChange` is `checkedChange`), and must be one the catalog entry, the primitive or the open policy lists. `h` is an opaque signed 32-bit integer (its sign means nothing); `e` is the frame's `runtimeEpoch`. A host hands `h` back only together with surface, epoch, frame revision, node id and event name, and only for the frame it has committed. May be absent (= `{}`). |
  | `c` | children | Items. May be absent (= `[]`). |
  | `d` | definesPart | Reference mode only, see below. |

- Only bounded JSON crosses: no functions, elements, DOM / native references or host handles.

### Profiles

A surface has one profile, chosen by the host when it creates the surface
(`src/primitives.ts`). `portable/1`: a lower-case tag is drawn only when it is one of the
ten portable primitives (kind `p`, validated by `portable-primitives/1`: listed props, a
`style` object of listed properties, listed events; everything else is dropped with a
diagnostic) or a name the catalog registers (kind `c`); any other tag is
`UNSUPPORTED_CAPABILITY`. `web-open/1`: a lower-case tag is the HTML / SVG element itself
(kind `h`, also `div` and `svg`), checked by the catalog's open policy. Catalog
components are kind `c` in both. The primitive set says what can be declared and
validated; it does not say every platform has implemented it (a host that has not
answers `UNSUPPORTED_CAPABILITY`).

### Primitives versions

A surface draws ONE primitives version, chosen by its host beside the profile
(`primitivesVersion`: validator option, session `SurfaceOptions`, `SproutSurface` prop,
`agentGuide` option). Without one it is `portable-primitives/1`, which draws what it
always drew. `PRIMITIVES_VERSIONS` is what this implementation knows; an end asked for a
version it does not know refuses (`portablePrimitives()` is null, `validateFrame` rejects
with `UNSUPPORTED_CAPABILITY`, `createSurface` throws `ConfigurationError`): it never
draws another version under that name. The tree protocol and the guest ABI are the same
for every primitives version.

- `portable-primitives/1`: below. `schema/genui.primitives.v1.json`, `vectors/portable-semantic.json`.
- `portable-primitives/2`: /1 and a span's `opacity` (a number 0..1, default 1, out of
  range dropped). GROUP opacity: the span's content is composited as one layer drawn with
  the opacity (CSS `opacity`), not the alpha of a colour; nested spans are layers in
  layers; a colour's own alpha is kept and applied once; no change to layout, hit area
  or accessibility (0 is not `hidden`). `PORTABLE_PRIMITIVES_2`,
  `schema/genui.primitives.v2.json`, `vectors/portable-semantic.v2.json` (with
  `expect.groupOpacity` for renderers). A platform that can only change a run's colour
  declares /2 unsupported; it does not approximate.

### Portable primitives (`portable-primitives/1`, a draft until frozen)

The contract ruled in SPEC section 15, item 9; `src/primitives.ts` has it as data
(`PORTABLE_PRIMITIVES`, `PORTABLE_DEFAULTS`, `PORTABLE_UNITS`, `PORTABLE_STYLE_RULES`,
`PORTABLE_SVG_RULES`) and `schema/genui.primitives.v1.json` the same for other languages.
Anything a primitive does not list is dropped with `PROP_DROPPED` / `EVENT_DROPPED`;
**nothing is cut or clamped**: a value outside its range or over its length is dropped.

- **`div`**: props `style`, `id`, `ariaLabel` (at most 200 code points), `hidden`; event
  `click`. A border-box flex container: column by default, items stretched, packed at
  the start, gap / padding / border 0, opacity 1, no margin. Style: `display`
  (`flex` | `none`), `flexDirection` (`row` | `column`), `alignItems`
  (`start` | `center` | `end` | `stretch`), `justifyContent`
  (`start` | `center` | `end` | `space-between`), `gap`, `width` / `height` and their
  `min` / `max`, `padding` and the four sides (a side wins), `borderWidth`,
  `borderColor`, `borderRadius`, `backgroundColor`, `opacity`, and the text styles. No
  grow / shrink / basis, wrap, alignSelf, margin, overflow, `display: block`: a row does
  not wrap and does not shrink its items. `hidden: true` is `display: none`.
- **`span`**: the same props; style: only the text styles `color`, `fontSize`,
  `fontWeight`, `fontStyle`, `textDecoration`, `lineHeight`, `textAlign`. It holds
  strings and spans only. In a div, a run of neighbouring strings and spans, in any
  mix, is one text item (one inline flow; `portableItems`): a span is a run in it,
  never a flex item.
- **Units.** A box length is a JSON number in 0..1,000,000: CSS px on the web, dp in
  Compose. `fontSize` and `lineHeight` are numbers: CSS px / sp; `lineHeight` is an
  absolute line height, not a multiplier. A string (`"12px"`, `"50%"`, `"1em"`,
  `"auto"`, `"calc(...)"`, `"12"`) is not a length. SVG geometry is in user units of the
  viewBox (a number; coordinates may be negative, sizes and radii may not); angles are degrees.
- **Combinations** (`PORTABLE_STYLE_RULES`): `minWidth <= maxWidth`,
  `minHeight <= maxHeight`, `lineHeight >= fontSize` (same style object), the padding of
  an axis fits in `width` / `maxWidth` (`height` / `maxHeight`). A style that breaks one
  is dropped as a whole (one `PROP_DROPPED` for `style`).
- **SVG**: `svg` (width, height, viewBox, preserveAspectRatio `none` | `xMidYMid meet`,
  fill, stroke, strokeWidth, opacity, id, ariaLabel, hidden) holds `g`, shapes, `text`,
  `linearGradient`; `g` holds `g`, shapes, `text`; `linearGradient` holds `stop`; `text`
  holds strings. `path` (`d`: parsed path data, at most 4000 code points), `circle`
  (cx, cy, r), `rect` (x, y, width, height, rx, ry), `text` (x, y, fontSize, fontWeight,
  textAnchor; baseline alphabetic). Presentation: fill, stroke, strokeWidth,
  strokeLinecap, strokeLinejoin, opacity, fillOpacity, strokeOpacity, fillRule,
  transform, id. `linearGradient`: id, x1 / y1 / x2 / y2 (a number, or `"n%"`),
  gradientUnits, gradientTransform; `stop`: offset, stopColor, stopOpacity. Per svg root
  (`PORTABLE_SVG_RULES`): ids are unique; `url(#id)` names a linearGradient of the same
  root; a numeric gradient coordinate is in 0..1 with objectBoundingBox units; stop
  offsets do not decrease (a stop that does is left out, `INVALID_NODE`). No clipPath,
  mask, clipRule, dash arrays, other baselines. `click` is not on a gradient or a stop.
- **Canonical forms** (what a validator writes out; the same input gives the same value
  on every platform): a colour is `#rrggbbaa` lower case (`#RGB` / `#RGBA` doubled,
  `ff` added without alpha; `transparent` = `#00000000`, `black` = `#000000ff`,
  `white` = `#ffffffff`) or `currentColor`; `none` and `url(#<prefix><id>)` only for an
  SVG fill / stroke; `fontWeight` is the number (`normal` 400, `bold` 700); a stop
  `offset` is the number in 0..1; a viewBox is `"x y w h"`; a transform is
  `translate(tx ty)` / `scale(sx sy)` / `rotate(a)` / `rotate(a cx cy)` joined by one
  space, with every argument written (ty = 0, sy = sx) and no unit; path data is passed
  as written. A transform list is composed as SVG does (column vectors, left to right):
  `translate(10,0) scale(2)` maps (1,0) to (12,0).
- **Defaults** (`PORTABLE_DEFAULTS`): svg 300 x 150 when neither side is given, the
  missing side from the viewBox's ratio when one is; shapes fill `currentColor`, stroke
  `none`, strokeWidth 1; gradient from 0% 0% to 100% 0% in objectBoundingBox units;
  stop offset 0, colour `#000000ff`, opacity 1. Fonts (family, default size and line
  height) are the host's and go in its manifest (`capabilityManifest(catalog, profile,
  hostDefaults)`).
- What the validator does not check: `lineHeight` against an inherited or default font
  size; a renderer's gradient interpolation (ruled: sRGB, premultiplied alpha).
- Hand-derived vectors: `vectors/portable-semantic.json`.

### Resources

A URL the page would FETCH never reaches a tree by itself, under any profile. A URL
attribute is a link only as `href` / `xlink:href` of `a` / `area`, and `cite`; anywhere
else (`src`, `srcSet`, `poster`, SVG image `href`, `background`, `data`, `manifest`, and
a catalog prop of kind `resource`) it is a resource: an inline `data:image/` URL of at
most `MAX_DATA_IMAGE_CHARS` (8000) passes; an absolute http(s) URL passes only as the
URL the host's `resolveResource(url, kind)` returns for it (`kind`: `image`, `media`,
`other`); everything else is `RESOURCE_BLOCKED`. A blocked image (`img`, SVG `image`) is
replaced by a `$notice` whose text is its `alt` (`"Image not shown"` without one; left
out inside a drawing); for another element the attribute is dropped. CSS loads nothing:
a `url()` that is not `#id` or `data:image/`, `@import` and `@font-face` are dropped
whatever the resolver says. Hand-derived vectors: `vectors/resources-semantic.json`.

### Reference mode (optional, negotiated)

A frame is a full tree unless its envelope has
`"references": { "epoch": n, "baseFrameRevision": b }`. Then a node may carry `"d": id`
(the host keeps what the node validates to as part `id`), and an item may be `{ "r": id }`:
the part sent earlier in the same epoch, at the same place (same depth, same svg
context). `b` is the `frameRevision` of the reference frame this one is based on; the
first frame of an epoch has `b` = 0, holds no reference, and replaces the host's table.
A part id is defined once per epoch. **A frame that fails changes nothing**: its
definitions are staged and enter the table only when the whole frame validated. A host
that does not have a part (`MISSING_REFERENCE`), or whose last committed reference frame
is not `b` (`FRAME_BASE_MISMATCH`), rejects the frame with `needsFullSnapshot` and asks
the guest for one full snapshot; it never guesses. A full-tree frame must hold neither
`d` nor `r`. The table is for one surface, runtime epoch, catalog and profile.

### After validation

`$defs/validatedItems`: the same node with every key present and `g` set by the
validator. What cannot be drawn is a notice in place: `{ "g": "c", "t": "$notice",
"p": { "code": <diagnostic code>, "name"?: ..., "limit"?: ... }, "c": [<text fallback>] }`.
A renderer that does not implement a `c` type, or does not draw `h`, shows the text.

## Host to guest: handler arguments

Always a JSON array; an event-like value in it is `{ "$event": fields }`. Every event
has ONE argument schema, named by a kind (`src/events.ts`; the schema's
`x-genui-event-arguments`):

| Kind | Arguments | Events (`EVENT_ARGUMENTS`) |
|---|---|---|
| `boolean` | exactly one boolean | `checkedChange` |
| `string` | exactly one string of at most 4000 code points | `valueChange` |
| `input` | none, or one `$event` with `type`, `value`, `checked` | `change`, `input` |
| `pointer` | none, or one `$event` with `type`, `clientX`, `clientY`, `offsetX`, `offsetY`, `button` and the four modifier keys | `click` and the other mouse / pointer / drag events |
| `wheel` | the pointer fields and `deltaX`, `deltaY` | `wheel` |
| `key` | none, or one `$event` with `type`, `key`, `code` and the modifiers | `keyDown`, `keyUp`, `keyPress` |
| `generic` | none, or one `$event` with `type` | every other event |

A catalog component may name another kind for one of its events (`eventArgs`).
A component with `controlledProps` (the control's own value: `Input.value`,
`Checkbox.checked`) bounds the text of its `input` / `string` events by the smallest
`max` of its controlled string props instead of 4000: one number for what the field may
be given and what it may send (`eventTextLimit` in the validator). On the way in, a
controlled value that does not fit its schema refuses the WHOLE frame (`LIMIT_EXCEEDED`
for a limit, `INVALID_FRAME` otherwise; the diagnostic has `nodeId` and `field`): it is
not dropped (the control would silently turn uncontrolled) and not cut. Other props
that do not fit are dropped with `PROP_DROPPED`, never shortened. Hand-derived cases:
`vectors/controlled.json`.
Arguments that do not fit (another count or type, a field that is not listed, a number
that is not finite, `value` over 4000 code points, `type` / `key` / `code` over 64) are
refused AS A WHOLE with `INVALID_EVENT` and the guest is not called: nothing is cut,
dropped, moved up or partly kept. The guest builds an event-like object from `$event`:
`value` and `checked` become `event.target.value` / `.checked` (also `event.value`,
`event.checked`); every other field is copied onto the event. Hand-derived cases:
`vectors/session-semantic.json`, `eventArguments`.

## Diagnostics

`{ code, phase, message, line?, nodeId?, origin?, incomplete? }`. `incomplete: true` is set by the session on a diagnostic of a streaming preview that is about the compiler's completion of an unfinished text (a compile error of a prefix, `NO_ROOT_COMPONENT`, `EMPTY_TREE`, a `RUNTIME_ERROR` while the text so far is not a complete program): expected, may be collapsed while the source streams; it is never set after the finish. `origin` is set by the host on what it hands on: `guest` for a diagnostic the guest put in its frame (at most 8; a claim of untrusted code, nothing is concluded from it), `host` for what the validator or the session found (at most 32 in all; the rest is counted in `stats.diagnosticsOmitted`, with `stats.guestDiagnostics` / `hostDiagnostics` per origin, and a diagnostic about the frame as a whole is never the one left out). Codes (`DIAGNOSTIC_CODES`):

| Code | Meaning | Made by, today |
|---|---|---|
| `COMPILE_ERROR` | The source did not compile. | session |
| `NO_ROOT_COMPONENT` | No default export / no root component (yet). | session |
| `RUNTIME_ERROR` | Agent code threw (load, render, handler, timer). | session |
| `INTERRUPTED` | A call ran over its time budget. | session |
| `EMPTY_TREE` | A PREVIEW whose source is not a complete program yet rendered nothing: the tree on screen is kept. (A legal empty root of a complete program is not this: it is committed.) | session |
| `TIMERS_DROPPED`, `TIMERS_PAUSED`, `ENGINE_FAILED` | More than 64 pending timers; timers paused for being too busy; the engine did not start. | session |
| `DUPLICATE_KEY` | Two siblings share a React key: the later one is told apart by its position. (Two nodes with one id anywhere in a frame are not this: the frame is `INVALID_FRAME`.) | guest |
| `PROP_DROPPED` | A prop that is not in the schema or does not fit (validator); a function under a prop name that is not an event (guest). | guest, validator |
| `EVENT_DROPPED` | An event the component does not have, or a malformed binding. | validator |
| `UNKNOWN_COMPONENT` | A component name that is not in the catalog (an unknown identity). | validator |
| `UNSUPPORTED_CAPABILITY` | A known thing the profile or the place does not support: a lower-case tag that is not a primitive (portable/1) or is under the floor (web-open/1), a registered name where it cannot be (an SVG child outside svg, anything but strings and spans in a span, a text in an svg). From the session: a capability that was asked for and is not implemented (`useAction`, modules), or a write / action for which the host gave no unique id. | validator, session |
| `INVALID_NODE` | An item that is not a string, node or reference (an explicit `null` included: it is left out and reported, not skipped); a node without a type, with a `$` type, or with `p` / `e` / `c` that is null or of another type. A notice in its place. | validator |
| `TREE_TOO_DEEP`, `TREE_TOO_LARGE` | Over `MAX_DEPTH` (40) / `MAX_ITEMS` (5000 nodes and texts): the whole tree is one notice. | validator |
| `UNSUPPORTED_PROTOCOL`, `INVALID_FRAME` | Not `genui.tree/1`; a malformed envelope, a node without an id, one id twice, a part defined twice, text that is not JSON. The frame is rejected: the host keeps the one it had. | validator |
| `MISSING_REFERENCE` | A reference to a part the host does not have at that place. The frame is rejected with `needsFullSnapshot`. | validator |
| `FRAME_BASE_MISMATCH` | Reference mode: the frame is not based on the frame the host committed last. | validator |
| `LIMIT_EXCEEDED` | A quota was exceeded (frame bytes, items, id length, source size). | validator, session |
| `SOURCE_GAP`, `SOURCE_CONFLICT`, `SOURCE_STALE`, `SOURCE_DIGEST_MISMATCH`, `SOURCE_DIGEST_UNCHECKED` | A source segment skipped text / does not continue the revision / is for an old or finished revision; the finished source is not the one sent; a digest was given and could not be checked. | session |
| `SOURCE_ABANDONED` | The source revision ended without its completion: its stream was cancelled or failed (`abandonSource`). The surface's status is `cancelled` / `error`, the picture (an unfinished preview) is read-only and is never reported as the finished interface. Also reported for text or a completion that arrives for that revision afterwards: nothing is applied, another source needs a new revision. | session |
| `STATE_UNCERTAIN` | A shared-state request got no answer (the host said `uncertain`: a timeout, a lost connection, a 5xx). Unknown is not cancelled: the request keeps its id and body, later writes wait (shown locally, not sent), nothing is shown as saved. The same request is sent again by `retryState()`; a receipt ends it. With the host's declared revision fence a confirmed snapshot above the request's expected revision ends it too. | session |
| `SURFACE_DISPOSED`, `STALE_EVENT`, `STALE_RECEIPT`, `NOT_VISIBLE` | A call on a disposed surface; an event that is not of the committed frame (or of a surface that is inert, or of another surface / generation); a receipt nobody waits for or for another surface; a tick while the surface is frozen. | session |
| `INVALID_EVENT` | The arguments of an event do not fit its schema: the whole dispatch is refused, the guest is not called. | session |
| `EFFECT_SUPPRESSED`, `LINK_BLOCKED` | A shared-state write or an action was asked for where it may not be: in a preview, or by code that is not an event handler (the message names the origin: `[origin: module | render | effect | timer]`). Nothing is queued. `raft.openLink` with a URL that is not http(s). | session |
| `RESOURCE_BLOCKED` | A URL the page would load was not let through (see "Resources"). | validator |
| `STATE_CONFLICT`, `STATE_DENIED`, `STATE_QUEUE_FULL` | Operations lost their place: a conflict, a newer snapshot from elsewhere, or an accepted state that is not the surface's own next state (they are handed back, never re-applied or resent) / were refused / were not taken (too many unconfirmed). | session, state package |
| `MISSING_SURFACE_ID`, `DUPLICATE_SURFACE_ID` | A block without an id / two blocks with one id: no shared state, no actions. | host adapter (reserved: nothing in this repository makes them yet) |
| `MODULE_NOT_READY`, `MODULE_ASYNC_INIT_UNSUPPORTED` | An imported module is not loaded yet / needs top-level await. | ESM loader (reserved: nothing in this repository makes them yet) |

Phases (`DIAGNOSTIC_PHASES`): `source, compile, load, render, validate, event, timer, engine, state, action, module`.
A consumer that meets a code it does not know shows a generic text and keeps the code; it
does not rename it. A code is not a recovery instruction.

## Test vectors

`vectors/*.json` (`valid`, `invalid`, `references`, `portable`, `open`, `limits`: written
by this validator; `semantic`, `portable-semantic`, `resources-semantic`,
`session-semantic`: HAND-DERIVED, each says so in a `handDerived` flag or its
description) and the catalog they use, `vectors/catalog.basic.json`. Format `genui.vectors/1`
(`schema/genui.vectors.v1.schema.json`):

```json
{
  "format": "genui.vectors/1", "protocol": "genui.tree/1",
  "catalog": "catalog.basic.json",
  "cases": [
    { "name": "...", "description": "...",
      "profile": "portable/1", "idPrefix": "t-", "references": false,
      "steps": [
        { "frame": { }, "schemaValid": true,
          "expect": { "tree": [ ], "codes": [ ], "stats": { } } }
      ] }
  ]
}
```

To run a file:

1. Load the catalog named by `catalog` (next to the file) and validate under the case's
   `profile` (default `"portable/1"`).
2. For a case with `"references": true` create one reference table and use it for every
   step of the case, in order. Otherwise validate each step without one.
3. Validate `step.frame` with the id prefix `idPrefix` (default `"t-"`).
4. Compare `expect.rejected` (absent = false: the frame is refused as a whole, the tree
   is empty and is not shown) and `expect.needsFullSnapshot` (absent = false; the
   reference table must be exactly as before the step). Then compare:
   - `expect.tree` with the validated tree, as JSON values (object key order does not
     matter). It is absent for the trees of `limits.json` that are drawn (up to 5000 nodes); then only the rest is compared;
   - `expect.codes` with the `code` of every diagnostic of the result, as a multiset (sort both);
   - `expect.stats` with the counts: `nodes` (nodes of the frame that were read, text not
     counted, a part counted by its size), `droppedProps`, `droppedEvents`,
     `unknownComponents` (every refused name).
5. `schemaValid` says whether `step.frame` passes `genui.tree.v1.schema.json`. It is for
   schema tests; the validator is run on the frame either way.

The expected values of `valid`, `invalid`, `references`, `portable`, `open` and `limits`
were written by `packages/validator/scripts/write-vectors.mjs` and read before they were
committed: they hold an implementation to this one, they are not an independent oracle.
**`vectors/semantic.json` is the independent one**: written by hand from the rules
(format `genui.semantic-vectors/1`, described in the file), with three parts: `ids` (what
the guest names keyed children, escapes included), `frames` (same step format; only
`rejected`, `needsFullSnapshot`, `codes` and, when given, `tree` are compared) and
`events` (committed states and events, each `live` or `stale`), and since step 5
`idCases` and `envelopes`. The other hand-derived files:

| File | What it holds | Run by |
|---|---|---|
| `portable-semantic.json` | The value forms of `portable-primitives/1` (colours, viewBoxes, font weights, fractions, path data, transforms with the points they map) and frames: layout, units, refused strings, combinations, placement, gradient scope, events. Same step format as `frames`. | `packages/validator/tests/portableSemantic.test.ts`; the renderer's own CSS expectations are in `packages/renderer-react/tests/portable.test.tsx` |
| `resources-semantic.json` | Blocked and resolved resources. A case has a `profile` and a `resolver`: null, or a map from a URL to what the host's resolver returns (anything else: null). | `packages/validator/tests/resourcesSemantic.test.ts` |
| `session-semantic.json` | Scenarios for the session rulings (format `genui.session-vectors/1`, described in the file): effect origins, the pending overlay, ids, initState, event arguments, rejected frames, the empty tree, the clock, finish switching, the generation. `eventArguments`: per-kind argument cases. | `packages/session/tests/sessionSemantic.test.ts` (an interpreter of the steps and nothing else) |

A hand-derived expectation that disagreed with the implementation was looked at before
either was changed; the two cases where the vector's own premise was wrong are recorded
in NOTES.md. Two things an implementation needs outside the files:
the URL checks (`url` prop kind, open-mode URL attributes) use the WHATWG URL parser, and
a `pattern` prop's `chars` is the source of a regular expression in the common subset of
JavaScript and Java syntax.

## Check

```sh
pnpm exec tsrs --noEmit -p tsconfig.json
pnpm exec vitest run tests/protocol.test.ts --maxWorkers=1
```
