import { beforeAll, describe, expect, it } from "vitest";
import { prepare } from "@genui/session";
import type { Prepared } from "@genui/session";
import { SproutSurface, portableBoxStyle, portableTextStyle, svgRootSize } from "../src/index";
import { TEST_CATALOG, TEST_COMPONENTS, mount, recorder, tree } from "./helpers";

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
    // A span's mapping has no box property at all.
    expect(portableTextStyle({ width: 10, backgroundColor: "#ffffffff", opacity: 0.5 })).toEqual({});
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
