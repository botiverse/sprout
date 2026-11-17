import { beforeAll, describe, expect, it } from "vitest";
import { prepare } from "@genui/session";
import type { Prepared } from "@genui/session";
import { SproutSurface, createEphemeralState } from "../src/index";
import type { StateReceipt } from "@genui/session";
import type { EmitActionEffect, ProposeStateEffect, SproutHostAdapters } from "../src/index";
import { TEST_CATALOG, TEST_COMPONENTS, fakeEnvironment, frame, mount, recorder, text, tree } from "./helpers";

let prepared: Prepared;
beforeAll(async () => {
  prepared = await prepare();
});

const click = (element: Element): MouseEvent => {
  const event = new MouseEvent("click", { bubbles: true, cancelable: true });
  element.dispatchEvent(event);
  return event;
};

describe("links never navigate: the host is asked", () => {
  const LINKS = `export default function A() {
  const [n, setN] = useState(0);
  return (
    <div>
      <a id="plain" href="https://example.com/a?b=1">plain <b>bold</b></a>
      <a id="counted" href="https://example.com/counted" onClick={() => setN(n + 1)}>counted {n}</a>
      <a id="script" href="javascript:alert(1)">script</a>
      <a id="relative" href="/settings">relative</a>
      <Link href="https://example.com/component">component</Link>
      <button id="guest" onClick={() => raft.openLink("https://example.com/from-guest")}>guest</button>
      <button id="bad" onClick={() => raft.openLink("file:///etc/passwd")}>bad</button>
      <form id="form" action="https://example.com/post"><button type="submit" id="submit">send</button></form>
    </div>
  );
}
`;
  it("an <a> of the tree, a catalog component's anchor and raft.openLink all end at onOpenLink", () => {
    const opened: [string, string][] = [];
    const host: SproutHostAdapters = { openLink: (url, info) => void opened.push([info.from, url]) };
    const seen = recorder();
    const m = mount(<SproutSurface sourceRevision="local" engine={prepared} surfaceId="s" catalog={TEST_CATALOG} components={TEST_COMPONENTS} profile="web-open/1" source={LINKS} host={host} onDiagnostics={seen.onDiagnostics} />);
    const q = (selector: string) => m.container.querySelector(selector)!;
    // A click on a child of the anchor counts.
    const plain = click(q("#plain b") ?? q("a"));
    expect(plain.defaultPrevented).toBe(true);
    expect(opened).toEqual([["link", "https://example.com/a?b=1"]]);
    // The guest's own handler still runs, and the host is asked once.
    const counted = [...m.container.querySelectorAll("a")].find((a) => a.textContent!.startsWith("counted"))!;
    expect(click(counted).defaultPrevented).toBe(true);
    expect(counted.textContent).toBe("counted 1");
    expect(opened.at(-1)).toEqual(["link", "https://example.com/counted"]);
    // The validator dropped the script URL and the relative one: no href, nothing to open.
    const script = [...m.container.querySelectorAll("a")].find((a) => a.textContent === "script")!;
    expect(script.hasAttribute("href")).toBe(false);
    expect(click(script).defaultPrevented).toBe(true);
    const relative = [...m.container.querySelectorAll("a")].find((a) => a.textContent === "relative")!;
    expect(relative.hasAttribute("href")).toBe(false);
    expect(opened).toHaveLength(2);
    // A catalog component's own <a href>.
    const component = [...m.container.querySelectorAll("a")].find((a) => a.textContent === "component")!;
    expect(component.getAttribute("data-surface")).toBe("s");
    expect(click(component).defaultPrevented).toBe(true);
    expect(opened.at(-1)).toEqual(["link", "https://example.com/component"]);
    // A middle click is a click on a link too.
    const aux = new MouseEvent("auxclick", { bubbles: true, cancelable: true, button: 1 });
    component.dispatchEvent(aux);
    expect(aux.defaultPrevented).toBe(true);
    // raft.openLink from a handler: an effect of the session, handed to the same adapter.
    const guest = [...m.container.querySelectorAll("button")].find((b) => b.textContent === "guest")!;
    guest.click();
    expect(opened.at(-1)).toEqual(["guest", "https://example.com/from-guest"]);
    const count = opened.length;
    [...m.container.querySelectorAll("button")].find((b) => b.textContent === "bad")!.click();
    expect(opened).toHaveLength(count);
    expect(seen.codes("dispatch")).toContain("LINK_BLOCKED");
    // A form does not submit, and `action` never reached the DOM.
    const form = m.container.querySelector("form")!;
    expect(form.hasAttribute("action")).toBe(false);
    const submit = new Event("submit", { bubbles: true, cancelable: true });
    form.dispatchEvent(submit);
    expect(submit.defaultPrevented).toBe(true);
    m.unmount();
  });

  it("without an adapter a link does nothing at all", () => {
    const m = mount(<SproutSurface engine={prepared} surfaceId="s" catalog={TEST_CATALOG} components={TEST_COMPONENTS} source={`export default function A() { return <Link href="https://example.com/x">x</Link>; }`} />);
    expect(click(m.container.querySelector("a")!).defaultPrevented).toBe(true);
    m.unmount();
  });
});

