// Writes packages/protocol/vectors/*.json: the frames below, each with what THIS validator
// makes of it. Run after `pnpm -r run build`:  node scripts/write-vectors.mjs
// The output is checked in and read by a person before it is committed: it is the
// contract another implementation (Kotlin) runs unchanged. tests/vectors.test.ts fails
// when the validator and the files disagree; packages/protocol/tests checks every frame
// against the JSON schema (`schemaValid` is written by hand here, not computed).
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { TreeRefs, validateFrame } from "../dist/index.js";

const here = dirname(fileURLToPath(import.meta.url));
const out = join(here, "../../protocol/vectors");
mkdirSync(out, { recursive: true });
const catalog = JSON.parse(readFileSync(join(out, "catalog.basic.json"), "utf8"));

const frame = (root, more = {}) => ({ protocol: "genui.tree/1", runtimeEpoch: 1, frameRevision: 1, ...more, root });
const n = (i, t, rest = {}, g = /^[a-z]/.test(t) ? "h" : "c") => ({ i, g, t, ...rest });
const click = { click: { h: 0, e: 1 } };
const ref = (epoch, baseFrameRevision) => ({ epoch, baseFrameRevision });

const files = {
  "valid.json": {
    description: "Full-tree frames a guest may send, strict mode (no open policy), and the validated tree.",
    cases: [
      { name: "text and components", description: "Text nodes are bare strings and are not merged. p, e and c may be left out; the validated node has all of them.",
        steps: [{ schemaValid: true, frame: frame(["before ", n("/0", "Stack", { p: { gap: "md" }, c: [n("/0/0", "Text", { c: ["a", "b"] }), n("/0/1", "Divider"), "tail"] })]) }] },
      { name: "an empty root", description: "Legal: nothing to show yet. Not rejected, no diagnostic. (Whether a program has a root component is another matter: NO_ROOT_COMPONENT.)",
        steps: [{ schemaValid: true, frame: frame([]) }] },
      { name: "a root of text only", steps: [{ schemaValid: true, frame: frame(["just ", "text"]) }] },
      { name: "props are checked by the catalog", description: "A number outside its range and a string over its limit are dropped (never clamped, never cut); a number becomes the text of a string prop; false and 0 are values.",
        steps: [{ schemaValid: true, frame: frame([n("/0", "Stack", { p: { opacity: 3, width: -5 }, c: [n("/0/0", "Input", { p: { label: 12, value: "x".repeat(30), disabled: false } }), n("/0/1", "Link", { p: { href: "https://example.com/docs" }, c: ["docs"] })] })]) }] },
      { name: "events are separate from props", description: "An event the component has is kept as { h, e }; a handler id may be negative.",
        steps: [{ schemaValid: true, frame: frame([n("/0", "Button", { p: { variant: "primary" }, e: { click: { h: 0, e: 1 } }, c: ["go"] }), n("/1", "Input", { e: { change: { h: -4, e: 7 } } })], { runtimeEpoch: 9 }) }] },
      { name: "the kind is set by the validator", description: "The guest's g is a claim and is not read: a catalog component is c, a primitive tag is p, a registered element that is not a primitive tag is c.",
        steps: [{ schemaValid: true, frame: frame([n("/0", "Button", { c: ["x"] }, "h"), n("/1", "svg", { c: [n("/1/0", "circle", { p: { r: 3 } }, "c"), n("/1/1", "ellipse", { p: { rx: 3, ry: 2 } }, "p")] }, "c")]) }] },
      { name: "svg: ids, paints and transforms are rewritten", description: "An id gets the block prefix; a transform is parsed and written out again; the svg root gets ariaLabel from the catalog's title element. Under portable/1 the primitives' own schema applies: a string is not a coordinate (cy), fill takes no colour name (RED), url(#grad) names no gradient of this svg, clipPath is not a prop.",
        idPrefix: "b1-",
        steps: [{ schemaValid: true, frame: frame([n("/0", "svg", { p: { viewBox: "0 0 10 10", width: 100 }, e: click, c: [n("/0/0", "title", { c: ["A dot"] }), n("/0/1", "circle", { p: { id: "dot", cx: 5, cy: "50%", r: 3, fill: "url(#grad)", clipPath: "url(#clip)", transform: "translate(1,2) rotate(30)" } }), n("/0/2", "circle", { p: { fill: "RED" } })] })]) }] },
      { name: "the complete frame", description: "With the host's envelope fields.",
        steps: [{ schemaValid: true, frame: frame([n("/0", "Text", { c: ["hi"] })], { surfaceId: "todos-7", sourceRevision: 1, stateRevision: 12, runtimeEpoch: 3, frameRevision: 18 }) }] },
      { name: "the guest's diagnostics are passed on", description: "A well-formed diagnostic of the frame is in the result, before the validator's own.",
        steps: [{ schemaValid: true, frame: frame([n("/0", "Text", { c: ["hi"] })], { diagnostics: [{ code: "DUPLICATE_KEY", phase: "render", message: "Two children have the key \"a\"" }] }) }] },
      { name: "an empty root", steps: [{ schemaValid: true, frame: frame([]) }] },
    ],
  },
  "invalid.json": {
    description: "Frames with something the validator refuses, and the diagnostic codes. Strict mode. What can be kept is kept.",
    cases: [
      { name: "another protocol", steps: [{ schemaValid: false, frame: { protocol: "genui.tree/2", runtimeEpoch: 1, frameRevision: 1, root: ["x"] } }] },
      { name: "not a frame", steps: [{ schemaValid: false, frame: ["x"] }] },
      { name: "no root", steps: [{ schemaValid: false, frame: { protocol: "genui.tree/1", runtimeEpoch: 1, frameRevision: 1 } }] },
      { name: "no revision", steps: [{ schemaValid: false, frame: { protocol: "genui.tree/1", runtimeEpoch: 1, root: [] } }] },
      { name: "unknown component", description: "A notice in place (kind c, type $notice, the text fallback as its child); its children are not drawn; the rest of the tree is kept.",
        steps: [{ schemaValid: true, frame: frame([n("/0", "Stack", { c: [n("/0/0", "Iframe", { p: { src: "https://example.com" }, c: [n("/0/0/0", "Text", { c: ["inside"] })] }), n("/0/1", "Text", { c: ["kept"] })] })]) }] },
      { name: "a tag this host does not draw", description: "Strict mode has no HTML: UNSUPPORTED_CAPABILITY, with a text fallback.",
        steps: [{ schemaValid: true, frame: frame([n("/0", "div", { p: { className: "x" }, c: ["a"] }), n("/1", "Text", { c: ["kept"] })]) }] },
      { name: "svg elements only inside svg, and only svg elements inside", description: "Outside: a notice. Inside a drawing a refused node is left out (a notice would not be drawn there); the diagnostic is still given.",
        steps: [{ schemaValid: true, frame: frame([n("/0", "circle", { p: { r: 3 } }), n("/1", "svg", { c: [n("/1/0", "Button", { c: ["x"] }), n("/1/1", "foreignObject"), n("/1/2", "circle", { p: { r: 1 } })] })]) }] },
      { name: "props that are not in the schema or do not fit are dropped", description: "className, style, a wrong enum value, a string handler, a URL that is not http(s), a value of the wrong type.",
        steps: [{ schemaValid: true, frame: frame([n("/0", "Button", { p: { className: "fixed", style: { position: "fixed" }, variant: "huge", onClick: "alert(1)", disabled: "yes" }, c: ["x"] }), n("/1", "Link", { p: { href: "javascript:alert(1)" }, c: ["y"] })]) }] },
      { name: "events the component does not have are dropped", description: "An unknown event name, and a binding that is not { h, e } with integers.",
        steps: [{ schemaValid: false, frame: frame([n("/0", "Button", { e: { click: { h: 0, e: 1 }, mouseOver: { h: 1, e: 1 } }, c: ["x"] }), n("/1", "Button", { e: { click: { h: "0", e: 1 } }, c: ["y"] }), n("/2", "Text", { e: { click: { h: 2, e: 1 } }, c: ["z"] })]) }] },
      { name: "two siblings with one id", description: "An id is unique in the whole tree. The frame is refused as a whole (rejected): the host keeps the frame it had.",
        steps: [{ schemaValid: true, frame: frame([n("/0", "Text", { c: ["a"] }), n("/0", "Text", { c: ["b"] })]) }] },
      { name: "p, e or c that is null or of another type", description: "They may be left out; null is not left out. Each such node is an INVALID_NODE notice, the rest of the tree is kept.",
        steps: [{ schemaValid: false, frame: frame([n("/0", "Stack", { c: [{ i: "/0/0", g: "c", t: "Text", p: null }, { i: "/0/1", g: "c", t: "Text", e: null }, { i: "/0/2", g: "c", t: "Text", c: null }, { i: "/0/3", g: "c", t: "Text", p: [] }, { i: "/0/4", g: "c", t: "Text", c: "x" }, n("/0/5", "Text", { c: ["kept"] })] })]) }] },
      { name: "a type that starts with $ is the host's", description: "A guest cannot send a notice (or any $ type): INVALID_NODE.",
        steps: [{ schemaValid: false, frame: frame([{ i: "/0", g: "c", t: "$notice", p: { code: "TREE_TOO_LARGE" }, c: ["fake"] }, n("/1", "Text", { c: ["kept"] })]) }] },
      { name: "prop, style and event names that would name a prototype", description: "constructor and prototype are dropped like any unknown name. (__proto__ is too; it is not in this file because a loader that reads JSON as an object literal would lose the key. The validator's own tests cover it.)",
        steps: [{ schemaValid: true, frame: frame([n("/0", "div", { p: { constructor: "c", prototype: 1, style: { constructor: 1, color: "red" } }, e: { constructor: { h: 0, e: 1 } } })]) }] },
      { name: "a node without an id", description: "The identity of the nodes cannot be relied on: the frame is refused as a whole.",
        steps: [{ schemaValid: false, frame: frame([n("/0", "Stack", { c: [{ g: "c", t: "Text" }] })]) }] },
      { name: "an id of 1000 code points is kept whole, one of 1001 refuses the frame", description: "Ids are never cut. The limit counts Unicode code points: the first id is 1000 astral characters (2000 UTF-16 units).",
        steps: [
          { noTree: true, schemaValid: true, frame: frame([n("\u{1F600}".repeat(1000), "Text", { c: ["a"] })]) },
          { schemaValid: true, frame: frame([n("x".repeat(1001), "Text", { c: ["a"] })]) },
        ] },
      { name: "items that are not nodes", description: "A number and an explicit null are left out, each with INVALID_NODE (null is not a way to leave an item out); a node without a type is a notice.",
        steps: [{ schemaValid: false, frame: frame([7, { i: "/1", g: "c", p: {} }, "text", null]) }] },
      { name: "a reference in a frame without reference mode", description: "The host has no table: it asks the guest for a full snapshot.",
        steps: [{ schemaValid: false, frame: frame([{ r: 1 }]) }] },
    ],
  },
  "references.json": {
    description: "Reference mode (the envelope has references: { epoch, baseFrameRevision }). One reference table lives across the steps of a case. A frame that is rejected changes nothing in the table. These expected values are written by this validator; vectors/semantic.json holds the hand-derived ones.",
    cases: [
      { name: "a part is sent once and referred to after", description: "Step 2 is based on step 1 and resolves { r: 1 } to the tree of step 1's node with d: 1; its handler keeps the id it was sent with. Step 3 is a full-tree frame: the table is left alone. Step 4 is based on the reference frame committed last (2) and still resolves.",
        references: true,
        steps: [
          { schemaValid: true, frame: frame([n("/0", "Stack", { c: [n("/0/0", "Stack", { d: 1, c: [n("/0/0/0", "Button", { e: { click: { h: -1, e: 1 } }, c: ["kept"] })] }), n("/0/1", "Text", { c: ["a"] })] })], { references: ref(4, 0) }) },
          { schemaValid: true, frame: frame([n("/0", "Stack", { c: [{ r: 1 }, n("/0/1", "Text", { c: ["ab"] })] })], { references: ref(4, 1), frameRevision: 2 }) },
          { schemaValid: true, frame: frame([n("/0", "Text", { c: ["full"] })], { frameRevision: 3 }) },
          { schemaValid: true, frame: frame([n("/0", "Stack", { c: [{ r: 1 }] })], { references: ref(4, 2), frameRevision: 4 }) },
        ] },
      { name: "a new epoch is a full rebuild", description: "Step 2 opens epoch 2 but refers to a part: needsFullSnapshot, and the table is still epoch 1's. Step 3 opens epoch 2 properly (base 0, no reference) and replaces the table. Step 4 resolves the new part 1.", references: true,
        steps: [
          { schemaValid: true, frame: frame([n("/0", "Text", { d: 1, c: ["a"] })], { references: ref(1, 0) }) },
          { schemaValid: true, frame: frame([{ r: 1 }], { references: ref(2, 0), frameRevision: 2 }) },
          { schemaValid: true, frame: frame([n("/0", "Text", { d: 1, c: ["again"] })], { references: ref(2, 0), frameRevision: 3 }) },
          { schemaValid: true, frame: frame([{ r: 1 }], { references: ref(2, 3), frameRevision: 4 }) },
        ] },
      { name: "a frame that is not based on the frame committed last", description: "Step 2 claims base 5; the host committed 1: FRAME_BASE_MISMATCH, needsFullSnapshot. Step 3, based on 1, is fine: step 2 changed nothing.", references: true,
        steps: [
          { schemaValid: true, frame: frame([n("/0", "Text", { d: 1, c: ["a"] })], { references: ref(1, 0) }) },
          { schemaValid: true, frame: frame([{ r: 1 }], { references: ref(1, 5), frameRevision: 6 }) },
          { schemaValid: true, frame: frame([{ r: 1 }], { references: ref(1, 1), frameRevision: 7 }) },
        ] },
      { name: "a part is only valid at the depth it was sent at", references: true,
        steps: [
          { schemaValid: true, frame: frame([n("/0", "Stack", { c: [n("/0/0", "Text", { d: 1, c: ["a"] })] })], { references: ref(1, 0) }) },
          { schemaValid: true, frame: frame([{ r: 1 }], { references: ref(1, 1), frameRevision: 2 }) },
        ] },
      { name: "a part that was refused stays refused", description: "The part's notice and its counts come back with the reference; its diagnostics are not repeated.", references: true,
        steps: [
          { schemaValid: true, frame: frame([n("/0", "Nope", { d: 1 }), n("/1", "Button", { d: 2, p: { className: "x" }, c: ["b"] })], { references: ref(1, 0) }) },
          { schemaValid: true, frame: frame([{ r: 1 }, { r: 2 }], { references: ref(1, 1), frameRevision: 2 }) },
        ] },
      { name: "a part the host never got", references: true,
        steps: [{ schemaValid: true, frame: frame([{ r: 9 }], { references: ref(1, 0) }) }] },
      { name: "a part id is defined once per epoch", description: "Step 2 defines part 1 again: the frame is rejected. Step 3 still resolves the first part 1.", references: true,
        steps: [
          { schemaValid: true, frame: frame([n("/0", "Text", { d: 1, c: ["first"] })], { references: ref(1, 0) }) },
          { schemaValid: true, frame: frame([n("/0", "Text", { d: 1, c: ["second"] })], { references: ref(1, 1), frameRevision: 2 }) },
          { schemaValid: true, frame: frame([{ r: 1 }], { references: ref(1, 1), frameRevision: 3 }) },
        ] },
      { name: "a part that comes twice in one frame", description: "Its node ids would occur twice: the frame is rejected.", references: true,
        steps: [
          { schemaValid: true, frame: frame([n("/0", "Text", { d: 1, c: ["a"] })], { references: ref(1, 0) }) },
          { schemaValid: true, frame: frame([{ r: 1 }, { r: 1 }], { references: ref(1, 1), frameRevision: 2 }) },
        ] },
    ],
  },
  "open.json": {
    description: "Profile web-open/1: the catalog's open policy is used. Lower-case tags are drawn as the element itself (kind h), above the floor.",
    cases: [
      { name: "every native tag is h, components stay c", description: "Also div and svg: under web-open/1 they are the HTML / SVG elements, not portable primitives.", profile: "web-open/1",
        steps: [{ schemaValid: true, frame: frame([n("/0", "div", { p: { className: "card", "data-kind": "x", tabIndex: 0, style: { color: "red", zIndex: 5 } }, e: click, c: [n("/0/0", "span", { c: ["a"] }), n("/0/1", "section", { c: [n("/0/1/0", "Button", { p: { className: "x" }, c: ["b"] })] }), n("/0/2", "svg", { c: [n("/0/2/0", "ellipse", { p: { rx: 2 } })] })] })]) }] },
      { name: "the floor: elements never drawn", profile: "web-open/1",
        steps: [{ schemaValid: true, frame: frame([n("/0", "div", { c: [n("/0/0", "script", { c: ["alert(1)"] }), n("/0/1", "iframe", { p: { src: "https://example.com" } }), n("/0/2", "my-element"), n("/0/3", "svg", { c: [n("/0/3/0", "script", { c: ["alert(1)"] })] })] })]) }] },
      { name: "the floor: attributes never passed", description: "String handlers, dangerouslySetInnerHTML, ref, script URLs, a URL attribute that is not http(s) or an inline image, an object value. A link opens in a new tab.", profile: "web-open/1",
        steps: [{ schemaValid: true, frame: frame([n("/0", "div", { p: { dangerouslySetInnerHTML: { __html: "<b>x</b>" }, ref: "r", onClick: "alert(1)", onclick: "alert(1)", nested: { a: 1 }, title: "java\tscript:alert(1)" }, c: [n("/0/0", "a", { p: { href: "javascript:alert(1)" }, c: ["x"] }), n("/0/1", "a", { p: { href: "https://example.com/docs", target: "_self" }, c: ["y"] }), n("/0/2", "img", { p: { src: "data:image/png;base64,AAAA", alt: "ok" } }), n("/0/3", "img", { p: { src: "/relative.png" } })] })]) }] },
      { name: "events of an element", description: "An event on the policy's list with a well-formed binding; nothing else.", profile: "web-open/1",
        steps: [{ schemaValid: false, frame: frame([n("/0", "input", { p: { value: "v" }, e: { change: { h: 0, e: 1 }, keyDown: { h: 1, e: 1 }, "on-x": { h: 2, e: 1 }, blur: { h: 1.5, e: 1 } } })]) }] },
      { name: "styles: no url() but an inline image or a local id", profile: "web-open/1", idPrefix: "b1-",
        steps: [{ schemaValid: true, frame: frame([n("/0", "div", { p: { style: { backgroundImage: "url(https://example.com/t.png)", background: "url('data:image/png;base64,AA') no-repeat", fill: "url(#grad)", width: "expression(alert(1))", "--x": "1px", inset: 0 } } })]) }] },
      { name: "ids and references to them get the block prefix", profile: "web-open/1", idPrefix: "b1-",
        steps: [{ schemaValid: true, frame: frame([n("/0", "div", { c: [n("/0/0", "label", { p: { htmlFor: "name" }, c: ["Name"] }), n("/0/1", "input", { p: { id: "name", "aria-describedby": "hint other" } }), n("/0/2", "div", { p: { id: "bad id" } })] })]) }] },
      { name: "a style element is scoped to the block", description: "Selectors under the scope class, keyframes renamed (also in inline styles), @import and url() dropped.", profile: "web-open/1", idPrefix: "b1-",
        steps: [{ schemaValid: true, frame: frame([n("/0", "div", { p: { style: { animation: "spin 1s infinite" } }, c: [n("/0/0", "style", { c: ["@import url(\"https://example.com/x.css\"); .card { color: red; background: url(https://example.com/t.gif) } @keyframes spin { from { opacity: 0 } to { opacity: 1 } }"] })] })]) }] },
      { name: "the floor: host data-sprout-* markers are reserved", description: "Guest data-sprout-* attributes (any case) are dropped as PROP_DROPPED, and SMIL elements targeting them are refused; other data-* attributes pass.", profile: "web-open/1",
        steps: [{ schemaValid: true, frame: frame([n("/0", "div", { p: { "data-kind": "card", "data-sprouting": "ok", "data-sprout-inert": "final-invalid", "data-sprout-link-held": "true", "DATA-SPROUT-SURFACE": "forged", "Data-Sprout-Notice": "1" }, c: [n("/0/0", "svg", { c: [n("/0/0/0", "set", { p: { attributeName: "data-sprout-link-held", to: "false" } }), n("/0/0/1", "animate", { p: { attributeName: "DATA-SPROUT-INERT", values: "a;b" } })] })] })]) }] },
    ],
  },
};

