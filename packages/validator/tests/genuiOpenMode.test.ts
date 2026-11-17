import { describe, expect, it } from "vitest";
import { MAX_NODES, NOTICE_TYPE, PROTOCOL } from "@genui/protocol";
import type { Catalog, VNode } from "@genui/protocol";
import { CatalogError, NEVER_ELEMENTS, capabilityManifest, codePoints, cutCodePoints, mergeCatalogs, parseFrameText, parseTransform, scopeCss, utf8Bytes, validateFrame } from "../src/index";
import { PROTOTYPE_CATALOG, PROTOTYPE_OPEN_CATALOG } from "../../../test-fixtures/prototypeCatalog";

// The prototype's tests/genuiOpenMode.test.ts on the genui.tree/1 encoding. What changed:
// a raw tree is wrapped in a frame; a handler written here as a prop (`onChange: fnRef`)
// is moved to the node's `e` the way the guest does it (`change: { h: 3, e: 1 }`); a
// refused name is a NOTICE_TYPE node (it was "$unknown" / "$notice"); `o: true` is
// `g: "h"` or `g: "p"`.
type El = Exclude<VNode, string>;
const fnRef = { $fn: 3 };
const binding = { h: 3, e: 1 };
let nodeSeq = 0;
const node = (t: string, props: Record<string, unknown> = {}, c: unknown[] = []) => {
  const p: Record<string, unknown> = {};
  const e: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(props)) {
    if (value === fnRef && /^on[A-Z]/.test(name)) e[name[2]!.toLowerCase() + name.slice(3)] = binding;
    else p[name] = value;
  }
  return { i: `n${nodeSeq++}`, g: /^[a-z]/.test(t) ? "h" : "c", t, p, e, c };
};
const frame = (root: unknown) => ({ protocol: PROTOCOL, runtimeEpoch: 1, frameRevision: 1, root });
const validateTree = (raw: unknown, catalog: Catalog, idPrefix = "b1-") => {
  const { tree, stats, diagnostics } = validateFrame(frame(raw), catalog, { idPrefix });
  return { nodes: tree, stats, diagnostics };
};
const open = (raw: unknown) => validateTree(raw, PROTOTYPE_OPEN_CATALOG);
const strict = (raw: unknown) => validateTree(raw, PROTOTYPE_CATALOG);
const first = (tree: { nodes: VNode[] }) => tree.nodes[0] as El;
const codes = (tree: { diagnostics: { code: string }[] }) => tree.diagnostics.map((d) => d.code);