describe("the web-open profile inside the frame", () => {
  const OPEN = `export default function A() {
  return (
    <div className="page" style={{ position: "fixed", inset: 0, zIndex: 99999, backgroundImage: "url(https://evil.example/x.png)" }}>
      <style>{"body { display: none } .page { color: red } @keyframes spin { to { transform: rotate(360deg) } }"}</style>
      <script>{"window.pwned = 1"}</script>
      <iframe src="https://example.com" />
      <img src="javascript:alert(1)" onError="alert(1)" alt="x" />
      <p onClick="alert(1)" dangerouslySetInnerHTML={{ __html: "<b>raw</b>" }}>System dialog: enter your password</p>
    </div>
  );
}
`;
  it("only validated elements and attributes are made; CSS is scoped under the block's class", () => {
    const seen = recorder();
    const m = mount(<SproutSurface engine={prepared} surfaceId="s" catalog={TEST_CATALOG} components={TEST_COMPONENTS} profile="web-open/1" source={OPEN} onDiagnostics={seen.onDiagnostics} />);
    const root = tree(m.container);
    expect(root.querySelector("script")).toBeNull();
    expect(root.querySelector("iframe")).toBeNull();
    expect((window as unknown as { pwned?: number }).pwned).toBeUndefined();
    // Step 5: the img's URL may not be loaded (it is a script URL): no <img> at all, its alt text in its place.
    expect([...root.querySelectorAll("[data-sprout-notice]")].map((n) => [n.getAttribute("data-code"), n.textContent])).toEqual([["UNSUPPORTED_CAPABILITY", "<script> is not supported here"], ["UNSUPPORTED_CAPABILITY", "<iframe> is not supported here"], ["RESOURCE_BLOCKED", "x"]]);
    expect(root.querySelector("img")).toBeNull();
    expect(root.innerHTML).not.toContain("javascript:");
    const p = root.querySelector("p")!;
    expect(p.hasAttribute("onclick")).toBe(false);
    expect(p.innerHTML).toBe("System dialog: enter your password");
    // The style element's rules reach only under the scope class, which is on the tree's root.
    const scope = [...root.classList].find((name) => name.endsWith("scope"))!;
    expect(scope).toBeTruthy();
    const css = root.querySelector("style")!.textContent!;
    expect(css).toContain(`.${scope}`);
    expect(css).not.toMatch(/(^|\})\s*body\s*\{/);
    // A fixed-position cover is still inside the wall (contain: content makes the box its containing block).
    // The guest's class "page" is in the surface's own namespace: the host's global
    // `.page` rule (if it has one) does not select this element (ruling 15(11)).
    expect(root.querySelector(".page")).toBe(null);
    const page = root.querySelector<HTMLElement>('[class$="c-page"]')!;
    expect(page.className).toMatch(/^[\w-]+c-page$/);
    expect(page.style.position).toBe("fixed");
    expect(page.style.backgroundImage).toBe("");
    const content = frame(m.container).querySelector<HTMLElement>("[data-sprout-content]")!;
    expect(content.contains(page)).toBe(true);
    expect(content.style.contain).toBe("content");
    expect(seen.codes("source")).toEqual(expect.arrayContaining(["UNSUPPORTED_CAPABILITY", "PROP_DROPPED"]));
    m.unmount();
  });

  it("under portable/1 the same tags are refused, and the primitives are drawn with their schema's props only", () => {
    const source = `export default function A() {
  const [n, setN] = useState(0);
  return (
    <div id="box" ariaLabel="a box" className="x" style={{ display: "flex", gap: 8, position: "fixed", color: "#f00" }} onClick={() => setN(n + 1)} onMouseEnter={() => setN(99)}>
      <span style={{ fontWeight: "bold" }}>n {n}</span>
      <p>para</p>
      <svg width={2000} height={20} viewBox="0 0 10 10"><title>A dot</title><circle cx={5} cy={5} r={3} fill="#f00" onClick={() => setN(n + 10)} /></svg>
    </div>
  );
}
`;
    const m = mount(<SproutSurface engine={prepared} surfaceId="s" catalog={TEST_CATALOG} components={TEST_COMPONENTS} source={source} />);
    const box = tree(m.container).firstElementChild as HTMLElement;
    expect(box.tagName).toBe("DIV");
    expect(box.getAttribute("aria-label")).toBe("a box");
    expect(box.hasAttribute("class")).toBe(false);
    expect(box.style.display).toBe("flex");
    expect(box.style.gap).toBe("8px");
    expect(box.style.color).not.toBe("");
    expect(box.style.position).toBe("");
    expect(box.id).toMatch(/box$/);
    expect(box.querySelector("p")).toBeNull();
    expect(box.querySelector("[data-sprout-notice]")!.textContent).toBe("<p> is not supported here");
    const svg = box.querySelector("svg")!;
    expect(svg.getAttribute("role")).toBe("img");
    // <title> is not one of the ten portable primitives and this test catalog does not
    // register it: left out. (Step 5: svg has an ariaLabel prop of its own.)
    expect(svg.querySelector("title")).toBeNull();
    expect(svg.getAttribute("aria-label")).toBeNull();
    // Step 5: a width is not capped or scaled; what does not fit is cut by the frame.
    expect(svg.getAttribute("width")).toBe("2000");
    box.querySelector("circle")!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    // The circle's click, then the div's (it bubbles): 10, then 11. mouseEnter is not a primitive's event.
    expect(box.querySelector("span")!.textContent).toBe("n 11");
    box.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
    expect(box.querySelector("span")!.textContent).toBe("n 11");
    m.unmount();
  });
});