files["portable.json"] = {
  description: "Profile portable/1 (the default of a case): a lower-case tag is drawn only when it is a portable primitive (kind p, checked by portable-primitives/1) or a name the catalog registers (kind c). These expected values are written by this validator; vectors/portable-semantic.json holds the hand-derived ones.",
  cases: [
    { name: "a box and a run of text", description: "Listed style properties that fit are kept (a colour as #rrggbbaa, a font weight as a number); a string length, position, a url() and a calc() are dropped one by one, as are className, title and data-x; a span takes text styles only. click is the only event.",
      steps: [{ schemaValid: true, frame: frame([n("/0", "div", { p: { className: "card", title: "t", "data-x": 1, id: "box", ariaLabel: "Box", style: { display: "flex", flexDirection: "column", gap: 8, padding: "1em", backgroundColor: "#fff", position: "fixed", backgroundImage: "url(https://example.com/x.png)", width: "calc(100% - 1px)" } }, e: { click: { h: 0, e: 1 }, mouseOver: { h: 1, e: 1 } }, c: [n("/0/0", "span", { p: { style: { fontWeight: "bold", color: "red", display: "flex" } }, c: ["a"] })] })]) }] },
    { name: "a style that is not an object", steps: [{ schemaValid: true, frame: frame([n("/0", "div", { p: { style: "color: red" } })]) }] },
    { name: "the catalog cannot replace a primitive, and can add other names as c", description: "svg and circle are primitives (the catalog's entries for them are not used: stroke is in the primitive's schema and not in the catalog's); ellipse is the catalog's (kind c).",
      steps: [{ schemaValid: true, frame: frame([n("/0", "svg", { p: { viewBox: "0 0 10 10" }, c: [n("/0/0", "circle", { p: { r: 3, stroke: "#f00" } }), n("/0/1", "ellipse", { p: { rx: 2, ry: 1, stroke: "red" } })] })]) }] },
    { name: "tags that are not primitives are refused, whatever the guest claims", description: "section claims kind p, table kind c: both are UNSUPPORTED_CAPABILITY notices. A capitalised name nobody registered is UNKNOWN_COMPONENT.",
      steps: [{ schemaValid: true, frame: frame([n("/0", "section", {}, "p"), n("/1", "table", {}, "c"), n("/2", "Nope")]) }] },
    { name: "primitives keep their place", description: "A circle outside svg and a div inside svg are refused (inside svg without a notice node).",
      steps: [{ schemaValid: true, frame: frame([n("/0", "circle", { p: { r: 1 } }), n("/1", "svg", { c: [n("/1/0", "div")] })]) }] },
    { name: "the same frame under web-open/1", description: "The profile is the case's, not the frame's: here div is HTML (kind h) and position passes the floor.", profile: "web-open/1",
      steps: [{ schemaValid: true, frame: frame([n("/0", "div", { p: { style: { position: "fixed" }, title: "t" } })]) }] },
    { name: "a drawing with a gradient", description: "A linearGradient of the same root is referred to with url(#id) (both get the block prefix); stop offsets as a number and as a percentage; a transform written out again.", idPrefix: "b1-",
      steps: [{ schemaValid: true, frame: frame([n("/0", "svg", { p: { width: 120, viewBox: "0,0 24 24", ariaLabel: "A mark" }, c: [n("/0/0", "linearGradient", { p: { id: "g", x2: 1, y2: "100%" }, c: [n("/0/0/0", "stop", { p: { offset: 0, stopColor: "#F00" } }), n("/0/0/1", "stop", { p: { offset: "100%", stopColor: "white", stopOpacity: 0.5 } })] }), n("/0/1", "g", { p: { transform: "translate(2) rotate(45, 12, 12)" }, c: [n("/0/1/0", "rect", { p: { x: -2, y: 2, width: 20, height: 20, rx: 4, fill: "url(#g)", stroke: "none" } }), n("/0/1/1", "path", { p: { d: "M2 2L22 22a5 5 0 01-3 3z", strokeWidth: 2, strokeLinecap: "round" } }), n("/0/1/2", "text", { p: { x: 12, y: 12, fontSize: 4, fontWeight: 600, textAnchor: "middle" }, c: ["Hi"] })] })] })]) }] },
  ],
};

