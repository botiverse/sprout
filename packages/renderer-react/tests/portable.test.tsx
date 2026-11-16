import { beforeAll, describe, expect, it } from "vitest";
import { prepare } from "@genui/session";
import type { Prepared } from "@genui/session";
import { RENDERER_PRIMITIVES_VERSIONS, SproutSurface, portableBoxStyle, portableSpanStyle, portableTextStyle, svgRootSize } from "../src/index";
import vectors2 from "../../protocol/vectors/portable-semantic.v2.json";
import { flushSync } from "react-dom";
import { TEST_CATALOG, TEST_COMPONENTS, frame, mount, recorder, tree } from "./helpers";

// portable-primitives/1 on the web. The expected CSS below is HAND-DERIVED from the ruling
// (SPEC section 15, item 9) and the mapping stated at the top of src/portable.ts: it was
// written before the code was run. jsdom has no layout: these are the declared values a
// browser lays out from, not measured boxes.
let prepared: Prepared;
beforeAll(async () => {
  prepared = await prepare();
});

describe("the unit mapping (hand-derived)", () => {
  it("a div with nothing declared is a border-box column that stretches its items and neither grows nor shrinks", () => {
    expect(portableBoxStyle({}, false)).toEqual({
      flex: "0 0 auto", minWidth: 0, minHeight: 0, boxSizing: "border-box", margin: 0,
      display: "flex", flexDirection: "column", flexWrap: "nowrap", alignItems: "stretch", justifyContent: "flex-start", gap: "0px",
      paddingTop: "0px", paddingRight: "0px", paddingBottom: "0px", paddingLeft: "0px",
      borderStyle: "solid", borderWidth: "0px", opacity: 1,
    });
  });
  it("box lengths are px; a side's padding wins over the shorthand; start / end are flex-start / flex-end", () => {
    const css = portableBoxStyle({ flexDirection: "row", alignItems: "end", justifyContent: "space-between", gap: 8, width: 200, minHeight: 10, maxWidth: 300, padding: 4, paddingLeft: 12, borderWidth: 2, borderColor: "#000000ff", borderRadius: 6, backgroundColor: "#ffffffff", opacity: 0.5 }, false);
    expect(css).toMatchObject({
      flexDirection: "row", alignItems: "flex-end", justifyContent: "space-between", gap: "8px", width: "200px", minHeight: "10px", maxWidth: "300px",
      paddingTop: "4px", paddingRight: "4px", paddingBottom: "4px", paddingLeft: "12px",
      borderWidth: "2px", borderColor: "#000000ff", borderRadius: "6px", backgroundColor: "#ffffffff", opacity: 0.5,
    });
    // No property the contract does not have.
    for (const never of ["flexGrow", "flexShrink", "flexBasis", "alignSelf", "marginTop", "overflow", "position"]) expect(css).not.toHaveProperty(never);
  });
  it("fontSize and lineHeight are px: the line height is absolute, not a multiplier", () => {
    expect(portableTextStyle({ fontSize: 14, lineHeight: 20, fontWeight: 700, fontStyle: "italic", textDecoration: "underline", textAlign: "end", color: "currentColor" })).toEqual({
      fontSize: "14px", lineHeight: "20px", fontWeight: 700, fontStyle: "italic", textDecorationLine: "underline", textAlign: "end", color: "currentColor",
    });
    // The text mapping has no box property at all.
    expect(portableTextStyle({ width: 10, backgroundColor: "#ffffffff", opacity: 0.5 })).toEqual({});
  });
  it("portable-primitives/2, a span: the text styles and its own opacity, nothing of a box; no opacity unless it gives one", () => {
    expect(portableSpanStyle({ width: 10, backgroundColor: "#ffffffff", opacity: 0.5, fontSize: 12 })).toEqual({ opacity: 0.5, fontSize: "12px" });
    expect(portableSpanStyle({ opacity: 0 })).toEqual({ opacity: 0 });
    expect(portableSpanStyle({ color: "currentColor" })).toEqual({ color: "currentColor" });
  });
  it("hidden and display none are the same: no box", () => {
    expect(portableBoxStyle({}, true).display).toBe("none");
    expect(portableBoxStyle({ display: "none" }, false).display).toBe("none");
  });
  it("the size of an svg root: 300 x 150, or the missing side from the viewBox's ratio", () => {
    expect(svgRootSize({})).toEqual({ width: 300, height: 150 });
    expect(svgRootSize({ viewBox: "0 0 10 10" })).toEqual({ width: 300, height: 150 });
    expect(svgRootSize({ width: 120, viewBox: "0 0 24 12" })).toEqual({ width: 120, height: 60 });
    expect(svgRootSize({ height: 60, viewBox: "0 0 24 12" })).toEqual({ width: 120, height: 60 });
    expect(svgRootSize({ width: 120 })).toEqual({ width: 120, height: 150 });
    expect(svgRootSize({ height: 60 })).toEqual({ width: 300, height: 60 });
    expect(svgRootSize({ width: 2000, height: 20, viewBox: "0 0 10 10" })).toEqual({ width: 2000, height: 20 });
  });
});