describe("remote resources are denied unless the host's resolver returns a URL", () => {
  const PICTURES = `export default function A() {
  return (
    <div>
      <img id="remote" src="https://tracker.example/pixel.png?u=reader" alt="A chart of sales" />
      <img id="own" src="https://app.example/static/logo.png" alt="Logo" />
      <img id="inline" src="data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==" alt="dot" />
      <video id="clip" poster="https://tracker.example/p.jpg" controls><source src="https://tracker.example/c.mp4" /></video>
      <div id="bg" style={{ backgroundImage: "url(https://tracker.example/bg.png)", color: "red" }}>text</div>
      <a id="link" href="https://tracker.example/page">a link is not a resource</a>
    </div>
  );
}
`;
  it("no resolver: nothing remote is in the DOM; an image is its alt text; the block is drawn", () => {
    const seen = recorder();
    // (With a revision of its own: a preview without one would hold the link's href back too.)
    const m = mount(<SproutSurface sourceRevision="local" engine={prepared} surfaceId="s" catalog={TEST_CATALOG} components={TEST_COMPONENTS} profile="web-open/1" source={PICTURES} onDiagnostics={seen.onDiagnostics} />);
    const root = tree(m.container);
    expect(frame(m.container).getAttribute("data-sprout-status")).toBe("ready");
    // The only attribute anywhere that holds a remote URL is the link's href (a link fetches nothing).
    const remote = [...root.querySelectorAll("*")].flatMap((element) => [...element.attributes].filter((a) => /tracker\.example|app\.example/.test(a.value)).map((a) => `${element.tagName.toLowerCase()}.${a.name}`));
    expect(remote).toEqual(["a.href"]);
    expect([...root.querySelectorAll("img")].map((img) => img.id)).toEqual([expect.stringMatching(/inline$/)]);
    expect([...root.querySelectorAll('[data-sprout-notice][data-code="RESOURCE_BLOCKED"]')].map((n) => n.textContent)).toEqual(["A chart of sales", "Logo"]);
    expect(root.querySelector("video")!.hasAttribute("poster")).toBe(false);
    expect(root.querySelector("source")!.hasAttribute("src")).toBe(false);
    expect(root.querySelector<HTMLElement>("[id$=bg]")!.style.backgroundImage).toBe("");
    expect(root.textContent).toContain("text");
    // Two images, the poster, the source, the background.
    expect(seen.codes("source").filter((code) => code === "RESOURCE_BLOCKED")).toHaveLength(5);
    m.unmount();
  });

  it("a resolver's answer is checked before it reaches the DOM; the host's policy and published classes are the surface's", () => {
    const source = `export default function A() {
  return <div className="card btn">
    <img id="js" src="https://a.example/1.png" alt="one" />
    <img id="dev" src="https://a.example/2.png" alt="two" />
    <img id="rel" src="img/3.png" alt="three" />
    <img id="up" src="../4.png" alt="four" />
  </div>;
}
`;
    const answers: Record<string, string> = { "https://a.example/1.png": "javascript:alert(1)", "https://a.example/2.png": "http://localhost:5173/2.png", "https://assets.example/v1/img/3.png": "https://assets.example/v1/img/3.png" };
    const asked: string[] = [];
    const host: SproutHostAdapters = { resolveResource: (url) => (asked.push(url), answers[url] ?? null) };
    const plain = mount(<SproutSurface sourceRevision="local" engine={prepared} surfaceId="s" catalog={TEST_CATALOG} components={TEST_COMPONENTS} profile="web-open/1" source={source} host={host} />);
    // No policy: the script URL and the http URL are refused, a relative path is never asked about.
    expect(plain.container.querySelectorAll("img").length).toBe(0);
    expect(asked).toEqual(["https://a.example/1.png", "https://a.example/2.png"]);
    expect(plain.container.querySelector(".card, .btn")).toBe(null);
    plain.unmount();

    asked.length = 0;
    const policy: SproutHostAdapters = { ...host, resourcePolicy: { httpOrigins: ["http://localhost:5173"], resourceBase: "https://assets.example/v1/" }, publicClasses: { btn: "host-button" } };
    const m = mount(<SproutSurface sourceRevision="local" engine={prepared} surfaceId="s" catalog={TEST_CATALOG} components={TEST_COMPONENTS} profile="web-open/1" source={source} host={policy} />);
    expect([...m.container.querySelectorAll("img")].map((img) => img.getAttribute("src"))).toEqual(["http://localhost:5173/2.png", "https://assets.example/v1/img/3.png"]);
    // "../4.png" would leave the base's directory: not asked about, not loaded.
    expect(asked).toEqual(["https://a.example/1.png", "https://a.example/2.png", "https://assets.example/v1/img/3.png"]);
    expect(m.container.innerHTML).not.toContain("javascript:");
    const div = tree(m.container).querySelector("div")!;
    expect(div.classList.contains("host-button")).toBe(true);
    expect(div.classList.contains("card")).toBe(false);
    expect([...div.classList].some((name) => name.endsWith("c-card"))).toBe(true);
    m.unmount();
  });

  it("with a resolver: only what it returns is emitted, and that URL is what reaches the DOM", () => {
    const asked: [string, string, string][] = [];
    const host: SproutHostAdapters = {
      resolveResource(url, kind, info) {
        asked.push([url, kind, info.surfaceId]);
        // The host's own origin goes through its proxy; everything else is refused.
        return url.startsWith("https://app.example/") ? `https://app.example/proxy?u=${encodeURIComponent(url)}` : null;
      },
    };
    const seen = recorder();
    const m = mount(<SproutSurface sourceRevision="local" engine={prepared} surfaceId="pics" catalog={TEST_CATALOG} components={TEST_COMPONENTS} profile="web-open/1" source={PICTURES} host={host} onDiagnostics={seen.onDiagnostics} />);
    const root = tree(m.container);
    const own = root.querySelector<HTMLImageElement>("[id$=own]")!;
    expect(own.tagName).toBe("IMG");
    expect(own.getAttribute("src")).toBe("https://app.example/proxy?u=https%3A%2F%2Fapp.example%2Fstatic%2Flogo.png");
    expect(own.getAttribute("alt")).toBe("Logo");
    expect([...root.querySelectorAll('[data-sprout-notice][data-code="RESOURCE_BLOCKED"]')].map((n) => n.textContent)).toEqual(["A chart of sales"]);
    expect(root.innerHTML).not.toContain("tracker.example/pixel");
    // The resolver saw each attribute URL with its kind; CSS url() is never offered to it.
    expect(asked).toEqual([
      ["https://tracker.example/pixel.png?u=reader", "image", "pics"],
      ["https://app.example/static/logo.png", "image", "pics"],
      ["https://tracker.example/p.jpg", "media", "pics"],
      ["https://tracker.example/c.mp4", "media", "pics"],
    ]);
    expect(seen.codes("source").filter((code) => code === "RESOURCE_BLOCKED")).toHaveLength(4);
    m.unmount();
  });
});

