# @sprout-build/compiler

The tolerant incremental TSX streaming compiler for Sprout V2: source text -> QuickJS-ready
JavaScript, plus a zero-exec static file-header extractor (`@sprout-build/compiler/extract`).
Pure string -> string (no DOM, no Node APIs). The parser is a fork of sucrase 3.35.1's parser
(see [LICENSE](./LICENSE) for MIT attribution), hardened with strictly deterministic
counting-only compile budgets (zero wall-clock gating).

```ts
import {
  StreamCompiler,
  compileSprout,
  compileStrict,
  compileTolerant,
  extractSproutDeclaration,
  sourcePositionOf,
  streamDisplayText,
} from "@sprout-build/compiler";

compileSprout(source);            // header extraction + strict compile + post-header advisory diagnostics
compileStrict(source);            // a finished block; completes nothing; throws SyntaxError "(line:column)"
compileTolerant(prefix);          // one compile of a source that may stop anywhere
const c = new StreamCompiler();   // incremental: statements that cannot change are read once
c.update(sourceSoFar);            // -> { code, appended, tail, reset, frozenCount, parsedChars, hasDefault, changed, staleCells, cells }
```

## What is rewritten

- JSX -> `__h(Tag, props, ...children)` and `<>` -> `__h(__F, null, ...)`.
- TypeScript-only tokens are left out.
- `export default X` -> `exports.default = X`; other `export`s lose the keyword;
  `export { a } from "m"` / `export * from "m"` -> `require("m");`.
- `import` -> one line of CommonJS that keeps the bindings:

  | Source | Output |
  |---|---|
  | `import "m"` | `require("m");` |
  | `import X from "m"` | `const X = require("m").default;` |
  | `import { a, b as c } from "m"` | `const { a, b: c } = require("m");` |
  | `import * as N from "m"` | `const N = require("m");` |
  | `import X, { a } from "m"` | `const X = require("m").default, { a } = require("m");` |
  | `import X, * as N from "m"` | `const X = require("m").default, N = require("m");` |
  | `import { type T, a } from "m"` | `const { a } = require("m");` |
  | `import { type T } from "m"`, `import {} from "m"` | `require("m");` |
  | `import type ... from "m"` | nothing |

  The statement's `names` are its local bindings (the sandbox's statement loader copies
  them for the statements that follow). The output is one line whatever the source's line
  breaks (as it was when every import was `require("m");`), so the lines of the statements
  after it do not depend on the import's form. `require` is called once per clause: it
  must be idempotent (a module table). What `require` answers is not this package's: the
  guest runtime without a module table rejects every name with its own message.

  While a block streams, an import emits **nothing** until its module string is closed in
  the real text (`import X from "re` asks for no module); from then on its line does not
  change. A default import reads `.default`: a module that is not an ES namespace needs
  that property from whoever answers `require`.

Not rewritten: optional chaining, `??`, class fields (QuickJS runs them); TypeScript that
needs code of its own (enum, namespace, parameter properties). No source maps.

## Cells: `new StreamCompiler(incremental, cells)`

- `new StreamCompiler()` / `new StreamCompiler(true)`: no cells. The code is plain `h(...)` calls.
- `new StreamCompiler(true, {})`: cells on, and **hoisted by default** (`hoist: true`). A
  closed JSX element (one whose closing tag has been read, holding at least `minElements`
  elements, default 2) is written as `__c("start-end", [deps])` in its statement, and its
  code comes out separately in `result.cells` as `{ id, params, code }`
  (`function (params) { return code; }`). The host hands those to the sandbox before or
  with the statements (`__loadParts(..., cellsJson)`): each is compiled once, however often
  the statement around it is loaded again while the tail changes. An element that reads
  `this` / `arguments` or a block-scoped name the moved code could not see gets no cell in
  this mode.
- `new StreamCompiler(true, { hoist: false })`: cells on, code in place:
  `__c("start-end", [deps], () => h(...))`. `result.cells` stays empty and nothing has to
  be handed over separately; the price is that the element's code is compiled again on
  every load of its statement (the cached VALUE is still reused when the deps are equal).
  Use it when the host has only `__load(code)` (one program text) and no way to pass cell
  definitions.
- Other options: `minElements` (default 2), `callbacks` (cells inside `.map` callbacks, default true).
- Cells need `incremental: true` to keep the emitted code of closed elements between updates.
- `compileStrict` and `compileTolerant` never make cells.

## License

MIT — see [LICENSE](./LICENSE).
