# @genui/protocol

`genui.tree/1` as pure data: TypeScript types and constants (`src/`), JSON Schemas
(`schema/`, draft 2020-12) and test vectors (`vectors/`). No dependencies, no DOM or Node
APIs; it does not know React, QuickJS, Raft or HTTP. The schemas and vectors are plain
JSON so that a Kotlin implementation uses the same files.

| File | What it fixes |
|---|---|
| `schema/genui.tree.v1.schema.json` | The frame (root schema: as the guest emits it; `$defs/completeFrame`: with the host fields), `$defs/node`, `text`, `reference`, `eventBinding`, `diagnostic`, `diagnosticCode`, `handlerArguments` / `eventArgument` (host to guest), `validatedItems` (the tree after validation). `x-genui-keys` is the compact-to-long key mapping, `x-genui-primitive-tags` the kind "p" set. |
| `schema/genui.catalog.v1.schema.json` | A catalog: component name to prop schemas, events, children policy; the optional open-mode policy. |
| `schema/genui.limits.v1.json` | Every limit by name (the same numbers as `src/limits.ts`). |
| `schema/genui.vectors.v1.schema.json` | The vector file format below. |

## The frame

```json
{
  "protocol": "genui.tree/1",
  "surfaceId": "todos-7", "sourceRevision": 1, "stateRevision": 12,
  "runtimeEpoch": 3, "frameRevision": 18,
  "root": [
    { "i": "/0/r", "g": "c", "t": "Checkbox",
      "p": { "checked": true, "label": "Write the report" },
      "e": { "change": { "h": 23, "e": 3 } },
      "c": [] }
  ]
}
```

- Envelope, long keys. The guest writes `protocol`, `runtimeEpoch` (program loads into this
  guest), `frameRevision` (frames this guest produced, from 1), `root`, and when they apply
  `references` and `diagnostics`. The host adds `surfaceId`, `sourceRevision`, `stateRevision`.
- `root` is an array of items (a root component may return several nodes, or text).
- An item is a **text node** (a bare string; neighbours are not merged), a **node**, or in
  reference mode a **reference**.
- A node uses compact keys. The mapping is fixed:

  | Key | Long name | Value |
  |---|---|---|
  | `i` | id | String made by the guest: the path of the node from the root (child index, or `k:<key>` for an explicit React key, per level). Unique within a frame; the same logical node has the same id in the next frame. |
  | `g` | kind | `"c"` registered catalog component, `"p"` cross-platform primitive (one of `PRIMITIVE_TAGS`), `"h"` web open-mode HTML / CSS extension element. From the guest it is a claim; the validator sets it from the catalog and the open policy and never copies the claim. |
  | `t` | type | Component name or tag. |
  | `p` | props | JSON values only. Never a handler. May be absent (empty). |
  | `e` | events | Event name to `{ "h": handler id, "e": epoch }`. The name is the JSX prop without `on`, first letter lowered (`onClick` is `click`, `onCheckedChange` is `checkedChange`). `h` is an integer the host only ever hands back to the guest; `e` is the `runtimeEpoch` of the frame that first carried the binding. May be absent. |
  | `c` | children | Items. May be absent. |
  | `d` | definesPart | Reference mode only, see below. |

- Only bounded JSON crosses: no functions, elements, DOM / native references or host handles.

### Reference mode (optional, negotiated)

A frame is a full tree unless its envelope has `"references": { "epoch": n }`. Then a node
may carry `"d": id` (the host keeps what the node validates to as part `id`), and an item
may be `{ "r": id }`: the part sent earlier in the same epoch, at the same place (same
depth, same svg context). A frame with another epoch empties the host's table. A host
that does not have a part refuses the frame (`MISSING_REFERENCE`) and asks the guest for
a full snapshot; it never guesses. A full-tree frame must hold neither `d` nor `r`.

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

`{ code, phase, message, line?, nodeId? }`. Codes (`DIAGNOSTIC_CODES`):

