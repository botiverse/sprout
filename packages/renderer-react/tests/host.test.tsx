import { beforeAll, describe, expect, it } from "vitest";
import { prepare } from "@genui/session";
import type { Prepared } from "@genui/session";
import { SproutSurface } from "../src/index";
import type { EmitActionEffect, SproutHostAdapters } from "../src/index";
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
    const m = mount(<SproutSurface engine={prepared} surfaceId="s" catalog={TEST_CATALOG} components={TEST_COMPONENTS} profile="web-open/1" source={LINKS} host={host} onDiagnostics={seen.onDiagnostics} />);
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
    expect([...root.querySelectorAll("[data-sprout-notice]")].map((n) => n.textContent)).toEqual(["<script> is not supported here", "<iframe> is not supported here"]);
    const img = root.querySelector("img")!;
    expect(img.hasAttribute("src")).toBe(false);
    expect(img.hasAttribute("onerror")).toBe(false);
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
    const page = root.querySelector<HTMLElement>(".page")!;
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

describe("shared state and actions through the host adapters", () => {
  const SHARED = `export default function A() {
  const [n, setN] = useSharedState("n", 0);
  return <Stack><Button onClick={() => setN(n + 1)}>n {n}</Button><Button onClick={() => raft.reply("hello")}>say</Button></Stack>;
}
`;
  it("default: an in-memory state of the mount, every proposal accepted", () => {
    const seen = recorder();
    const m = mount(<SproutSurface engine={prepared} surfaceId="s" catalog={TEST_CATALOG} components={TEST_COMPONENTS} source={SHARED} onResult={seen.onResult} onDiagnostics={seen.onDiagnostics} />);
    for (let i = 0; i < 40; i++) m.container.querySelector("button")!.click();
    expect(m.container.querySelector("button")!.textContent).toBe("n 40");
    expect(seen.codes()).not.toContain("STATE_QUEUE_FULL");
    expect(seen.kinds()).toContain("state");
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
    const one = mount(<SproutSurface engine={prepared} surfaceId="shared" catalog={TEST_CATALOG} components={TEST_COMPONENTS} source={SHARED} host={host} onDiagnostics={a.onDiagnostics} />);
    const two = mount(<SproutSurface engine={prepared} surfaceId="shared" catalog={TEST_CATALOG} components={TEST_COMPONENTS} source={SHARED} host={host} onDiagnostics={b.onDiagnostics} />);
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
    const m = mount(<SproutSurface engine={prepared} surfaceId="s" catalog={TEST_CATALOG} components={TEST_COMPONENTS} source={SHARED} host={host} />);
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
});