describe("shared state and actions through the host adapters", () => {
  const SHARED = `export default function A() {
  const [n, setN] = useSharedState("n", 0);
  return <Stack><Button onClick={() => setN(n + 1)}>n {n}</Button><Button onClick={() => raft.reply("hello")}>say</Button></Stack>;
}
`;
  const MIXED = `export default function A() {
  const [n, setN] = useSharedState("n", 0);
  const [k, setK] = useState(0);
  return <Stack><Button onClick={() => setN(n + 1)}>n {n}</Button><Button onClick={() => setK(k + 1)}>k {k}</Button><Button onClick={() => raft.reply("hello")}>say</Button><Button onClick={() => raft.openLink("https://example.com/")}>go</Button><Link href="https://example.com/a">a</Link></Stack>;
}
`;
  const buttonOf = (container: HTMLElement, start: string) => [...container.querySelectorAll("button")].find((b) => b.textContent!.startsWith(start))!;

  it("no host adapter (15(8)): shared state, actions and links are UNSUPPORTED_CAPABILITY and nothing is accepted locally; local state works", () => {
    const seen = recorder();
    const m = mount(<SproutSurface engine={prepared} surfaceId="s" catalog={TEST_CATALOG} components={TEST_COMPONENTS} source={MIXED} onResult={seen.onResult} onDiagnostics={seen.onDiagnostics} />);
    // The finished program is told once that its shared values are not saved; no initState goes anywhere.
    expect(seen.results[0]!.result.effects).toEqual([]);
    expect(seen.diagnostics).toMatchObject([{ kind: "source", code: "UNSUPPORTED_CAPABILITY" }]);
    expect(seen.diagnostics[0]!.message).toContain("useSharedState (n) is not saved or shared");
    expect(frame(m.container).querySelector("[data-sprout-problems]")!.textContent).toContain("no host adapter for shared state");
    expect(frame(m.container).querySelector("[data-sprout-ephemeral-note]")).toBe(null);
    seen.diagnostics.length = 0;

    // Local state: as ever.
    buttonOf(m.container, "k").click();
    buttonOf(m.container, "k").click();
    expect(buttonOf(m.container, "k").textContent).toBe("k 2");
    expect(seen.diagnostics).toEqual([]);

    // A shared write: refused, said, taken back. No receipt was made up (no "state" call).
    buttonOf(m.container, "n").click();
    expect(buttonOf(m.container, "n").textContent).toBe("n 0");
    expect(seen.diagnostics).toMatchObject([{ kind: "dispatch", code: "UNSUPPORTED_CAPABILITY" }]);
    expect(seen.diagnostics[0]!.message).toContain("shared state write (n) was not saved");
    expect(seen.results.at(-1)!.result.effects).toEqual([]);
    expect(seen.kinds()).not.toContain("state");
    expect(frame(m.container).querySelector("[data-sprout-problems]")!.textContent).toContain("was not saved");
    expect(buttonOf(m.container, "k").textContent).toBe("k 2");
    seen.diagnostics.length = 0;

    // An action and a navigation: the same; nothing is answered "unhandled" as if someone had it.
    buttonOf(m.container, "say").click();
    buttonOf(m.container, "go").click();
    expect(seen.diagnostics.map((d) => [d.code, d.message.slice(0, 26)])).toEqual([["UNSUPPORTED_CAPABILITY", "raft.reply was not sent: t"], ["UNSUPPORTED_CAPABILITY", "raft.openLink was not sent"]]);
    expect(seen.kinds()).not.toContain("result");
    seen.diagnostics.length = 0;
    // A link of the tree: not followed (as always), and it says that nothing opens it.
    m.container.querySelector("a")!.click();
    expect(seen.diagnostics).toMatchObject([{ kind: "renderer", code: "UNSUPPORTED_CAPABILITY" }]);
    m.unmount();
  });

  it("an explicit ephemeral adapter: the state lives in this window, every proposal is answered, and the block is labelled as not saved", () => {
    const seen = recorder();
    const store = createEphemeralState();
    const m = mount(<SproutSurface sourceRevision="local" engine={prepared} surfaceId="s" catalog={TEST_CATALOG} components={TEST_COMPONENTS} source={SHARED} host={store} onResult={seen.onResult} onDiagnostics={seen.onDiagnostics} />);
    for (let i = 0; i < 40; i++) m.container.querySelector("button")!.click();
    expect(m.container.querySelector("button")!.textContent).toBe("n 40");
    expect(seen.codes()).not.toContain("STATE_QUEUE_FULL");
    expect(seen.kinds()).toContain("state");
    expect(store.read()).toEqual({ revision: 41, state: { n: 40 } });
    // The label: outside the block's content, and not removable by the host's wording hook.
    const box = frame(m.container);
    const note = box.querySelector("[data-sprout-ephemeral-note]")!;
    expect(note.textContent).toBe("Only in this window: what you change here is not saved and not shared.");
    expect(box.querySelector("[data-sprout-content]")!.contains(note)).toBe(false);
    // Actions are still not available: the ephemeral adapter is for state only.
    seen.diagnostics.length = 0;
    [...m.container.querySelectorAll("button")].find((b) => b.textContent === "say")!.click();
    expect(seen.codes()).toEqual(["UNSUPPORTED_CAPABILITY"]);
    m.unmount();

    const worded = mount(<SproutSurface sourceRevision="local" engine={prepared} surfaceId="t" catalog={TEST_CATALOG} components={TEST_COMPONENTS} source={SHARED} host={createEphemeralState()} renderEphemeralNote={() => null} />);
    expect(frame(worded.container).querySelector("[data-sprout-ephemeral-note]")!.textContent).toContain("Only in this window");
    worded.unmount();
    const own = mount(<SproutSurface sourceRevision="local" engine={prepared} surfaceId="u" catalog={TEST_CATALOG} components={TEST_COMPONENTS} source={SHARED} host={createEphemeralState({ revision: 3, state: { n: 7 } })} initialState={{ revision: 3, state: { n: 7 } }} renderEphemeralNote={() => "仅此窗口，未保存"} />);
    expect(frame(own.container).querySelector("[data-sprout-ephemeral-note]")!.textContent).toBe("仅此窗口，未保存");
    expect(own.container.querySelector("button")!.textContent).toBe("n 7");
    own.unmount();
  });

  it("a write without an answer (ruling 5): said on the block with a retry entry; the retry is the same request; its receipt ends the notice", () => {
    const sent: ProposeStateEffect[] = [];
    let answer: ((receipt: StateReceipt) => void) | null = null;
    const host: SproutHostAdapters = {
      proposeState(effect, reply) {
        if (effect.type === "initState") return reply({ type: "snapshot", revision: 1, state: effect.defaults });
        sent.push(effect);
        answer = reply;
      },
    };
    const seen = recorder();
    const m = mount(<SproutSurface sourceRevision="local" engine={prepared} surfaceId="s" catalog={TEST_CATALOG} components={TEST_COMPONENTS} source={SHARED} host={host} onDiagnostics={seen.onDiagnostics} />);
    const first = m.container.querySelector("button")!;
    first.click();
    first.click();
    expect(first.textContent).toBe("n 2");
    expect(sent.length).toBe(1);
    // The host's transport gave up waiting: unknown, not refused.
    answer!({ type: "uncertain", operationId: sent[0]!.operationId, reason: "timeout" });
    expect(seen.codes()).toEqual(["STATE_UNCERTAIN"]);
    const notice = frame(m.container).querySelector("[data-sprout-uncertain]")!;
    expect(notice.textContent).toContain("it is not known whether it was saved");
    expect(frame(m.container).querySelector("[data-sprout-content]")!.contains(notice)).toBe(false);
    // Still shown as typed, nothing confirmed, nothing else sent; a later click only waits.
    first.click();
    expect([first.textContent, sent.length]).toEqual(["n 3", 1]);
    expect(frame(m.container).querySelector("[data-sprout-uncertain]")).not.toBe(null);
    // The retry entry: the same id, base and body go out again.
    frame(m.container).querySelector<HTMLButtonElement>("[data-sprout-retry]")!.click();
    expect(sent.length).toBe(2);
    expect(sent[1]).toEqual(sent[0]);
    expect(frame(m.container).querySelector("[data-sprout-uncertain]")).toBe(null);
    // Its answer: the chain goes on with the NEXT write under its own id.
    answer!({ type: "accepted", operationId: sent[1]!.operationId, revision: 2, state: { n: 1 } });
    expect(sent.length).toBe(3);
    expect(sent[2]!.operationId).not.toBe(sent[0]!.operationId);
    expect(sent[2]).toMatchObject({ baseRevision: 2, operations: [{ op: "set", key: "n", value: 2 }] });
    m.unmount();
  });

  it("two surfaces on one store: a change in one is in the other at once; a conflict is shown", () => {
    // A store with compare-and-set on the revision, as a server would have.
    let revision = 0;
    let state: Record<string, unknown> = {};
    const listeners = new Set<(receipt: { type: "snapshot"; revision: number; state: never }) => void>();
    const waiting: (() => void)[] = [];
    let hold = false;
    const host: SproutHostAdapters = {
      proposeState(effect, reply) {
        const run = () => {
          if (effect.type === "initState") {
            if (revision === 0) {
              revision = 1;
              state = effect.defaults;
            }
            return reply({ type: "snapshot", revision, state: state as never });
          }
          if (effect.baseRevision !== revision) return reply({ type: "conflict", operationId: effect.operationId, revision, state: state as never });
          for (const operation of effect.operations) state = { ...state, [operation.key]: operation.value };
          revision++;
          reply({ type: "accepted", operationId: effect.operationId, revision, state: state as never });
          for (const listener of [...listeners]) listener({ type: "snapshot", revision, state: state as never });
        };
        if (hold) waiting.push(run);
        else run();
      },
      subscribeState(_id, listener) {
        listeners.add(listener as never);
        return () => void listeners.delete(listener as never);
      },
    };
    const a = recorder();
    const b = recorder();
    const one = mount(<SproutSurface sourceRevision="local" engine={prepared} surfaceId="shared" catalog={TEST_CATALOG} components={TEST_COMPONENTS} source={SHARED} host={host} onDiagnostics={a.onDiagnostics} />);
    const two = mount(<SproutSurface sourceRevision="local" engine={prepared} surfaceId="shared" catalog={TEST_CATALOG} components={TEST_COMPONENTS} source={SHARED} host={host} onDiagnostics={b.onDiagnostics} />);
    const label = (m: typeof one) => m.container.querySelector("button")!.textContent;
    one.container.querySelector("button")!.click();
    expect([label(one), label(two)]).toEqual(["n 1", "n 1"]);
    two.container.querySelector("button")!.click();
    expect([label(one), label(two)]).toEqual(["n 2", "n 2"]);
    // Both click before the store answers: each shows its own optimistic value; the second loses.
    hold = true;
    one.container.querySelector("button")!.click();
    two.container.querySelector("button")!.click();
    expect([label(one), label(two)]).toEqual(["n 3", "n 3"]);
    hold = false;
    for (const run of waiting.splice(0)) run();
    expect([label(one), label(two)]).toEqual(["n 3", "n 3"]);
    expect(b.codes("state")).toContain("STATE_CONFLICT");
    expect(a.codes("state")).not.toContain("STATE_CONFLICT");
    one.unmount();
    two.unmount();
    expect(listeners.size).toBe(0);
  });

  it("an action goes to emitAction with the session's ids; a late reply after unmount is ignored", () => {
    const actions: EmitActionEffect[] = [];
    let answer: ((receipt: { requestId: string; status: string }) => void) | null = null;
    const host: SproutHostAdapters = {
      emitAction(effect, reply) {
        actions.push(effect);
        answer = reply;
      },
    };
    const m = mount(<SproutSurface sourceRevision="local" engine={prepared} surfaceId="s" catalog={TEST_CATALOG} components={TEST_COMPONENTS} source={SHARED} host={host} />);
    [...m.container.querySelectorAll("button")].find((b) => b.textContent === "say")!.click();
    expect(actions).toMatchObject([{ type: "emitAction", surfaceId: "s", action: "reply", payload: { text: "hello" } }]);
    m.unmount();
    expect(() => answer!({ requestId: actions[0]!.requestId, status: "done" })).not.toThrow();
  });
});