const nest = (depth, leaf, at = 1, id = "/0") => n(id, "Stack", at < depth ? { c: [nest(depth, leaf, at + 1, id + "/0")] } : leaf);
files["limits.json"] = {
  description: "The tree limits: MAX_DEPTH 40 and MAX_ITEMS 5000 (nodes and text items, references expanded). Over a limit the whole tree is one notice. Depth: the items of root are level 1; a children array (c) of a node at level 40 is refused even when it is empty, a node at level 40 without c is drawn.",
  cases: [
    { name: "39 levels and their text are drawn", steps: [{ noTree: true, schemaValid: true, frame: frame([nest(39, { c: ["deep"] })]) }] },
    { name: "a node at level 40 without children is drawn", steps: [{ noTree: true, schemaValid: true, frame: frame([nest(40, {})]) }] },
    { name: "children of a node at level 40 are too deep", steps: [{ schemaValid: true, frame: frame([nest(40, { c: ["deep"] })]) }] },
    { name: "5000 nodes are drawn", steps: [{ noTree: true, schemaValid: true, frame: frame([n("/0", "Stack", { c: Array.from({ length: 4999 }, (_, i) => n("/0/" + i, "Divider")) })]) }] },
    { name: "text items count: 1 node and 4999 texts are drawn", steps: [{ noTree: true, schemaValid: true, frame: frame([n("/0", "Text", { c: Array.from({ length: 4999 }, () => "t") })]) }] },
    { name: "text items count: 1 node and 5000 texts are too many", steps: [{ schemaValid: true, frame: frame([n("/0", "Text", { c: Array.from({ length: 5000 }, () => "t") })]) }] },
    { name: "5001 nodes are too many", steps: [{ schemaValid: true, frame: frame([n("/0", "Stack", { c: Array.from({ length: 5000 }, (_, i) => n("/0/" + i, "Divider")) })]) }] },
  ],
};

