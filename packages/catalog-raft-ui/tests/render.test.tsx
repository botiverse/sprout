import { beforeAll, describe, expect, it } from "vitest";
import type { ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import type { Diagnostic, VNode } from "@genui/protocol";
import { prepare } from "@genui/session";
import type { Prepared } from "@genui/session";
import { SproutSurface } from "@genui/renderer-react";
import { ReadOnlyTree, SproutTree } from "@genui/renderer-react/tree";
import { DASHBOARD_SOURCE, FORM_SOURCE } from "../../../test-fixtures/genuiExamples";
import { RAFT_UI_CATALOG, RAFT_UI_RENDERERS } from "../src/index";

let prepared: Prepared;
beforeAll(async () => {
  prepared = await prepare();
});

function mount(ui: ReactNode) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  flushSync(() => root.render(ui));
  return {
    container,
    /** Render again (new props), synchronously. */
    render: (next: ReactNode) => flushSync(() => root.render(next)),
    unmount() {
      flushSync(() => root.unmount());
      container.remove();
    },
  };
}
function surface(source: string, more: { profile?: "portable/1" | "web-open/1"; onOpenLink?: (url: string) => void } = {}) {
  const diagnostics: Diagnostic[] = [];
  const m = mount(
    <SproutSurface
      engine={prepared}
      surfaceId="s"
      catalog={RAFT_UI_CATALOG}
      components={RAFT_UI_RENDERERS}
      profile={more.profile}
      source={source}
      // A test page has no source authority: the surface numbers the revisions itself.
      sourceRevision="local"
      host={{ openLink: (url) => more.onOpenLink?.(url) }}
      onDiagnostics={(list) => void diagnostics.push(...list)}
    />,
  );
  const tree = m.container.querySelector<HTMLElement>("[data-sprout-tree]")!;
  return { ...m, tree, diagnostics, status: () => m.container.querySelector("[data-sprout-frame]")!.getAttribute("data-sprout-status") };
}
const typeInto = (field: HTMLInputElement, value: string) => {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, value);
  field.dispatchEvent(new Event("input", { bubbles: true }));
};