describe("portable primitives in the DOM", () => {
  const SOURCE = `export default function A() {
  const [n, setN] = useState(0);
  return (
    <div id="box" ariaLabel="a box" style={{ flexDirection: "row", gap: 8, padding: 4, paddingLeft: 12, fontSize: 14, lineHeight: 20, width: "100%", margin: 8 }} onClick={() => setN(n + 1)}>
      count {n}
      <span style={{ fontWeight: "bold" }}>bold</span><span style={{ fontStyle: "italic" }}>italic</span>
      tail
      <div hidden={true}>gone</div>
      <Button onClick={() => setN(n + 100)}>component</Button>
      <svg width={120} viewBox="0 0 24 12" ariaLabel="A mark">
        <linearGradient id="g"><stop offset={0} stopColor="#f00" /><stop offset="100%" stopColor="white" /></linearGradient>
        <rect x={-1} y={0} width={24} height={12} rx={2} fill="url(#g)" />
        <circle cx={5} cy={5} r={3} onClick={() => setN(n + 10)} />
      </svg>
    </div>
  );
}
`;
  it("layout values, text items, the item boxes, the drawing's explicit size, and a click that a key can make", () => {
    const seen = recorder();
    const m = mount(<SproutSurface engine={prepared} surfaceId="s" catalog={TEST_CATALOG} components={TEST_COMPONENTS} source={SOURCE} onDiagnostics={seen.onDiagnostics} />);
    const box = tree(m.container).firstElementChild as HTMLElement;
    expect(box.tagName).toBe("DIV");
    expect(box.getAttribute("aria-label")).toBe("a box");
    expect(box.id).toMatch(/box$/);
    // The ruled row: no wrap, no shrink, stretch, start; px lengths; the side wins.
    expect([box.style.display, box.style.flexDirection, box.style.flexWrap, box.style.alignItems, box.style.justifyContent]).toEqual(["flex", "row", "nowrap", "stretch", "flex-start"]);
    expect([box.style.flexGrow, box.style.flexShrink, box.style.boxSizing]).toEqual(["0", "0", "border-box"]);
    expect([box.style.gap, box.style.paddingTop, box.style.paddingLeft, box.style.fontSize, box.style.lineHeight]).toEqual(["8px", "4px", "12px", "14px", "20px"]);
    // "100%" is not a length and margin is not in the contract: both dropped, one by one.
    expect(box.style.width).toBe("");
    expect(box.style.marginTop).toBe("0px");
    expect(seen.codes("source").filter((c) => c === "PROP_DROPPED")).toHaveLength(2);
    // Items, in order (DECISIONS-step5 item 3): ONE text item for the whole run of strings
    // and spans ("count ", "0", two spans, "tail"), then the hidden div, the wrapped
    // component, the svg. The spans are inline runs inside the flow, not items of the row.
    const items = [...box.children] as HTMLElement[];
    expect(items.map((item) => (item.hasAttribute("data-sprout-text") ? "text" : item.hasAttribute("data-sprout-item") ? "item" : item.tagName.toLowerCase()))).toEqual(["text", "div", "item", "svg"]);
    expect(items[0]!.textContent).toBe("count 0bolditalictail");
    expect(items[0]!.style.display).toBe("block");
    expect([items[0]!.style.flexGrow, items[0]!.style.flexShrink]).toEqual(["0", "0"]);
    // The flow's own children: text nodes and the two spans, in source order; no box between them.
    expect([...items[0]!.childNodes].map((part) => (part.nodeType === 3 ? `#${part.textContent}` : (part as HTMLElement).tagName))).toEqual(["#count ", "#0", "SPAN", "SPAN", "#tail"]);
    expect([...items[0]!.children].map((span) => [span.tagName, (span as HTMLElement).style.display, span.textContent])).toEqual([["SPAN", "inline", "bold"], ["SPAN", "inline", "italic"]]);
    expect((items[0]!.children[0] as HTMLElement).style.fontWeight).toBe("700");
    expect(box.querySelectorAll("[data-sprout-text] [data-sprout-text], [data-sprout-text] [data-sprout-item]")).toHaveLength(0);
    expect(items[1]!.style.display).toBe("none");
    expect([items[2]!.style.flexGrow, items[2]!.style.flexShrink]).toEqual(["0", "0"]);
    // The drawing: 120 wide, so 60 high by the viewBox's ratio; the text colour fills by default.
    const svg = items[3]!;
    expect([svg.getAttribute("width"), svg.getAttribute("height"), svg.getAttribute("viewBox"), svg.getAttribute("role"), svg.getAttribute("aria-label"), svg.getAttribute("fill")]).toEqual(["120", "60", "0 0 24 12", "img", "A mark", "currentColor"]);
    const gradient = svg.querySelector("linearGradient")!;
    expect(svg.querySelector("rect")!.getAttribute("fill")).toBe(`url(#${gradient.id})`);
    expect([...svg.querySelectorAll("stop")].map((stop) => [stop.getAttribute("offset"), stop.getAttribute("stop-color")])).toEqual([["0", "#ff0000ff"], ["1", "#ffffffff"]]);
    // A click has a keyboard way in: role, tab stop, Enter and Space.
    expect([box.getAttribute("role"), box.getAttribute("tabindex")]).toEqual(["button", "0"]);
    box.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    expect(tree(m.container).firstElementChild!.children[0]!.textContent).toBe("count 1bolditalictail");
    (tree(m.container).firstElementChild as HTMLElement).dispatchEvent(new KeyboardEvent("keydown", { key: " ", bubbles: true }));
    expect(tree(m.container).firstElementChild!.children[0]!.textContent).toBe("count 2bolditalictail");
    const circle = tree(m.container).querySelector("circle")!;
    expect([circle.getAttribute("role"), circle.getAttribute("tabindex")]).toEqual(["button", "0"]);
    // Enter on the circle activates the circle only (the key does not also activate the box): +10.
    circle.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    expect(tree(m.container).firstElementChild!.children[0]!.textContent).toBe("count 12bolditalictail");
    m.unmount();
  });
});