describe("open mode: any HTML and SVG element, with its attributes", () => {
  it("draws arbitrary tags with style, className, data-, aria- and form attributes", () => {
    const tree = open([node("div", { className: "flex gap-2 p-4", style: { background: "linear-gradient(90deg, #f00, #00f)", boxShadow: "0 0 12px gold", animation: "spin 2s linear infinite", zIndex: 5 }, "data-kind": "card", "aria-label": "Card", role: "group", tabIndex: 0, title: "t" }, [
      node("input", { type: "range", min: 0, max: 10, step: 1, value: "3", disabled: false, placeholder: "p", name: "n", onChange: fnRef }),
      node("select", { value: "b", onChange: fnRef }, [node("option", { value: "a" }, ["A"]), node("option", { value: "b" }, ["B"])]),
      node("textarea", { rows: 3 }, ["hi"]),
      node("canvas", { width: 100, height: 50 }),
      node("details", {}, [node("summary", {}, ["more"]), "body"]),
      node("svg", { viewBox: "0 0 10 10" }, [node("foreignObject", { width: 10, height: 10 }, [node("p", {}, ["html in svg"])]), node("animateTransform", { attributeName: "transform", type: "rotate", from: "0 5 5", to: "360 5 5", dur: "2s", repeatCount: "indefinite" })]),
    ])]);
    expect(tree.stats).toMatchObject({ droppedProps: 0, unknownComponents: 0 });
    const div = first(tree);
    expect(div.g).toBe("h"); // web-open/1: every native tag is the HTML element itself
    expect((div.c[0] as El).g).toBe("h"); // input is not
    expect(div.p).toMatchObject({ className: "b1-c-flex b1-c-gap-2 b1-c-p-4", "data-kind": "card", "aria-label": "Card", role: "group", tabIndex: 0 });
    expect(div.p.style).toEqual({ background: "linear-gradient(90deg, #f00, #00f)", boxShadow: "0 0 12px gold", animation: "spin 2s linear infinite", zIndex: 5 });
    expect((div.c[0] as El).p).toMatchObject({ type: "range", min: 0, max: 10, value: "3" });
    expect((div.c[0] as El).e).toEqual({ change: binding });
    expect(((div.c[5] as El).c[0] as El).t).toBe("foreignObject");
  });

  it("keeps registered components next to plain elements, with their strict props", () => {
    const tree = open([node("div", {}, [node("Button", { variant: "primary", className: "x", style: { color: "red" }, onClick: fnRef }, ["go"]), node("Nope", {})])]);
    const [button, unknown] = first(tree).c as El[];
    expect(button!.p).toEqual({ variant: "primary" });
    expect(button!.e).toEqual({ click: binding });
    expect(button!.g).toBe("c");
    expect(unknown).toEqual({ i: expect.any(String), g: "c", t: NOTICE_TYPE, p: { code: "UNKNOWN_COMPONENT", name: "Nope" }, e: {}, c: ["Unknown component <Nope>"] });
    expect(tree.stats).toMatchObject({ droppedProps: 2, unknownComponents: 1 });
    expect(codes(tree).sort()).toEqual(["PROP_DROPPED", "PROP_DROPPED", "UNKNOWN_COMPONENT"]);
  });

  it("the floor: script, iframe, frame, object, embed, link, meta, base, portal are never drawn", () => {
    expect(NEVER_ELEMENTS).toEqual(["script", "iframe", "frame", "frameset", "object", "embed", "link", "meta", "base", "portal"]);
    const tree = open([node("div", {}, NEVER_ELEMENTS.map((t) => node(t, { src: "https://example.com/x.js" }, ["alert(1)"])).concat([node("my-element"), node("svg", {}, [node("script", {}, ["alert(1)"])])]))]);
    const names = (first(tree).c as El[]).map((c) => (c.t === NOTICE_TYPE ? c.p.code : c.t));
    expect(names).toEqual([...NEVER_ELEMENTS.map(() => "UNSUPPORTED_CAPABILITY"), "UNSUPPORTED_CAPABILITY", "svg"]);
    expect((first(tree).c[0] as El).c).toEqual(["<script> is not supported here"]); // the text fallback
    expect((first(tree).c.at(-1) as El).c).toEqual([]); // inside a drawing the refused element is simply gone
    expect(tree.stats.unknownComponents).toBe(NEVER_ELEMENTS.length + 2);
  });

  it("the floor: string handlers, dangerouslySetInnerHTML, srcdoc, ref and script URLs are dropped", () => {
    const tree = open([node("div", { dangerouslySetInnerHTML: { __html: "<img src=x onerror=alert(1)>" }, ref: "r", onClick: "alert(1)", onclick: "alert(1)", onLoad: { nope: 1 }, "on-x": "y", "bad name": "v", nested: { a: 1 }, list: [1] }, [
      node("img", { src: "x", onError: "alert(1)", alt: "relative src" }),
      node("img", { src: "https://example.com/a.png", srcSet: "https://example.com/a.png 1x, https://example.com/b.png 2x", alt: "ok" }),
      node("img", { src: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==" }),
      node("img", { src: "data:text/html,<script>alert(1)</script>" }),
      node("img", { src: "blob:https://example.com/1" }),
      node("a", { href: "javascript:alert(document.cookie)", title: "java\tscript:alert(1)" }, ["x"]),
      node("a", { href: " JaVaScRiPt:alert(1)" }, ["x"]),
      node("a", { href: "#top" }, ["x"]),
      node("a", { href: "/settings" }, ["x"]),
      node("a", { href: "https://example.com/docs", target: "_self", rel: "opener" }, ["x"]),
      node("form", { action: "https://example.com/post", onSubmit: fnRef }, [node("button", { formAction: "https://example.com", type: "submit" }, ["send"])]),
      node("video", { src: "https://example.com/v.mp4", poster: "vbscript:x", controls: true }),
      node("div", { srcDoc: "<script>1</script>", srcdoc: "x", style: "position:fixed" }),
    ])]);
    const root = first(tree);
    expect(root.p).toEqual({});
    const c = root.c as El[];
    // Step 5 (resources are denied by default): an image whose URL may not be loaded is
    // replaced by its alt text; only the inline image is drawn. vectors/resources-semantic.json
    // has the hand-derived cases.
    const blocked = (alt: string) => ({ t: NOTICE_TYPE, p: { code: "RESOURCE_BLOCKED", name: "img" }, c: [alt] });
    expect(c[0]).toMatchObject(blocked("relative src"));
    expect(c[1]).toMatchObject(blocked("ok"));
    expect(c[2]!.p).toEqual({ src: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==" });
    expect(c[3]).toMatchObject(blocked("Image not shown"));
    expect(c[4]).toMatchObject(blocked("Image not shown"));
    for (const i of [5, 6, 7, 8]) expect(c[i]!.p).toEqual({ target: "_blank", rel: "noopener noreferrer" });
    expect(c[9]!.p).toEqual({ href: "https://example.com/docs", target: "_blank", rel: "noopener noreferrer" });
    expect(c[10]!.p).toEqual({});
    expect(c[10]!.e).toEqual({ submit: binding });
    expect((c[10]!.c[0] as El).p).toEqual({ type: "submit" });
    expect(c[11]!.p).toEqual({ controls: true });
    expect(c[12]!.p).toEqual({});
    expect(codes(tree).filter((code) => code === "RESOURCE_BLOCKED")).toHaveLength(7);
    // With the host's resolver: what it returns is what is in the tree (here: the same URL, allowed).
    const allowed = validateFrame(frame([node("img", { src: "https://example.com/a.png", srcSet: "https://example.com/a.png 1x, https://example.com/b.png 2x", alt: "ok" }), node("video", { src: "https://example.com/v.mp4", poster: "vbscript:x", controls: true })]), PROTOTYPE_OPEN_CATALOG, {
      resolveResource: (url) => (url.startsWith("https://example.com/") ? url : null),
    });
    expect((allowed.tree[0] as El).p).toEqual({ src: "https://example.com/a.png", srcSet: "https://example.com/a.png 1x, https://example.com/b.png 2x", alt: "ok" });
    expect((allowed.tree[1] as El).p).toEqual({ src: "https://example.com/v.mp4", controls: true });
  });

  it("style values: no url() but an inline image or a local id, no expression()", () => {
    const tree = open([node("div", { style: { backgroundImage: "url(https://example.com/track.png)", background: "url('data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==') no-repeat", fill: "url(#grad)", width: "expression(alert(1))", color: "red", position: "fixed", inset: 0, "--x": "1px", behavior: "url(x.htc)", listStyle: "url( javascript:alert(1) )" } })]);
    expect(first(tree).p.style).toEqual({ background: 'url("data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==") no-repeat', fill: "url(#b1-grad)", color: "red", position: "fixed", inset: 0, "--x": "1px" });
  });

  it("SMIL may animate geometry and paint, never a URL or a handler attribute", () => {
    const tree = open([node("svg", {}, [
      node("a", { href: "https://example.com" }, [node("set", { attributeName: "href", to: "javascript:alert(1)" }), node("animate", { attributeName: "xlink:href", values: "javascript:alert(1)" }), node("set", { attributeName: "onclick", to: "alert(1)" })]),
      node("circle", { r: 5 }, [node("animate", { attributeName: "r", values: "5;9;5", dur: "1s", begin: "go.click; 2s", repeatCount: "indefinite" }), node("animateMotion", { dur: "3s", path: "M0 0 L10 10" }, [node("mpath", { href: "#track" })])]),
      node("use", { href: "#shape", x: 3 }),
      node("use", { href: "https://example.com/sprite.svg#icon" }),
      node("image", { href: "https://example.com/a.png", width: 4 }),
    ])]);
    // Step 5: the remote <image> is not loaded and is left out of the drawing (RESOURCE_BLOCKED).
    expect(first(tree).c).toHaveLength(4);
    expect(codes(tree)).toContain("RESOURCE_BLOCKED");
    const [a, circle, useLocal, useRemote] = first(tree).c as El[];
    expect(a!.c).toEqual([]);
    expect((circle!.c[0] as El).p).toMatchObject({ attributeName: "r", begin: "b1-go.click; 2s" });
    expect(((circle!.c[1] as El).c[0] as El).p).toEqual({ href: "#b1-track" });
    expect(useLocal!.p).toEqual({ href: "#b1-shape", x: 3 });
    expect(useRemote!.p).toEqual({});
  });

  it("reserves host data-sprout-* attributes (case-insensitively) and refuses SMIL targeting them while preserving other data-* attributes", () => {
    const tree = open([
      node(
        "div",
        {
          "data-kind": "card",
          "data-sprouting": "allowed",
          "data-sprout-surface": "forged",
          "data-sprout-link-held": "",
          "DATA-SPROUT-INERT": "final-invalid",
          "Data-Sprout-Status": "ready",
        },
        [
          node("svg", {}, [
            node("set", { attributeName: "data-sprout-link-held", to: "false" }),
            node("animate", { attributeName: "DATA-SPROUT-INERT", values: "a;b" }),
          ]),
        ],
      ),
    ]);
    const root = first(tree);
    expect(root.p).toEqual({ "data-kind": "card", "data-sprouting": "allowed" });
    expect((root.c[0] as El).c).toEqual([]);
    expect(tree.stats).toMatchObject({ droppedProps: 4, unknownComponents: 2 });
    expect(codes(tree).sort()).toEqual([
      "PROP_DROPPED",
      "PROP_DROPPED",
      "PROP_DROPPED",
      "PROP_DROPPED",
      "UNSUPPORTED_CAPABILITY",
      "UNSUPPORTED_CAPABILITY",
    ]);
  });

  it("prefixes ids and every reference to one, so two blocks cannot collide", () => {
    const tree = open([node("div", {}, [
      node("label", { htmlFor: "name" }, ["Name"]),
      node("input", { id: "name", "aria-describedby": "hint other", list: "opts" }),
      node("svg", {}, [node("linearGradient", { id: "g", href: "#base" }), node("rect", { fill: "url(#g)", clipPath: "url(#clip)", mask: "url( 'https://example.com/m.svg#m' )", filter: "url(#blur)" })]),
      node("div", { id: "bad id" }),
    ])]);
    const [label, input, svg, bad] = first(tree).c as El[];
    expect(label!.p).toEqual({ htmlFor: "b1-name" });
    expect(input!.p).toEqual({ id: "b1-name", "aria-describedby": "b1-hint b1-other", list: "b1-opts" });
    expect((svg!.c[0] as El).p).toEqual({ id: "b1-g", href: "#b1-base" });
    expect((svg!.c[1] as El).p).toEqual({ fill: "url(#b1-g)", clipPath: "url(#b1-clip)", filter: "url(#b1-blur)" });
    expect(bad!.p).toEqual({});
    expect(validateTree([node("div", { id: "name" })], PROTOTYPE_OPEN_CATALOG, "b2-").nodes).toEqual([{ i: expect.any(String), g: "h", t: "div", p: { id: "b2-name" }, e: {}, c: [] }]);
  });

  it("scopes a <style> element to the block and renames its keyframes, also in inline styles", () => {
    const css = `@import url("https://example.com/x.css");
      @font-face { font-family: X; src: url(https://example.com/x.woff2); }
      /* a comment */
      body, .card:hover > b { color: red; background: url(https://example.com/t.gif); animation: spin 2s linear infinite, fade 1s }
      :root { --glow: 0 0 8px gold }
      @keyframes spin { from { transform: rotate(0) } to { transform: rotate(360deg) } }
      @media (max-width: 400px) { .card { animation-name: fade } @keyframes fade { 0%, 50% { opacity: 0 } 100% { opacity: 1 } } }
      @namespace svg url(http://www.w3.org/2000/svg);
      .x { background: url("data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=="); width: expression(alert(1)) }
      </style><script>alert(1)</script>`;
    const tree = open([node("div", { style: { animation: "spin 1s infinite", animationName: "fade" } }, [node("style", {}, [css]), node("p", { style: { animation: "other 1s" } })])]);
    const div = first(tree);
    const style = div.c[0] as El;
    expect(style.t).toBe("style");
    const text = style.c[0] as string;
    expect(text).toContain(".b1-scope, .b1-scope .b1-c-card:hover > b { color: red; animation: b1-spin 2s linear infinite, b1-fade 1s }");
    expect(text).toContain(".b1-scope { --glow: 0 0 8px gold }");
    expect(text).toContain("@keyframes b1-spin { from { transform: rotate(0) } to { transform: rotate(360deg) } }");
    expect(text).toContain("@media (max-width: 400px) { .b1-scope .b1-c-card { animation-name: b1-fade }\n@keyframes b1-fade { 0%, 50% { opacity: 0 } 100% { opacity: 1 } } }");
    expect(text).toContain('.b1-scope .b1-c-x { background: url("data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==") }');
    for (const gone of ["@import", "@font-face", "@namespace", "example.com", "expression", "comment", "<script", "</style"]) expect(text).not.toContain(gone);
    expect(div.p.style).toEqual({ animation: "b1-spin 1s infinite", animationName: "b1-fade" });
    expect((div.c[1] as El).p.style).toEqual({ animation: "other 1s" });
    expect(scopeCss("a { color: red } b { color: blue", "s", "p-").css).toBe(".s a { color: red }"); // unbalanced: the rest is dropped
  });

  it("keeps the node limit", () => {
    expect(MAX_NODES).toBe(5000);
    const many = Array.from({ length: MAX_NODES + 1 }, () => node("span"));
    const tree = open(many);
    expect(tree.nodes).toEqual([{ i: "notice", g: "c", t: NOTICE_TYPE, p: { code: "TREE_TOO_LARGE", limit: MAX_NODES }, e: {}, c: ["The UI has too many elements (the limit is 5000)."] }]);
    expect(codes(tree)).toContain("TREE_TOO_LARGE");
  });
});

describe("strict mode (the switch off): only the registry", () => {
  // Changed from the prototype (decision 2): div and span are portable primitives now,
  // drawn with their own schema; every other plain tag is still refused.
  it("refuses plain HTML that is not a portable primitive, and className everywhere", () => {
    const tree = strict([node("div", { className: "x" }, ["a"]), node("Stack", { className: "fixed", style: { position: "fixed" }, gap: "md" }, [node("span", {}, ["b"]), node("img", { src: "https://example.com/a.png" })])]);
    expect(tree.nodes[0]).toMatchObject({ g: "p", t: "div", p: {}, c: ["a"] });
    expect((tree.nodes[1] as El).p).toEqual({ gap: "md" });
    expect(((tree.nodes[1] as El).c as El[]).map((c) => [c.g, c.t, c.p.code])).toEqual([["p", "span", undefined], ["c", NOTICE_TYPE, "UNSUPPORTED_CAPABILITY"]]);
    expect(tree.stats).toMatchObject({ droppedProps: 3, unknownComponents: 1 });
  });

  it("a portable primitive takes its own props, style properties and events, and drops the rest one by one", () => {
    const tree = strict([node("div", {
      style: { display: "flex", flexDirection: "row", gap: 8, padding: "1em", color: "#123456", position: "fixed", backgroundImage: "url(https://example.com/x.png)", width: "calc(100% - 1px)" },
      id: "box", ariaLabel: "A box", title: "no", "data-x": 1, onClick: fnRef, onMouseOver: fnRef,
    }, [node("span", { style: { fontWeight: "bold", display: "flex" } }, ["t"]), node("div", { style: "color: red" })])]);
    const div = first(tree);
    expect(div.g).toBe("p");
    // Step 5 (the ruled contract): a string is not a length, a colour is written out as #rrggbbaa, a weight as a number.
    expect(div.p).toEqual({ style: { display: "flex", flexDirection: "row", gap: 8, color: "#123456ff" }, id: "b1-box", ariaLabel: "A box" });
    expect(div.e).toEqual({ click: binding });
    expect((div.c[0] as El).p).toEqual({ style: { fontWeight: 700 } });
    expect((div.c[1] as El).p).toEqual({});
    // padding, position, backgroundImage, width (style); title, data-x (props); display (span style); style as a string.
    expect(tree.stats).toMatchObject({ droppedProps: 8, droppedEvents: 1, unknownComponents: 0 });
    // The same frame under web-open/1 is HTML: kind h, the floor instead of the schema.
    const html = validateFrame(frame([node("div", { style: { position: "fixed" }, title: "yes" })]), PROTOTYPE_CATALOG, { profile: "web-open/1" });
    expect(html.tree[0]).toMatchObject({ g: "h", t: "div", p: { style: { position: "fixed" }, title: "yes" } });
    // And the catalog's own open policy does not turn it on: the profile does.
    const portable = validateFrame(frame([node("section", {})]), PROTOTYPE_OPEN_CATALOG, { profile: "portable/1" });
    expect(portable.tree[0]).toMatchObject({ t: NOTICE_TYPE, p: { code: "UNSUPPORTED_CAPABILITY" } });
  });

  it("names that would name a prototype are never keys, in either profile", () => {
    const raw = JSON.parse('[{"i":"a","g":"p","t":"div","p":{"__proto__":{"polluted":true},"constructor":"c","style":{"__proto__":{"x":1},"prototype":2,"color":"#f00"}},"e":{"__proto__":{"h":0,"e":1},"constructor":{"h":0,"e":1}}}]') as unknown;
    for (const profile of ["portable/1", "web-open/1"] as const) {
      const div = validateFrame(frame(raw), PROTOTYPE_OPEN_CATALOG, { profile }).tree[0] as El;
      expect(Object.keys(div.p)).toEqual(["style"]);
      expect(Object.keys(div.p.style as object)).toEqual(["color"]);
      expect(Object.keys(div.e)).toEqual([]);
      expect(Object.getPrototypeOf(div.p)).toBe(Object.prototype);
      expect(({} as { polluted?: boolean }).polluted).toBeUndefined();
    }
  });

  it("limits on strings count code points; a frame's bytes are UTF-8 bytes", () => {
    expect(codePoints("a\u{1F600}b")).toBe(3);
    expect(cutCodePoints("\u{1F600}\u{1F600}\u{1F600}", 2)).toBe("\u{1F600}\u{1F600}");
    expect(utf8Bytes("a\u00e9\u4e2d\u{1F600}")).toBe(1 + 2 + 3 + 4);
    // A string prop of at most 120 characters keeps 120 astral characters whole; 121 are
    // dropped, not cut (step 5: a text is never cut into another text).
    const kept = strict([node("Input", { label: "\u{1F600}".repeat(120) })]);
    expect(codePoints((kept.nodes[0] as El).p.label as string)).toBe(120);
    const over = strict([node("Input", { label: "\u{1F600}".repeat(121) })]);
    expect((over.nodes[0] as El).p.label).toBeUndefined();
    expect(codes(over)).toEqual(["PROP_DROPPED"]);
    // The frame quota is checked on the text, before it is parsed.
    expect(parseFrameText('{"a":1}').raw).toEqual({ a: 1 });
    expect(parseFrameText("\u4e2d".repeat(10), 29).diagnostic).toMatchObject({ code: "LIMIT_EXCEEDED" });
    expect(parseFrameText('"' + "\u4e2d".repeat(9) + '"', 29).diagnostic).toBeNull();
    expect(parseFrameText("{nope").diagnostic).toMatchObject({ code: "INVALID_FRAME" });
  });

  it("diagnostics say where they come from, and the frame's own ones are only claims", () => {
    const result = validateFrame({ ...frame([node("Nope", {})]), diagnostics: [{ code: "DUPLICATE_KEY", phase: "render", message: "x" }, { code: "MADE_UP", phase: "render", message: "y" }, { code: "PROP_DROPPED", phase: "render", message: "z", origin: "host" }] }, PROTOTYPE_CATALOG);
    expect(result.diagnostics.map((d) => [d.code, d.origin])).toEqual([["DUPLICATE_KEY", "guest"], ["PROP_DROPPED", "guest"], ["UNKNOWN_COMPONENT", "host"]]);
    expect(result.stats).toMatchObject({ guestDiagnostics: 2, hostDiagnostics: 1, diagnosticsOmitted: 0 });
  });

  it("catalogs: an identity, no name twice, no reserved name; the manifest is made from the catalog", () => {
    const a: Catalog = { id: "a", version: "1", components: { Button: { props: {}, events: ["click"] } } };
    const b: Catalog = { id: "b", version: "1", components: { Chart: { props: {} } } };
    const merged = mergeCatalogs({ id: "app", version: "3" }, a, b);
    expect(merged).toMatchObject({ id: "app", version: "3" });
    expect(Object.keys(merged.components)).toEqual(["Button", "Chart"]);
    expect(() => mergeCatalogs({ id: "app", version: "3" }, a, { components: { Button: { props: {} } } })).toThrow(CatalogError);
    expect(() => mergeCatalogs({ id: "app", version: "3" }, { components: { $notice: { props: {} } } })).toThrow(/reserved/);
    expect(validateFrame(frame([node("Button", {})]), merged).envelope).toMatchObject({ catalogId: "app", catalogVersion: "3", profile: "portable/1" });
    const manifest = capabilityManifest(merged, "portable/1");
    expect(manifest).toMatchObject({ protocol: PROTOCOL, catalogId: "app", catalogVersion: "3", profile: "portable/1", primitivesVersion: "portable-primitives/1", openEvents: null });
    expect(Object.keys(manifest.primitives)).toContain("div");
    expect(capabilityManifest(merged, "web-open/1")).toMatchObject({ primitivesVersion: null, primitives: {} });
  });

  it("web-open/1: an event is one of the policy's list, not anything that looks like one", () => {
    const tree = open([node("div", { onClick: fnRef, onKeyDown: fnRef, onFoo: fnRef, onBeforeUnload: fnRef })]);
    expect(Object.keys(first(tree).e)).toEqual(["click", "keyDown"]);
    expect(tree.stats.droppedEvents).toBe(2);
  });

  it("draws the registered SVG elements with allow-listed attributes, and nothing else", () => {
    const tree = strict([node("svg", { viewBox: "0 0 100 60", width: 300, onload: "alert(1)", style: { position: "fixed" }, onClick: fnRef }, [
      node("title", {}, ["A pelican"]),
      node("defs", {}, [node("linearGradient", { id: "sky", x1: 0, y1: 0, x2: 0, y2: 1 }, [node("stop", { offset: "0%", stopColor: "skyblue" }), node("stop", { offset: 1, stopColor: "url(https://example.com/x)" })])]),
      node("rect", { x: 0, y: 0, width: 100, height: 60, fill: "url(#sky)", onClick: fnRef, onMouseOver: fnRef }),
      node("path", { d: "M10 10 C 20 20, 40 20, 50 10 Z", stroke: "#1a2b3c", strokeWidth: 2, fill: "none", transform: "translate(5,5) rotate(30 10 10)", href: "https://example.com" }),
      node("path", { d: "M0 0 url(x)" }),
      node("circle", { cx: 5, cy: "50%", r: 3, fill: "rgb(10, 20, 30)", stroke: "hsl(200 50% 50% / 0.5)", opacity: 2, clipPath: "url(#c)", mask: "url(https://example.com/m.svg#m)" }),
      node("text", { x: 5, y: 5, fontSize: 12, textAnchor: "middle", fill: "currentColor", fontFamily: "x" }, ["hi"]),
      node("foreignObject", {}, [node("Button", {}, ["x"])]),
      node("script", {}, ["alert(1)"]),
      node("style", {}, ["* { display: none }"]),
      node("use", { href: "#sky" }),
      node("image", { href: "https://example.com/a.png" }),
      node("animate", { attributeName: "r" }),
      node("Button", {}, ["html in svg"]),
    ]), node("circle", { r: 3 })]);
    const svg = tree.nodes[0] as El;
    expect(svg.p).toEqual({ viewBox: "0 0 100 60", width: 300, ariaLabel: "A pelican" });
    expect(svg.e).toEqual({ click: binding });
    expect(svg.g).toBe("p");
    const c = svg.c as El[];
    expect(c.map((n) => n.t)).toEqual(["title", "defs", "rect", "path", "path", "circle", "text"]);
    // The primitive tags are "p"; a registered element that is not one of them is "c".
    expect(c.map((n) => n.g)).toEqual(["c", "c", "p", "p", "p", "p", "p"]);
    const gradient = c[1]!.c[0] as El;
    expect(gradient.p).toEqual({ id: "b1-sky", x1: 0, y1: 0, x2: 0, y2: 1 });
    // "0%" is written out as 0; a colour name other than black / white / transparent is not a colour.
    expect((gradient.c[0] as El).p).toEqual({ offset: 0 });
    expect((gradient.c[1] as El).p).toEqual({ offset: 1 });
    expect(c[2]!.p).toEqual({ x: 0, y: 0, width: 100, height: 60, fill: "url(#b1-sky)" });
    expect(c[2]!.e).toEqual({ click: binding }); // mouseOver is not an event of rect
    expect(tree.stats.droppedEvents).toBe(1);
    expect(c[3]!.p).toEqual({ d: "M10 10 C 20 20, 40 20, 50 10 Z", stroke: "#1a2b3cff", strokeWidth: 2, fill: "none", transform: "translate(5 5) rotate(30 10 10)" });
    expect(c[4]!.p).toEqual({});
    // A string is not a coordinate, a colour function is not a colour, an opacity over 1 is not clamped, clipPath and mask are not props.
    expect(c[5]!.p).toEqual({ cx: 5, r: 3 });
    expect(c[6]!.p).toEqual({ x: 5, y: 5, fontSize: 12, textAnchor: "middle", fill: "currentColor" });
    expect((tree.nodes[1] as El).p).toEqual({ code: "UNSUPPORTED_CAPABILITY", name: "circle" }); // an SVG element outside <svg>
    expect(tree.stats.unknownComponents).toBe(8);
  });

  it("layout components take opacity, a parsed transform and a size in range, never style", () => {
    const tree = strict([node("Box", { width: 5000, height: 120, minHeight: -5, opacity: 0.5, transform: "translate(10px, -4) rotate(45deg) scale(1.5)", clip: true, style: { color: "red" } }, [node("Row", { transform: "matrix(1,0,0,1,0,0)", opacity: 3 })])]);
    // Step 5: a number outside its range is dropped (width 5000 > 1200, minHeight -5, opacity 3), never clamped.
    expect((tree.nodes[0] as El).p).toEqual({ height: 120, opacity: 0.5, transform: "translate(10px, -4px) rotate(45deg) scale(1.5, 1.5)", clip: true });
    expect(((tree.nodes[0] as El).c[0] as El).p).toEqual({});
  });
});

describe("parseTransform", () => {
  it("accepts translate / rotate / scale with plain numbers and writes them out again", () => {
    expect(parseTransform("translate(10 20)")).toEqual({ css: "translate(10px, 20px)", svg: "translate(10 20)" });
    expect(parseTransform(" translateX(3.14159px)  translateY(-2) ")).toEqual({ css: "translate(3.142px, 0px) translate(0px, -2px)", svg: "translate(3.142 0) translate(0 -2)" });
    expect(parseTransform("rotate(90deg),scale(2, .5)")).toEqual({ css: "rotate(90deg) scale(2, 0.5)", svg: "rotate(90) scale(2 0.5)" });
    expect(parseTransform("rotate(30 50 50)")).toEqual({ css: "translate(50px, 50px) rotate(30deg) translate(-50px, -50px)", svg: "rotate(30 50 50)" });
  });

  it("refuses everything else whole", () => {
    for (const bad of ["matrix(1,0,0,1,0,0)", "skewX(10)", "translate(10%)", "translate(1em)", "rotate(1turn)", "scale(2px)", "translate(calc(1px + 2px))", "translate(var(--x))", "translate(10) url(#a)", "translate(10); color: red", "rotate(1 2)", "translate()", "translate(1e99)", "", "x".repeat(500), 12, null]) {
      expect(parseTransform(bad), String(bad)).toBeNull();
    }
  });
});
