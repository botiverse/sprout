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
  `catalogVersion`, `profile`.
- `runtimeEpoch` is the epoch of the guest instance. The session assigns it when it
  creates or replaces an instance and tells the guest, which echoes it in every frame and
  every event binding. A streamed load or append does not change it; how many programs a
  guest has loaded is internal to the guest. `frameRevision` counts the frames of one
  guest instance from 1 and restarts with a new epoch. Every revision, epoch and part id
  is an exact integer in 0..`Number.MAX_SAFE_INTEGER` (no fractions, no rounding).
- `root` is an array of items (a root component may return several nodes, or text). An
  empty array is legal: nothing to show yet.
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
  | `i` | id | String made by the guest: the path of the node from the root, one segment per level: `n:<index>` for a child without a key, `k:<key>` for an explicit React key with `~` written `~0` and `/` written `~1` (as in a JSON Pointer), and `r` for what a component returned. A key that occurs twice among siblings gives the later child the identity of its position (`n:<index>`) and a `DUPLICATE_KEY` diagnostic. To everyone but the guest the id is opaque: compared, never parsed, never cut. It is unique in the whole frame (references expanded) and at most 1000 code points; a frame with a node without an id, with one id twice, or with a longer id is refused as a whole. |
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
validated; it does not say every platform has implemented it.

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

A JSON array; each entry is `null`, a string, a number, a boolean, or `{ "$event": fields }`.
`fields` is a flat object of at most 24 string / finite number / boolean values, strings
cut at 4000 characters. The guest builds an event-like object from it: `value` (string)
and `checked` (boolean) become `event.target.value` / `.checked` (also `event.value`,
`event.checked`); every other field is copied onto the event. The names the prototype's
web host sends are `value, checked, type, key, code, clientX, clientY, offsetX, offsetY,
deltaX, deltaY, button, shiftKey, ctrlKey, altKey, metaKey` (`EVENT_FIELDS`). An entry of
any other shape is left out.

## Diagnostics

`{ code, phase, message, line?, nodeId?, origin? }`. `origin` is set by the host on what it hands on: `guest` for a diagnostic the guest put in its frame (at most 8; a claim of untrusted code, nothing is concluded from it), `host` for what the validator or the session found (at most 32 in all; the rest is counted in `stats.diagnosticsOmitted`, with `stats.guestDiagnostics` / `hostDiagnostics` per origin, and a diagnostic about the frame as a whole is never the one left out). Codes (`DIAGNOSTIC_CODES`):

| Code | Meaning | Made by, today |
|---|---|---|
| `COMPILE_ERROR` | The source did not compile. | session |
| `NO_ROOT_COMPONENT` | No default export / no root component (yet). | session |
| `RUNTIME_ERROR` | Agent code threw (load, render, handler, timer). | session |
| `INTERRUPTED` | A call ran over its time budget. | session |
| `EMPTY_TREE` | A render produced nothing. | session |
| `TIMERS_DROPPED`, `TIMERS_PAUSED`, `ENGINE_FAILED` | More than 64 pending timers; timers paused for being too busy; the engine did not start. | session |
| `DUPLICATE_KEY` | Two siblings share a React key: the later one is told apart by its position. (Two nodes with one id anywhere in a frame are not this: the frame is `INVALID_FRAME`.) | guest |
| `PROP_DROPPED` | A prop that is not in the schema or does not fit (validator); a function under a prop name that is not an event (guest). | guest, validator |
| `EVENT_DROPPED` | An event the component does not have, or a malformed binding. | validator |
| `UNKNOWN_COMPONENT` | A component name that is not in the catalog (an unknown identity). | validator |
| `UNSUPPORTED_CAPABILITY` | A known thing the profile or the place does not support: a lower-case tag that is not a primitive (portable/1) or is under the floor (web-open/1), a registered name where it cannot be (an SVG child outside svg). | validator |
| `INVALID_NODE` | An item that is not a string, node or reference (an explicit `null` included: it is left out and reported, not skipped); a node without a type, with a `$` type, or with `p` / `e` / `c` that is null or of another type. A notice in its place. | validator |
| `TREE_TOO_DEEP`, `TREE_TOO_LARGE` | Over `MAX_DEPTH` (40) / `MAX_ITEMS` (5000 nodes and texts): the whole tree is one notice. | validator |
| `UNSUPPORTED_PROTOCOL`, `INVALID_FRAME` | Not `genui.tree/1`; a malformed envelope, a node without an id, one id twice, a part defined twice, text that is not JSON. The frame is rejected: the host keeps the one it had. | validator |
| `MISSING_REFERENCE` | A reference to a part the host does not have at that place. The frame is rejected with `needsFullSnapshot`. | validator |
| `FRAME_BASE_MISMATCH` | Reference mode: the frame is not based on the frame the host committed last. | validator |
| `LIMIT_EXCEEDED` | A quota was exceeded (frame bytes, items, id length, source size). | validator, session |
| `SOURCE_GAP`, `SOURCE_CONFLICT`, `SOURCE_STALE`, `SOURCE_DIGEST_MISMATCH`, `SOURCE_DIGEST_UNCHECKED` | A source segment skipped text / does not continue the revision / is for an old or finished revision; the finished source is not the one sent; a digest was given and could not be checked. | session |
| `SURFACE_DISPOSED`, `STALE_EVENT`, `STALE_RECEIPT`, `NOT_VISIBLE` | A call on a disposed surface; an event that is not of the committed frame; a receipt nobody waits for; a tick while the surface is frozen. | session |
| `EFFECT_SUPPRESSED`, `LINK_BLOCKED` | The guest asked for something that leaves the sandbox where it may not (preview, render, timer); `raft.openLink` with a URL that is not http(s). | session |
| `STATE_CONFLICT`, `STATE_DENIED`, `STATE_QUEUE_FULL` | A shared-state operation lost its compare-and-set / was refused / was not taken (too many unconfirmed). | session, state package |
| `MISSING_SURFACE_ID`, `DUPLICATE_SURFACE_ID` | A block without an id / two blocks with one id: no shared state, no actions. | host adapter (reserved: nothing in this repository makes them yet) |
| `MODULE_NOT_READY`, `MODULE_ASYNC_INIT_UNSUPPORTED` | An imported module is not loaded yet / needs top-level await. | ESM loader (reserved: nothing in this repository makes them yet) |

Phases (`DIAGNOSTIC_PHASES`): `source, compile, load, render, validate, event, timer, engine, state, action, module`.
A consumer that meets a code it does not know shows a generic text and keeps the code; it
does not rename it. A code is not a recovery instruction.

## Test vectors

`vectors/*.json` (`valid`, `invalid`, `references`, `portable`, `open`, `limits`) and the catalog they
use, `vectors/catalog.basic.json`. Format `genui.vectors/1`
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
`events` (committed states and events, each `live` or `stale`). Two things an implementation needs outside the files:
the URL checks (`url` prop kind, open-mode URL attributes) use the WHATWG URL parser, and
a `pattern` prop's `chars` is the source of a regular expression in the common subset of
JavaScript and Java syntax.

## Check

```sh
pnpm exec tsrs --noEmit -p tsconfig.json
pnpm exec vitest run tests/protocol.test.ts --maxWorkers=1
```