| Code | Meaning | Made by, today |
|---|---|---|
| `COMPILE_ERROR` | The source did not compile. | session |
| `NO_ROOT_COMPONENT` | No default export / no root component (yet). | session |
| `RUNTIME_ERROR` | Agent code threw (load, render, handler, timer). | session |
| `INTERRUPTED` | A call ran over its time budget. | session |
| `EMPTY_TREE` | A render produced nothing. | session |
| `TIMERS_DROPPED`, `TIMERS_PAUSED`, `ENGINE_FAILED` | More than 64 pending timers; timers paused for being too busy; the engine did not start. | session |
| `DUPLICATE_KEY` | Two siblings share a React key (guest), or two sibling nodes share an id (validator). The later one is told apart by position. | guest, validator |
| `PROP_DROPPED` | A prop that is not in the schema or does not fit (validator); a function under a prop name that is not an event (guest). | guest, validator |
| `EVENT_DROPPED` | An event the component does not have, or a malformed binding. | validator |
| `UNKNOWN_COMPONENT` | A component name that is not in the catalog. | validator |
| `UNSUPPORTED_CAPABILITY` | A tag this host does not draw, or a registered name where it cannot be. | validator |
| `INVALID_NODE` | An item that is not a string, node or reference; a node without a type. | validator |
| `TREE_TOO_DEEP`, `TREE_TOO_LARGE` | Over `MAX_DEPTH` (40) / `MAX_NODES` (5000): the whole tree is one notice. | validator |
| `UNSUPPORTED_PROTOCOL`, `INVALID_FRAME` | Not `genui.tree/1`; a malformed envelope. The tree is empty. | validator |
| `MISSING_REFERENCE` | A reference to a part the host does not have. The frame is refused. | validator (as an error) |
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

`vectors/*.json` (`valid`, `invalid`, `references`, `open`, `limits`) and the catalog they
use, `vectors/catalog.basic.json`. Format `genui.vectors/1`
(`schema/genui.vectors.v1.schema.json`):

```json
{
  "format": "genui.vectors/1", "protocol": "genui.tree/1",
  "catalog": "catalog.basic.json",
  "cases": [
    { "name": "...", "description": "...",
      "open": false, "idPrefix": "t-", "references": false,
      "steps": [
        { "frame": { }, "schemaValid": true,
          "expect": { "tree": [ ], "codes": [ ], "stats": { } } }
      ] }
  ]
}
```

To run a file:

1. Load the catalog named by `catalog` (next to the file). For a case without
   `"open": true`, use only its `components` (strict mode); with it, the whole catalog.
2. For a case with `"references": true` create one reference table and use it for every
   step of the case, in order. Otherwise validate each step without one.
3. Validate `step.frame` with the id prefix `idPrefix` (default `"t-"`).
4. If `expect.error` is `"MISSING_REFERENCE"`, the validator must refuse the frame that
   way (and the table stays as that attempt left it). Otherwise compare:
   - `expect.tree` with the validated tree, as JSON values (object key order does not
     matter). It is absent for the trees of `limits.json` that are drawn (up to 5000 nodes); then only the rest is compared;
   - `expect.codes` with the `code` of every diagnostic of the result, as a multiset (sort both);
   - `expect.stats` with the counts: `nodes` (nodes of the frame that were read, text not
     counted, a part counted by its size), `droppedProps`, `droppedEvents`,
     `unknownComponents` (every refused name).
5. `schemaValid` says whether `step.frame` passes `genui.tree.v1.schema.json`. It is for
   schema tests; the validator is run on the frame either way.

The expected values were written by `packages/validator/scripts/write-vectors.mjs` and
read before they were committed. Two things an implementation needs outside the files:
the URL checks (`url` prop kind, open-mode URL attributes) use the WHATWG URL parser, and
a `pattern` prop's `chars` is the source of a regular expression in the common subset of
JavaScript and Java syntax.

## Check

```sh
pnpm exec tsc --noEmit -p tsconfig.json
pnpm exec vitest run tests/protocol.test.ts --maxWorkers=1
```
