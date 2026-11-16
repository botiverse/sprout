// CSS escapes are decoded before the resource check (architect's review of 51fd54e):
// `u\72l(https://...)` is url() to a browser, and the old check, which replaced every
// escape by "x" and then looked for "url(", let it through. The table is what a browser's
// tokenizer makes of each text (CSS Syntax 3, 4.3.4 / 4.3.6 / 4.3.7), written down
// before the code was run.
import { describe, expect, it } from "vitest";
import type { Catalog } from "@genui/protocol";
import { cssLoadsResources, cssResources, cssShape, decodeCssEscapes, hasUnsafeCssValue, scopeCss, validateFrame } from "../src/index";
import catalog from "../../protocol/vectors/catalog.basic.json";

const U = "https://example.net/pixel";
const PNG = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

describe("decodeCssEscapes", () => {
  it.each([
    ["u\\72l(", "url("], // hex, no white space after it
    ["u\\72 l(", "url("], // one white space ends the escape and is eaten
    ["u\\72  l(", "ur l("], // only ONE
    ["u\\000072l(", "url("], // six digits: the seventh character is not part of it
    ["u\\0000720(", "ur0("],
    ["u\\72\tl(", "url("],
    ["u\\72\r\nl(", "url("], // CRLF is one white space
    ["\\75rl(", "url("],
    ["\\55RL(", "URL("],
    ["ur\\l(", "url("], // an escaped letter that is not a hex digit is itself
    ["\\u\\r\\l(", "url("], // "\u" is the letter u: not a JavaScript escape
    ["a\\0 b", "a�b"], // NUL
    ["a\\110000 b", "a�b"], // above U+10FFFF
    ["a\\d800 b", "a�b"], // a surrogate
    ["a\\", "a�"], // a backslash at the end
    ["a\\\nb", "ab"], // a line continuation
    ["a\0b", "a�b"],
    ["\\1F600 x", "\u{1F600}x"],
    ["\\\u{1F600}x", "\u{1F600}x"], // an escaped astral character is one code point
    ["no escapes", "no escapes"],
  ])("%j -> %j", (text, decoded) => {
    expect(decodeCssEscapes(text)).toBe(decoded);
  });
});

describe("cssShape", () => {
  it("finds an escape outside a string, not one inside", () => {
    expect(cssShape('content: "\\201C"').escapeOutsideString).toBe(false);
    expect(cssShape("content: '\\''").escapeOutsideString).toBe(false);
    expect(cssShape("color: r\\65 d").escapeOutsideString).toBe(true);
    expect(cssShape('content: "a" \\62').escapeOutsideString).toBe(true);
    // The quote is escaped: the string goes on, and the escape after it is inside.
    expect(cssShape('content: "a\\" \\62"')).toEqual({ escapeOutsideString: false, unterminated: false, unbalanced: false });
  });
  it("a string that a newline or the end of the text ends, an open comment, brackets that do not pair", () => {
    expect(cssShape('content: "abc').unterminated).toBe(true);
    expect(cssShape('content: "abc\ndef"').unterminated).toBe(true);
    expect(cssShape('content: "abc\\\ndef"').unterminated).toBe(false);
    expect(cssShape("color: red /* open").unterminated).toBe(true);
    expect(cssShape("color: rgb(1, 2").unbalanced).toBe(true);
    expect(cssShape("color: red)").unbalanced).toBe(true);
    expect(cssShape("a[b=c)").unbalanced).toBe(true);
    expect(cssShape('content: "(" /* ) */').unbalanced).toBe(false);
  });
});