for (const [name, file] of Object.entries(files)) {
  for (const c of file.cases) {
    const refs = c.references ? new TreeRefs() : undefined;
    for (const step of c.steps) {
      const r = validateFrame(step.frame, catalog, { idPrefix: c.idPrefix ?? "t-", refs, profile: c.profile ?? "portable/1" });
      const { diagnosticsOmitted: _omitted, guestDiagnostics: _guest, hostDiagnostics: _host, ...stats } = r.stats;
      step.expect = { tree: r.tree, codes: r.diagnostics.map((d) => d.code).sort(), stats };
      if (r.rejected) step.expect.rejected = true;
      if (r.needsFullSnapshot) step.expect.needsFullSnapshot = true;
      // A drawn tree of thousands of nodes is not written out: the counts say enough.
      if (step.noTree) delete step.expect.tree;
      delete step.noTree;
    }
  }
  const body = { format: "genui.vectors/1", protocol: "genui.tree/1", description: file.description, catalog: "catalog.basic.json", cases: file.cases };
  // One case per line for the two files with thousands of nodes; indented otherwise.
  const text = name === "limits.json"
    ? `{"format":"genui.vectors/1","protocol":"genui.tree/1","description":${JSON.stringify(file.description)},"catalog":"catalog.basic.json","cases":[\n${file.cases.map((c) => JSON.stringify(c)).join(",\n")}\n]}\n`
    : JSON.stringify(body, null, 2) + "\n";
  writeFileSync(join(out, name), text);
  console.log(name, file.cases.length, "cases", text.length, "bytes");
}