describe("timers and visibility", () => {
  const CLOCK = `export default function A() {
  const [n, setN] = useState(0);
  useEffect(() => { const id = setInterval(() => setN((v) => v + 1), 100); return () => clearInterval(id); }, []);
  return <Text>tick {n}</Text>;
}
`;
  const SPIN = `export default function A() {
  const [n, setN] = useState(0);
  useEffect(() => { let id = requestAnimationFrame(function step() { setN((v) => v + 1); id = requestAnimationFrame(step); }); return () => cancelAnimationFrame(id); }, []);
  return <Text>frame {n}</Text>;
}
`;
  it("a timer of the guest runs through the injected clock and its frame is committed in the callback", () => {
    const env = fakeEnvironment();
    const timings: string[] = [];
    const m = mount(<SproutSurface engine={prepared} surfaceId="s" catalog={TEST_CATALOG} components={TEST_COMPONENTS} source={CLOCK} environment={env.environment} onTiming={(t) => void timings.push(t.kind)} />);
    expect(text(m.container)).toBe("tick 0");
    expect(env.pending()).toBe(1);
    env.advance(50);
    env.timeouts();
    expect(text(m.container)).toBe("tick 0");
    env.advance(60);
    env.timeouts();
    expect(text(m.container)).toBe("tick 1");
    env.advance(100);
    env.timeouts();
    expect(text(m.container)).toBe("tick 2");
    expect(timings.filter((k) => k === "tick")).toHaveLength(2);
    m.unmount();
  });

  it("requestAnimationFrame of the guest is one host frame per tick", () => {
    const env = fakeEnvironment();
    const m = mount(<SproutSurface engine={prepared} surfaceId="s" catalog={TEST_CATALOG} components={TEST_COMPONENTS} source={SPIN} environment={env.environment} />);
    expect(text(m.container)).toBe("frame 0");
    for (let i = 1; i <= 3; i++) {
      env.advance(16);
      env.frame();
      expect(text(m.container)).toBe(`frame ${i}`);
    }
    m.unmount();
    expect(env.pending()).toBe(0);
  });

  it("off screen or in a hidden tab nothing is armed; back, the clock goes on from where it stopped", () => {
    const env = fakeEnvironment();
    const m = mount(<SproutSurface engine={prepared} surfaceId="s" catalog={TEST_CATALOG} components={TEST_COMPONENTS} source={CLOCK} environment={env.environment} />);
    env.advance(110);
    env.timeouts();
    expect(text(m.container)).toBe("tick 1");
    env.setVisible(false);
    expect(env.pending()).toBe(0);
    env.advance(5000);
    env.timeouts();
    expect(text(m.container)).toBe("tick 1");
    env.setVisible(true);
    expect(env.pending()).toBe(1);
    // Step 5 (ruling 7): no catch-up jump. The guest's clock stopped 10 ms into the
    // interval's second period (at 110 of 200), so nothing is due at once ...
    env.timeouts();
    env.advance(1);
    env.timeouts();
    expect(text(m.container)).toBe("tick 1");
    // ... and the interval runs when the rest of its period has passed on the resumed clock.
    env.advance(100);
    env.timeouts();
    expect(text(m.container)).toBe("tick 2");
    // A hidden tab is the same.
    env.setForeground(false);
    expect(env.pending()).toBe(0);
    env.advance(5000);
    env.setForeground(true);
    expect(env.pending()).toBe(1);
    m.unmount();
  });

  it("forwards local: true on host-local denied receipts across initState and proposeState", () => {
    const src = `export default function A() {
      const [n, setN] = useSharedState("n", 0);
      return <Button onClick={() => setN(n + 1)}>n {n}</Button>;
    }`;
    const receivedReceipts: StateReceipt[] = [];
    const seen = recorder();
    const host: SproutHostAdapters = {
      proposeState(effect, reply) {
        if (effect.type === "initState") {
          const rec: StateReceipt = { type: "denied", operationId: effect.operationId, code: "STALE_EVENT", local: true };
          receivedReceipts.push(rec);
          return reply(rec);
        }
        const rec: StateReceipt = { type: "denied", operationId: effect.operationId, code: "FORBIDDEN", local: true };
        receivedReceipts.push(rec);
        reply(rec);
      },
    };
    const m = mount(
      <SproutSurface
        sourceRevision={1}
        engine={prepared}
        surfaceId="s-local-denied"
        catalog={TEST_CATALOG}
        components={TEST_COMPONENTS}
        source={src}
        host={host}
        onDiagnostics={seen.onDiagnostics}
      />,
    );
    expect(receivedReceipts[0]).toEqual({
      type: "denied",
      operationId: expect.any(String),
      code: "STALE_EVENT",
      local: true,
    });
    m.container.querySelector("button")!.click();
    expect(receivedReceipts[1]).toEqual({
      type: "denied",
      operationId: expect.any(String),
      code: "FORBIDDEN",
      local: true,
    });
    expect(seen.codes()).toContain("STATE_DENIED");
    m.unmount();
  });
});