/** Every row would make a browser ask for U (or names a function that takes a URL): refused. */
const BYPASSES: [string, string][] = [
  ["the review's case", `background: u\\72l(${U})`],
  ["hex with a space", `background: u\\72 l(${U})`],
  ["six digits", `background: u\\000072l(${U})`],
  ["six digits and a space", `background: \\000075 rl(${U})`],
  ["first letter", `background: \\75rl(${U})`],
  ["every letter", `background: \\75\\72\\6c(${U})`],
  ["upper case hex of upper case letters", `background: \\55\\52\\4C(${U})`],
  ["an escaped letter that is not hex", `background: ur\\l(${U})`],
  ["\\u is the letter u", `background: \\url(${U})`],
  ["upper case", `background: URL(${U})`],
  ["mixed case and escape", `background: U\\52 L("${U}")`],
  ["the escape in the target", `background: url(https://example.net/pi\\78 el)`],
  ["the parenthesis escaped is not a function, the next one is", `background: url\\((${U}) url(${U})`],
  ["a comment between the letters (not url() to a browser; refused anyway)", `background: u/**/rl(${U})`],
  ["a comment before the parenthesis (not a function to a browser; refused anyway)", `background: url/**/(${U})`],
  ["a comment inside", `background: url(/**/${U})`],
  ["white space inside", `background: url(   ${U}   )`],
  ["white space before the parenthesis (not a function; refused anyway)", `background: url (${U})`],
  ["a quoted target", `background: url("${U}")`],
  ["image-set with a bare string", `background-image: image-set("${U}" 1x)`],
  ["-webkit-image-set", `background-image: -webkit-image-set("${U}" 1x)`],
  ["image-set, escaped", `background-image: \\69mage-set("${U}" 1x)`],
  ["image-set, upper case", `background-image: IMAGE-SET("${U}" 1x)`],
  ["image()", `background-image: image("${U}")`],
  ["cross-fade", `background-image: cross-fade(url(${U}), linear-gradient(red, blue))`],
  ["nested in another function", `background-image: linear-gradient(red, blue), var(--x, u\\72l(${U}))`],
  ["src()", `background-image: src("${U}")`],
  ["element()", `background: element(#secret)`],
  ["paint()", `background: paint(worklet)`],
  ["a custom property", `--x: u\\72l(${U})`],
  ["@import in a value", `color: red; @import "${U}"`],
  ["@import, escaped", `x: @\\69mport "${U}"`],
  ["expression(), escaped", `width: e\\78pression(alert(1))`],
  ["javascript:, escaped", `background: url(java\\73 cript:alert(1))`],
  ["a string a newline ends, then a function", `content: "a\nb"; background: image-set("${U}")`],
  ["an svg data url", `background: url("data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg'/>")`],
  ["an escape outside a string, harmless or not", `color: r\\65 d`],
  ["a trailing backslash", `color: red\\`],
];

describe("hasUnsafeCssValue: a table of bypass attempts", () => {
  it.each(BYPASSES)("%s", (_name, text) => {
    expect(hasUnsafeCssValue(text)).toBe(true);
    // As a declaration of a <style> element: not in the emitted CSS.
    const emitted = scopeCss(`.a { color: blue; ${text} }`, "s", "p-").css;
    expect(emitted).not.toMatch(/example\.net|\\|image|expression|element|paint|javascript|import/i);
    expect(emitted).toContain("color: blue");
  });

  it("what loads nothing stays", () => {
    for (const text of ["color: red", "background: linear-gradient(red, blue)", `background: url("${PNG}") no-repeat`, `background: url(${PNG})`, 'content: "\\201C quoted \\201D"', "content: '\\''", 'font-family: "A B", serif', "transform: rotate(3deg) translate(1px, 2px)", "width: calc(100% - (2 * 4px))", 'content: "a\\\nb"']) {
      expect(hasUnsafeCssValue(text), text).toBe(false);
    }
  });

  it("quote-blind on purpose: a resource function's name inside a string is refused too (it was before this change)", () => {
    expect(hasUnsafeCssValue(`content: "url(${U})"`)).toBe(true);
    expect(hasUnsafeCssValue(`content: "u\\72l(${U})"`)).toBe(true);
  });
});

describe("cssLoadsResources / cssResources (the diagnostic's code)", () => {
  it("sees the decoded function and its decoded target", () => {
    expect(cssResources(`u\\72l( "${U}" )`).urls).toEqual([U]);
    expect(cssResources(`url(https://example.net/pi\\78 el)`).urls).toEqual([U]);
    expect(cssLoadsResources(`u\\72l(${U})`)).toBe(true);
    expect(cssLoadsResources(`image-set("${U}" 1x)`)).toBe(true);
    expect(cssLoadsResources(`@\\69mport "${U}";`)).toBe(true);
    expect(cssLoadsResources("@namespace svg url(http://www.w3.org/2000/svg);")).toBe(true);
  });
  it("a local id and an inline image load nothing", () => {
    expect(cssLoadsResources("url(#grad)")).toBe(false);
    expect(cssLoadsResources(`url(${PNG})`)).toBe(false);
    expect(cssLoadsResources("rotate(3deg)")).toBe(false);
  });
});