describe("raft-ui components through the renderer", () => {
  it("Button: valid props reach raft-ui, invalid ones are dropped, a click is dispatched synchronously", () => {
    const s = surface(`export default function A() {
  const [n, setN] = useState(0);
  return <Stack gap="sm"><Button variant="primary" size="lg" className="evil" style={{ position: "fixed" }} bogus="x" onClick={() => setN(n + 1)}>n {n}</Button><Button variant="nope" disabled>off</Button></Stack>;
}
`);
    expect(s.status()).toBe("ready");
    const [first, second] = [...s.tree.querySelectorAll("button")];
    expect(first!.textContent).toBe("n 0");
    expect(first!.className).not.toContain("evil");
    expect(first!.style.position).toBe("");
    expect(first!.hasAttribute("bogus")).toBe(false);
    expect(second!.disabled).toBe(true);
    // variant="nope" is not in the enum: dropped, the default variant is drawn.
    expect(s.diagnostics.filter((d) => d.code === "PROP_DROPPED").map((d) => /prop "(\w+)"/.exec(d.message)![1]).sort()).toEqual(["bogus", "className", "style", "variant"]);
    first!.click();
    expect(first!.textContent).toBe("n 1");
    // The layout primitive is a flex column with the gap of the fixed map, by inline style.
    const stack = s.tree.firstElementChild as HTMLElement;
    expect(stack.style.display).toBe("flex");
    expect(stack.style.flexDirection).toBe("column");
    expect(stack.style.gap).toBe("8px");
    s.unmount();
  });

  it("Input: labelled, controlled by the guest, and under the input-method rule", () => {
    const s = surface(`export default function A() {
  const [v, setV] = useState("");
  return <Stack><Input label="Name" placeholder="you" value={v} onChange={(e) => setV(e.target.value.slice(0, 5))} /><Text>[{v}]</Text></Stack>;
}
`);
    const field = s.tree.querySelector("input")!;
    const label = s.tree.querySelector("label")!;
    expect(label.textContent).toBe("Name");
    expect(label.getAttribute("for")).toBe(field.id);
    expect(field.placeholder).toBe("you");
    typeInto(field, "abcdefgh");
    // The guest cut it to five characters: the field shows the guest's value.
    expect(field.value).toBe("abcde");
    expect(s.tree.querySelector("span")!.textContent).toBe("[abcde]");
    field.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
    typeInto(field, "abにほ");
    expect(field.value).toBe("abにほ");
    expect(s.tree.querySelector("span")!.textContent).toBe("[abcde]");
    typeInto(field, "ab日本");
    field.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data: "日本" }));
    expect(s.tree.querySelector("span")!.textContent).toBe("[ab日本]");
    expect(field.value).toBe("ab日本");
    s.unmount();
  });

  it("Input: a text over 4000 characters is not sent and not cut; the field keeps it and says so in place", () => {
    const s = surface(`export default function A() {
  const [v, setV] = useState("");
  return <Stack><Input label="Name" value={v} onChange={(e) => setV(e.target.value)} /><Text>[{v.length}]</Text></Stack>;
}
`);
    const field = s.tree.querySelector("input")!;
    typeInto(field, "a".repeat(4000));
    expect(s.tree.querySelector("span")!.textContent).toBe("[4000]");
    expect(s.tree.querySelector("[data-sprout-field-note]")).toBe(null);
    const long = "b".repeat(4001);
    typeInto(field, long);
    expect(s.diagnostics.map((d) => d.code)).toEqual(["INVALID_EVENT"]);
    expect(s.tree.querySelector("span")!.textContent).toBe("[4000]");
    expect(s.tree.querySelector("input")!.value).toBe(long);
    expect(s.tree.querySelector("[data-sprout-field-note]")!.textContent).toContain("over the limit of 4000 characters");
    // Marked for assistive technology and for raft-ui's own invalid look (seen missing in
    // Chromium: raft-ui's Input writes aria-invalid from data-invalid and drops one passed in).
    expect(s.tree.querySelector("input")!.getAttribute("aria-invalid")).toBe("true");
    expect(s.tree.querySelector("input")!.hasAttribute("data-sprout-unsent")).toBe(true);
    // Shorter again: sent, and the note goes.
    typeInto(s.tree.querySelector("input")!, "ok");
    expect(s.tree.querySelector("span")!.textContent).toBe("[2]");
    expect(s.tree.querySelector("[data-sprout-field-note]")).toBe(null);
    expect(s.tree.querySelector("input")!.hasAttribute("aria-invalid")).toBe(false);
    s.unmount();
  });

  it("Checkbox, Switch and Tabs: their change events carry plain values", () => {
    const s = surface(`export default function A() {
  const [done, setDone] = useState(false);
  const [on, setOn] = useState(false);
  const [tab, setTab] = useState("a");
  return (
    <Stack>
      <Checkbox label="done" checked={done} onCheckedChange={(c) => setDone(c)} />
      <Switch label="on" checked={on} onCheckedChange={(c) => setOn(c)} />
      <Tabs value={tab} onValueChange={(v) => setTab(v)}>
        <TabsList><TabsTab value="a">A</TabsTab><TabsTab value="b">B</TabsTab></TabsList>
        <TabsPanel value="a">panel a</TabsPanel>
        <TabsPanel value="b">panel b</TabsPanel>
      </Tabs>
      <Text>{String(done)} {String(on)} {tab}</Text>
    </Stack>
  );
}
`);
    expect(s.status()).toBe("ready");
    const state = () => [...s.tree.querySelectorAll("span")].at(-1)!.textContent;
    expect(state()).toBe("false false a");
    s.tree.querySelector<HTMLElement>("[role=checkbox]")!.click();
    expect(state()).toBe("true false a");
    s.tree.querySelector<HTMLElement>("[role=switch]")!.click();
    expect(state()).toBe("true true a");
    expect(s.tree.querySelectorAll("[role=tab]")).toHaveLength(2);
    expect(s.tree.textContent).toContain("panel a");
    s.unmount();
  });

  it("Link: the URL goes to the host, a URL that is not http(s) never becomes an href", () => {
    const opened: string[] = [];
    const s = surface(`export default function A() { return <Stack><Link href="https://example.com/docs">docs</Link><Link href="javascript:alert(1)">bad</Link></Stack>; }`, { onOpenLink: (url) => void opened.push(url) });
    const [docs] = [...s.tree.querySelectorAll("a")];
    expect(docs!.getAttribute("href")).toBe("https://example.com/docs");
    const event = new MouseEvent("click", { bubbles: true, cancelable: true });
    docs!.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true);
    expect(opened).toEqual(["https://example.com/docs"]);
    expect(s.tree.innerHTML).not.toContain("javascript:");
    expect(s.diagnostics.map((d) => d.code)).toContain("PROP_DROPPED");
    s.unmount();
  });

  it("Link in a preview (no source revision): never an href or a target in the document, activation reaches nothing; published, it opens through the gate once", () => {
    const opened: string[] = [];
    const diagnostics: Diagnostic[] = [];
    const source = `export default function A() { return <Stack><Link href="https://example.com/docs">docs</Link><Link>plain</Link></Stack>; }`;
    const ui = (revision?: number) => (
      <SproutSurface engine={prepared} surfaceId="s" catalog={RAFT_UI_CATALOG} components={RAFT_UI_RENDERERS} source={source} {...(revision === undefined ? {} : { sourceRevision: revision })} host={{ openLink: (url) => void opened.push(url) }} onDiagnostics={(list) => void diagnostics.push(...list)} />
    );
    // Watched from before the first render: an anchor that had an address for a moment
    // (drawn with one and stripped) leaves an attribute record; one that never had one leaves none.
    const seen: string[] = [];
    const scan = (records: MutationRecord[]) => {
      for (const record of records) {
        if (record.type === "attributes") {
          if ((record.target as Element).tagName === "A" && ["href", "target", "xlink:href"].includes(record.attributeName ?? "")) seen.push(`${record.attributeName} changed`);
          continue;
        }
        for (const node of record.addedNodes) {
          if (!(node instanceof Element)) continue;
          for (const a of [node, ...node.querySelectorAll("a")]) if (a.tagName === "A" && (a.hasAttribute("href") || a.hasAttribute("target"))) seen.push(a.outerHTML);
        }
      }
    };
    const observer = new MutationObserver(scan);
    observer.observe(document.body, { subtree: true, childList: true, attributes: true });
    const m = mount(ui());
    const docs = () => m.container.querySelector<HTMLAnchorElement>("a[data-slot='markdown-link']")!;
    // The look is raft-ui's link, the address is nowhere.
    expect(docs().textContent).toBe("docs");
    expect(docs().className).not.toBe("");
    const look = docs().className;
    expect([docs().hasAttribute("href"), docs().hasAttribute("target"), docs().hasAttribute("rel"), docs().hasAttribute("data-sprout-link-held")]).toEqual([false, false, false, true]);
    expect(m.container.innerHTML).not.toContain("example.com");
    scan(observer.takeRecords());
    expect(seen).toEqual([]);
    for (const event of [new MouseEvent("click", { bubbles: true, cancelable: true }), new MouseEvent("click", { bubbles: true, cancelable: true, ctrlKey: true }), new MouseEvent("auxclick", { bubbles: true, cancelable: true, button: 1 })]) {
      docs().dispatchEvent(event);
      expect(event.defaultPrevented).toBe(true);
    }
    expect(opened).toEqual([]);
    const refused = diagnostics.filter((d) => d.code === "UNSUPPORTED_CAPABILITY" && d.phase === "action");
    expect(refused).toHaveLength(3);
    expect(refused[0]!.message).toContain("is a preview without a source revision");
    scan(observer.takeRecords());
    expect(seen).toEqual([]);
    observer.disconnect();

    // Published as revision 4: the same link, now with its address, target and rel; one click, one call.
    m.render(ui(4));
    expect([docs().getAttribute("href"), docs().getAttribute("target"), docs().getAttribute("rel"), docs().hasAttribute("data-sprout-link-held")]).toEqual(["https://example.com/docs", "_blank", "noopener noreferrer", false]);
    expect(docs().className).toBe(look);
    const click = new MouseEvent("click", { bubbles: true, cancelable: true });
    docs().dispatchEvent(click);
    expect(click.defaultPrevented).toBe(true);
    expect(opened).toEqual(["https://example.com/docs"]);
    m.unmount();
  });

  it("Progress, Table, Badge, Avatar, Card, Separator render; a child given to a component without children is ignored", () => {
    const s = surface(`export default function A() {
  return (
    <Card>
      <CardHeader><CardTitle>Title</CardTitle><CardDescription>desc</CardDescription></CardHeader>
      <CardContent>
        <Progress value={150} max={100} label="Load" showValue />
        <Progress value={3} max={10} />
        <Table><TableHeader><TableRow><TableHead align="right">h</TableHead></TableRow></TableHeader><TableBody><TableRow><TableCell>c</TableCell></TableRow></TableBody></Table>
        <Row><Badge variant="success">ok</Badge><Avatar name="Ada Lovelace" /><Separator orientation="vertical">ignored</Separator></Row>
        <Grid columns={3}><Box clip width={99999} opacity={2}>b</Box><Heading level={9}>h</Heading></Grid>
      </CardContent>
      <CardFooter><Divider /></CardFooter>
    </Card>
  );
}
`);
    expect(s.status()).toBe("ready");
    const bars = [...s.tree.querySelectorAll<HTMLElement>("[role=progressbar]")];
    expect(bars).toHaveLength(2);
    expect(bars[0]!.getAttribute("aria-valuenow")).toBe("100");
    expect(bars[1]!.getAttribute("aria-label")).toBe("Progress");
    expect(s.tree.querySelector("table")!.textContent).toBe("hc");
    expect(s.tree.textContent).toContain("AL");
    expect(s.tree.textContent).not.toContain("ignored");
    // Step 5: a number outside the schema's range is dropped (never clamped) before it reaches the component.
    const box = [...s.tree.querySelectorAll<HTMLElement>("div")].find((d) => d.textContent === "b" && d.style.overflow === "hidden")!;
    expect(box.style.width).toBe("");
    expect(box.style.opacity).toBe("");
    expect(s.diagnostics.filter((d) => d.code === "PROP_DROPPED").map((d) => d.message)).toEqual(expect.arrayContaining(['<Box>: prop "width" was dropped', '<Box>: prop "opacity" was dropped']));
    // level 9 is outside 1..3: dropped, so the Heading has its default level (2).
    expect(s.tree.querySelector("h3")!.textContent).toBe("h");
    expect(s.tree.querySelector<HTMLElement>("[data-columns]")!.getAttribute("data-columns")).toBe("3");
    expect(s.tree.querySelector("[data-sprout-notice]")).toBeNull();
    s.unmount();
  });

  it("SVG: primitives by the renderer, the other elements by this catalog, ids prefixed, unlisted attributes dropped", () => {
    const s = surface(`export default function A() {
  const [n, setN] = useState(0);
  return (
    <svg viewBox="0 0 100 100" width={100}>
      <title>Chart {n}</title>
      <defs><radialGradient id="g"><stop offset="0" stopColor="red" /></radialGradient><clipPath id="c"><rect width={50} height={50} /></clipPath></defs>
      <ellipse cx={50} cy={50} rx={20} ry={10} fill="url(#g)" clipPath="url(#c)" onClick={() => setN(n + 1)} href="https://example.com" />
      <line x1={0} y1={0} x2={10} y2={10} stroke="black" />
      <rect width={5} height={5} fill="tomato" /><circle r={2} fill="black" />
      <polygon points="0,0 10,0 5,8" /><polyline points="0,0 1,1" />
      <text x={5} y={5}>a<tspan fontWeight="bold">b</tspan></text>
      <foreignObject><div>html</div></foreignObject>
      <image href="https://example.com/x.png" />
    </svg>
  );
}
`);
    expect(s.status()).toBe("ready");
    const svg = s.tree.querySelector("svg")!;
    expect(svg.getAttribute("aria-label")).toBe("Chart 0");
    expect([...svg.children].map((c) => c.tagName)).toEqual(["title", "defs", "ellipse", "line", "rect", "circle", "polygon", "polyline", "text"]);
    // Step 5: a primitive takes the ruled colours only ("tomato" is dropped, "black" is #000000ff);
    // a catalog element keeps its catalog's own schema (the line's stroke stays "black").
    expect(svg.querySelector("rect")!.hasAttribute("fill")).toBe(false);
    expect(svg.querySelector("circle")!.getAttribute("fill")).toBe("#000000ff");
    expect(svg.querySelector("line")!.getAttribute("stroke")).toBe("black");
    // A primitive <text> holds strings only: the catalog's tspan is left out of it.
    expect(svg.querySelector("text")!.textContent).toBe("a");
    const ellipse = svg.querySelector("ellipse")!;
    const gradient = svg.querySelector("radialGradient")!;
    expect(gradient.id).toMatch(/^gu.+-g$/);
    expect(ellipse.getAttribute("fill")).toBe(`url(#${gradient.id})`);
    expect(ellipse.getAttribute("clip-path")).toBe(`url(#${svg.querySelector("clipPath")!.id})`);
    expect(ellipse.hasAttribute("href")).toBe(false);
    ellipse.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    expect(svg.getAttribute("aria-label")).toBe("Chart 1");
    // Each frame reports them again (the source frame, then the click's).
    expect([...new Set(s.diagnostics.filter((d) => d.code === "UNSUPPORTED_CAPABILITY").map((d) => d.message))]).toEqual(["<tspan> is not supported inside <text>", "<foreignObject> is not supported here", "<image> is not supported here"]);
    s.unmount();
  });

  it("SVG <defs> linearGradient and radialGradient resolve on portable <path>/<circle>, while duplicate or non-gradient refs fail closed to none", () => {
    const s = surface(`export default function SvgDefsGradients() {
  return (
    <svg viewBox="0 0 260 120" width={260} height={120}>
      <defs>
        <linearGradient id="ringGrad" x1="0%" y1="0%" x2="100%" y2="100%">
          <stop offset="0%" stopColor="#2563eb" />
          <stop offset="100%" stopColor="#7c3aed" />
        </linearGradient>
        <radialGradient id="radGrad" cx="50%" cy="50%" r="50%">
          <stop offset={0} stopColor="#10b981" />
          <stop offset={1} stopColor="#047857" />
        </radialGradient>
        <clipPath id="clipOnly"><rect width={20} height={20} /></clipPath>
      </defs>
      <path d="M 70 15 A 45 45 0 1 0 70 105 A 45 45 0 1 0 70 15 Z M 70 38 A 22 22 0 1 1 70 82 A 22 22 0 1 1 70 38 Z" fill="url(#ringGrad)" fillRule="evenodd" />
      <circle cx={190} cy={60} r={24} fill="url(#radGrad)" />
      <rect x={4} y={4} width={10} height={10} fill="url(#clipOnly)" />
    </svg>
  );
}`);
    expect(s.status()).toBe("ready");
    const svg = s.tree.querySelector("svg")!;
    const lg = svg.querySelector("defs > linearGradient")!;
    const rg = svg.querySelector("defs > radialGradient")!;
    expect(lg.id).toMatch(/^gu.+-ringGrad$/);
    expect(rg.id).toMatch(/^gu.+-radGrad$/);
    expect(svg.querySelector("svg > path")!.getAttribute("fill")).toBe(`url(#${lg.id})`);
    expect(svg.querySelector("svg > circle")!.getAttribute("fill")).toBe(`url(#${rg.id})`);
    expect(svg.querySelector("svg > rect")!.getAttribute("fill")).toBe("none");
    expect(s.diagnostics.map((d) => d.code)).toEqual(["PROP_DROPPED"]);
    s.unmount();
  });

  it("the prototype's form and dashboard fixtures are drawn whole, under both profiles", () => {
    for (const profile of ["portable/1", "web-open/1"] as const) {
      for (const source of [FORM_SOURCE, DASHBOARD_SOURCE]) {
        const s = surface(source, { profile });
        expect(s.status()).toBe("ready");
        expect(s.tree.querySelector("[data-sprout-notice]")).toBeNull();
        expect(s.diagnostics.map((d) => d.code)).toEqual([]);
        expect(s.tree.textContent!.length).toBeGreaterThan(50);
        s.unmount();
      }
    }
  });

  it("renders RAFT_UI_RENDERERS under SproutTree and enforces ReadOnlyTree without QuickJS", () => {
    const tree: VNode[] = [
      {
        i: "/n:0",
        g: "c",
        t: "Stack",
        p: { gap: "sm" },
        e: {},
        c: [
          { i: "/n:0/0", g: "c", t: "Button", p: { variant: "outline" }, e: { click: { h: 0, e: 1 } }, c: ["Confirm"] },
          { i: "/n:0/1", g: "c", t: "Input", p: { label: "Note", value: "frozen" }, e: { change: { h: 1, e: 1 } }, c: [] },
          { i: "/n:0/2", g: "c", t: "Link", p: { href: "https://raft.build/docs" }, e: {}, c: ["Docs"] },
        ],
      },
    ];

    let clicks = 0;
    const live = mount(
      <SproutTree
        surfaceId="tier-a-card"
        tree={tree}
        components={RAFT_UI_RENDERERS}
        dispatch={() => {
          clicks += 1;
          return true;
        }}
      />,
    );
    const liveBtn = live.container.querySelector("button")!;
    expect(liveBtn.disabled).toBe(false);
    liveBtn.click();
    expect(clicks).toBe(1);
    live.unmount();

    const ro = mount(<ReadOnlyTree surfaceId="tier-a-frozen" tree={tree} components={RAFT_UI_RENDERERS} />);
    expect(ro.container.querySelector("button")!.disabled).toBe(true);
    expect(ro.container.querySelector("input")!.disabled).toBe(true);
    expect(ro.container.querySelector("a")!.hasAttribute("href")).toBe(false);
    expect(ro.container.querySelector("a")!.hasAttribute("data-sprout-link-held")).toBe(true);
    ro.unmount();
  });
});