// portable-primitives/2: a span's opacity is GROUP opacity. On the web that is the CSS
// `opacity` property on the span element itself (the browser composites the element's
// content as one group): never a changed colour. The programs below are the frames of
// vectors/portable-semantic.v2.json written as JSX; what each span must carry is read
// from the vector's hand-derived `groupOpacity` (a span not listed there has no layer).
describe("portable-primitives/2: a span's opacity is CSS opacity on the span element", () => {
  const LONG = "one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen";
  const PROGRAMS: Record<string, string> = {
    "nested spans: 0.5 inside 0.5, each kept as given": `<div><span style={{ opacity: 0.5 }}>outer <span style={{ opacity: 0.5 }}>inner</span></span></div>`,
    "a colour with its own alpha inside an opacity span: the alpha stays the colour's": `<div><span style={{ opacity: 0.5, color: "#11223380" }}>a<span style={{ color: "#ff000040" }}>b</span></span></div>`,
    "a span that wraps over several lines, with lines that overlap: one layer, the layout unchanged": `<div style={{ width: 80, fontSize: 20, lineHeight: 20 }}><span style={{ opacity: 0.4 }}>${LONG}</span></div>`,
    "decorations under opacity: underline and line-through belong to the span's layer": `<div><span style={{ opacity: 0.5, textDecoration: "underline", color: "#000" }}>under</span><span style={{ opacity: 0.5, textDecoration: "line-through", color: "#000000ff" }}>through</span></div>`,
    "opacity 0 is not hidden: the span keeps its place, its label and its click": `<div><span ariaLabel="Reveal" style={{ opacity: 0 }} onClick={() => setN(n + 1)}>secret</span><span style={{ opacity: 1 }}>plain</span><span>{n}</span></div>`,
    "out of range or not a number: dropped, never clamped": `<div><span style={{ opacity: 1.5, fontSize: 12 }}>a</span><span style={{ opacity: -0.1 }}>b</span><span style={{ opacity: "0.5" }}>c</span><span style={{ opacity: true }}>d</span><span style={{ opacity: null }}>e</span></div>`,
    "still nothing of a box on a span; a div's opacity is what it was in /1": `<div style={{ opacity: 0.5 }}><span style={{ opacity: 0.5, backgroundColor: "#fff", width: 40 }}>x</span></div>`,
  };
  const program = (jsx: string) => `export default function A() {\n  const [n, setN] = useState(0);\n  return ${jsx};\n}\n`;
  /** The opacities of the vector's spans in tree order ("" for a span without a layer). */
  const expected = (name: string): string[] => {
    const step = vectors2.frames.find((c) => c.name === name)!.steps[0]!;
    const layers = step.expect.groupOpacity as Record<string, number>;
    const found: string[] = [];
    const walk = (list: readonly unknown[]): void => {
      for (const item of list) {
        if (typeof item !== "object" || item === null) continue;
        const node = item as { i: string; t: string; c: unknown[] };
        if (node.t === "span") found.push(Object.hasOwn(layers, node.i) ? String(layers[node.i]) : "");
        walk(node.c);
      }
    };
    walk(step.expect.tree);
    return found;
  };
  const spansOf = (container: HTMLElement) => [...tree(container).querySelectorAll<HTMLElement>("span")];
  const surface = (source: string, version: "portable-primitives/1" | "portable-primitives/2" | undefined, seen = recorder()) =>
    mount(<SproutSurface engine={prepared} surfaceId="s" catalog={TEST_CATALOG} components={TEST_COMPONENTS} source={source} onDiagnostics={seen.onDiagnostics} {...(version ? { primitivesVersion: version } : {})} />);

  it("this renderer draws /1 and /2, and says so", () => {
    expect(RENDERER_PRIMITIVES_VERSIONS).toEqual(["portable-primitives/1", "portable-primitives/2"]);
    expect(Object.keys(PROGRAMS)).toEqual(vectors2.frames.map((c) => c.name));
  });

  it.each(Object.keys(PROGRAMS))("%s", (name) => {
    const m = surface(program(PROGRAMS[name]!), "portable-primitives/2");
    expect(frame(m.container).getAttribute("data-sprout-primitives")).toBe("portable-primitives/2");
    const spans = spansOf(m.container).slice(0, expected(name).length);
    expect(spans.map((span) => span.style.opacity)).toEqual(expected(name));
    // Nothing else stands in for it: the span is still an inline run, visible to events and assistive technology.
    for (const span of spans) {
      expect(span.style.display).toBe("inline");
      expect([span.style.visibility, span.style.pointerEvents, span.style.filter, span.getAttribute("aria-hidden"), span.hidden]).toEqual(["", "", "", null, false]);
    }
    m.unmount();
  });

  it("nested: each span element has its own opacity (layers in layers), neither carries the product", () => {
    const m = surface(program(PROGRAMS["nested spans: 0.5 inside 0.5, each kept as given"]!), "portable-primitives/2");
    const [outer, inner] = spansOf(m.container);
    expect(inner!.parentElement).toBe(outer);
    expect([outer!.style.opacity, inner!.style.opacity]).toEqual(["0.5", "0.5"]);
    expect([outer!.style.color, inner!.style.color]).toEqual(["", ""]);
    m.unmount();
  });

  it("a colour's alpha is the colour's: it is written as the program gave it, beside the opacity, and not multiplied", () => {
    const m = surface(program(PROGRAMS["a colour with its own alpha inside an opacity span: the alpha stays the colour's"]!), "portable-primitives/2");
    const [outer, inner] = spansOf(m.container);
    expect(outer!.style.opacity).toBe("0.5");
    // #11223380 = rgba(17, 34, 51, 0.5): alpha 128 / 255 as jsdom writes it, not 0.25.
    expect(outer!.style.color.replace(/\s/g, "")).toMatch(/^(#11223380|rgba\(17,34,51,0\.50?\d*\))$/);
    expect(inner!.style.opacity).toBe("");
    expect(inner!.style.color.replace(/\s/g, "")).toMatch(/^(#ff000040|rgba\(255,0,0,0\.25\d*\))$/);
    m.unmount();
  });

  it("a decoration is the same element's: text-decoration-line and opacity on one span, no extra element for the line", () => {
    const m = surface(program(PROGRAMS["decorations under opacity: underline and line-through belong to the span's layer"]!), "portable-primitives/2");
    const spans = spansOf(m.container);
    expect(spans.map((span) => [span.style.textDecorationLine, span.style.opacity, span.children.length, span.textContent])).toEqual([["underline", "0.5", 0, "under"], ["line-through", "0.5", 0, "through"]]);
    m.unmount();
  });

  it("a span over several lines is ONE element (one group) and the div's layout values are untouched", () => {
    const m = surface(program(PROGRAMS["a span that wraps over several lines, with lines that overlap: one layer, the layout unchanged"]!), "portable-primitives/2");
    const without = surface(program(`<div style={{ width: 80, fontSize: 20, lineHeight: 20 }}><span>${LONG}</span></div>`), "portable-primitives/2");
    const [span] = spansOf(m.container);
    expect(spansOf(m.container)).toHaveLength(1);
    expect(span!.textContent).toBe(LONG);
    const css = (container: HTMLElement) => {
      const box = tree(container).firstElementChild as HTMLElement;
      const item = box.firstElementChild as HTMLElement;
      const run = item.firstElementChild as HTMLElement;
      return [box.style.cssText, item.style.cssText, run.style.cssText.replace(/\s*opacity:[^;]*;?/, "").trim()];
    };
    // The same declarations with and without the opacity: nothing of the layout depends on it.
    expect(css(m.container)).toEqual(css(without.container));
    m.unmount();
    without.unmount();
  });

  it("opacity 0: still there, still labelled, still clickable (by pointer and by key)", () => {
    const m = surface(program(PROGRAMS["opacity 0 is not hidden: the span keeps its place, its label and its click"]!), "portable-primitives/2");
    const [secret, , count] = spansOf(m.container);
    expect([secret!.style.opacity, secret!.style.display, secret!.getAttribute("aria-label"), secret!.textContent]).toEqual(["0", "inline", "Reveal", "secret"]);
    expect([secret!.getAttribute("role"), secret!.tabIndex]).toEqual(["button", 0]);
    flushSync(() => secret!.click());
    expect(spansOf(m.container)[2]!.textContent).toBe("1");
    expect(count).toBeDefined();
    m.unmount();
  });

  it("out of range: no opacity on the element at all (not 1 by a clamp, not 0), 5 PROP_DROPPED", () => {
    const seen = recorder();
    const m = surface(program(PROGRAMS["out of range or not a number: dropped, never clamped"]!), "portable-primitives/2", seen);
    expect(spansOf(m.container).map((span) => span.style.opacity)).toEqual(["", "", "", "", ""]);
    expect(spansOf(m.container)[0]!.style.fontSize).toBe("12px");
    expect(seen.codes("source").filter((c) => c === "PROP_DROPPED")).toHaveLength(5);
    m.unmount();
  });

  it("under /1 (the default, and named) the same programs draw no span opacity and say PROP_DROPPED: /1 draws what it always drew", () => {
    for (const version of [undefined, "portable-primitives/1"] as const) {
      const seen = recorder();
      const m = surface(program(PROGRAMS["nested spans: 0.5 inside 0.5, each kept as given"]!), version, seen);
      expect(frame(m.container).getAttribute("data-sprout-primitives")).toBe("portable-primitives/1");
      expect(spansOf(m.container).map((span) => span.style.opacity)).toEqual(["", ""]);
      expect(seen.codes("source").filter((c) => c === "PROP_DROPPED")).toHaveLength(2);
      m.unmount();
    }
  });

  it("a version nobody here knows is refused out loud: nothing is drawn under that name", () => {
    const seen = recorder();
    const m = mount(<SproutSurface engine={prepared} surfaceId="s" catalog={TEST_CATALOG} components={TEST_COMPONENTS} source={program(`<div><span style={{ opacity: 0.5 }}>x</span></div>`)} onDiagnostics={seen.onDiagnostics} primitivesVersion={"portable-primitives/3" as never} />);
    expect(frame(m.container).getAttribute("data-sprout-status")).toBe("final-invalid");
    expect(spansOf(m.container)).toHaveLength(0);
    expect(seen.diagnostics).toMatchObject([{ code: "UNSUPPORTED_CAPABILITY", message: expect.stringContaining("portable-primitives/3") }]);
    expect(tree(m.container)?.textContent ?? "").not.toContain("x");
    m.unmount();
  });
});