describe("scopeCss: text around a declaration", () => {
  it("a selector that leaves a string or a bracket open is dropped with its rule; an escaped class name stays", () => {
    expect(scopeCss(`a[title="x] { color: red }\nb { color: blue }`, "s", "p-").css).toBe(".s b { color: blue }");
    expect(scopeCss(`a:not(.x { color: red }\nb { color: blue }`, "s", "p-").css).toBe(".s b { color: blue }");
    expect(scopeCss(`.md\\:flex { display: flex }`, "s", "p-").css).toBe(".s .md\\:flex { display: flex }");
  });
  it("a string in a selector cannot hide a declaration from the check", () => {
    // To the brace matcher the first `"` ... `"` is a selector's string; a browser agrees. Nothing with a URL is emitted.
    const css = scopeCss(`sel" { content: "; background: url(${U}) ; x: " } b { color: blue }`, "s", "p-").css;
    expect(css).not.toContain("example.net");
  });
  it("an at-rule's condition with an escape is dropped with its block", () => {
    expect(scopeCss(`@supports (background: u\\72l(${U})) { a { color: red } } b { color: blue }`, "s", "p-").css).toBe(".s b { color: blue }");
    expect(scopeCss(`@\\69mport "${U}"; b { color: blue }`, "s", "p-").css).toBe(".s b { color: blue }");
    expect(scopeCss(`@font-face { font-family: X; src: u\\72l(${U}) } b { color: blue }`, "s", "p-").css).toBe(".s b { color: blue }");
  });
});

describe("validateFrame (web-open/1): the escaped forms never reach the tree", () => {
  const frame = (root: unknown[]) => ({ protocol: "genui.tree/1", runtimeEpoch: 1, frameRevision: 1, root });
  const run = (root: unknown[]) => validateFrame(frame(root), catalog as unknown as Catalog, { idPrefix: "t-", profile: "web-open/1", resolveResource: (url) => url });

  it.each(BYPASSES.filter(([, text]) => !text.includes("; ") && !text.includes("\n") && !text.startsWith("color:")))("inline style: %s", (_name, text) => {
    const colon = text.indexOf(":");
    const property = text.slice(0, colon).trim().replace(/-([a-z])/g, (_all, ch: string) => ch.toUpperCase());
    const r = run([{ i: "/0", g: "h", t: "div", p: { style: { color: "red", [property.startsWith("-") ? "--x" : property]: text.slice(colon + 1).trim() } } }]);
    expect(r.rejected).toBe(false);
    expect((r.tree as unknown as { p: { style: unknown } }[])[0]!.p.style).toEqual({ color: "red" });
    expect(JSON.stringify(r.tree)).not.toContain("example.net");
  });

  it("the review's case is RESOURCE_BLOCKED, inline and in a <style> element, also when the resolver would allow the URL", () => {
    const r = run([
      { i: "/0", g: "h", t: "div", p: { style: { background: `u\\72l(${U})` } } },
      { i: "/1", g: "h", t: "style", c: [`.a { background: u\\72l(${U}) }`] },
    ]);
    expect(r.diagnostics.map((d) => [d.code, d.message])).toEqual([
      ["RESOURCE_BLOCKED", '<div>: "style.background" would load a resource the host did not allow'],
      ["RESOURCE_BLOCKED", "<style>: url(), @import and @font-face that would load a resource were dropped"],
    ]);
    expect(JSON.stringify(r.tree)).not.toContain("example.net");
  });

  it("an SVG presentation attribute is CSS: an escaped url() and image-set() are RESOURCE_BLOCKED; prose attributes are words", () => {
    const r = run([
      { i: "/0", g: "h", t: "svg", c: [
        { i: "/0/0", g: "h", t: "rect", p: { mask: `u\\72l(${U})`, width: 4 } },
        { i: "/0/1", g: "h", t: "rect", p: { cursor: `image-set("${U}" 1x), auto`, width: 4 } },
        { i: "/0/2", g: "h", t: "rect", p: { fill: "url(#g)", width: 4 } },
      ] },
      { i: "/1", g: "h", t: "p", p: { title: "see image (1) and the paint (wet)" }, c: ["x"] },
    ]);
    expect(r.diagnostics.map((d) => d.code)).toEqual(["RESOURCE_BLOCKED", "RESOURCE_BLOCKED"]);
    const svg = (r.tree as unknown as { c: { p: Record<string, unknown> }[] }[])[0]!;
    expect(svg.c.map((n) => n.p)).toEqual([{ width: 4 }, { width: 4 }, { fill: "url(#t-g)", width: 4 }]);
    expect((r.tree as unknown as { p: Record<string, unknown> }[])[1]!.p).toEqual({ title: "see image (1) and the paint (wet)" });
  });
});
