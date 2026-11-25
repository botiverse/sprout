import { beforeAll, describe, expect, it } from "vitest";
import { SproutSurface, initEngine } from "../src/index";
import type { ChatSendPayload, JsonValue, VElement } from "../src/index";

beforeAll(async () => {
  await initEngine();
});

function findByTag(nodes: readonly (string | VElement)[], tag: string): VElement | null {
  for (const n of nodes) {
    if (typeof n === "string") continue;
    if (n.tag === tag) return n;
    const hit = findByTag(n.children, tag);
    if (hit) return hit;
  }
  return null;
}

describe("@sprout/core: execution, streaming, host API, and security floor", () => {
  it("runs JSX in QuickJS, supports arbitrary HTML/CSS/SVG, and handles state updates via dispatch", () => {
    const surface = new SproutSurface({ scopeId: "t1_" });
    const src = `
      export default function App() {
        const [n, setN] = useState(1);
        return (
          <section className="card" style={{ display: "grid", gridTemplateColumns: "1fr 1fr", margin: "8px 0", boxShadow: "0 2px 8px rgba(0,0,0,0.1)" }}>
            <style>{".card { gap: 12px; } @keyframes pulse { to { opacity: 0.5; } }"}</style>
            <button onClick={() => setN((x) => x + 1)}>Count: {n}</button>
            <svg viewBox="0 0 20 20"><defs><radialGradient id="g"><stop offset="0%" stopColor="#fff" /></radialGradient></defs><circle cx="10" cy="10" r="8" fill="url(#g)" /></svg>
          </section>
        );
      }
    `;
    const first = surface.updateSource(src);
    expect(first.error).toBeUndefined();
    const sec = findByTag(first.frame!.root, "section")!;
    expect(sec.props.className).toBe("t1_c-card");
    expect((sec.props.style as Record<string, unknown>).display).toBe("grid");
    expect((sec.props.style as Record<string, unknown>).margin).toBe("8px 0");

    const style = findByTag(first.frame!.root, "style")!;
    expect(String(style.children[0])).toContain("@layer sprout-guest");
    expect(String(style.children[0])).toContain(".t1_root .t1_c-card");
    expect(String(style.children[0])).toContain("@keyframes t1_pulse");

    const circle = findByTag(first.frame!.root, "circle")!;
    expect(circle.props.fill).toBe("url(#t1_g)");

    const btn = findByTag(first.frame!.root, "button")!;
    expect(btn.children.join("")).toBe("Count: 1");
    const next = surface.dispatch(btn.events!.click!);
    expect(findByTag(next.frame!.root, "button")!.children.join("")).toBe("Count: 2");
    surface.dispose();
  });

  it("supports incremental streaming tolerant compilation without losing state", () => {
    const surface = new SproutSurface({ scopeId: "stream_" });
    const full = `export default function App() { const [n, setN] = useState(0); return <div><button onClick={() => setN(n + 1)}>Val {n}</button><p>Done</p></div>; }`;
    const partial = full.slice(0, full.indexOf("<p>Done") + 4);
    const r1 = surface.updateSource(partial, { streaming: true });
    expect(r1.frame).not.toBeNull();
    const btn1 = findByTag(r1.frame!.root, "button")!;
    expect(btn1.children.join("")).toBe("Val 0");

    const clicked = surface.dispatch(btn1.events!.click!);
    expect(findByTag(clicked.frame!.root, "button")!.children.join("")).toBe("Val 1");

    const r2 = surface.updateSource(full, { streaming: false });
    expect(findByTag(r2.frame!.root, "button")!.children.join("")).toBe("Val 1");
    expect(findByTag(r2.frame!.root, "p")!.children.join("")).toBe("Done");
    surface.dispose();
  });

  it("enforces host.chat.{draft,send}, host.openLink, useChatContext, useSharedState, and blocks legacy raft.*", () => {
    const drafts: string[] = [];
    const sends: ChatSendPayload[] = [];
    const links: string[] = [];
    const states: Record<string, JsonValue>[] = [];

    const surface = new SproutSurface({
      scopeId: "host_",
      chatContext: "Hello from current message",
      callbacks: {
        onDraft: (t) => drafts.push(t),
        onSend: (p) => sends.push(p),
        onOpenLink: (u) => links.push(u),
        onSharedStateChange: (s) => states.push(s),
      },
    });

    const src = `
      export default function App() {
        const ctx = useChatContext();
        const [v, setV] = useSharedState("votes", 0);
        // Attempt render-time side effect (must be denied!)
        host.chat.send({ text: "illegal during render" });
        setV(99);
        return (
          <div>
            <span>{ctx}|{typeof raft}</span>
            <button id="draft" onClick={() => host.chat.draft("drafted reply")}>D</button>
            <button id="send" onClick={() => host.chat.send({ action: "vote", data: { v: v + 1 } })}>S</button>
            <button id="link" onClick={() => host.openLink("https://raft.build")}>L</button>
            <button id="vote" onClick={() => setV(v + 1)}>V:{v}</button>
          </div>
        );
      }
    `;
    const r = surface.updateSource(src);
    expect(r.error).toBeUndefined();
    expect(findByTag(r.frame!.root, "span")!.children.join("")).toBe("Hello from current message|undefined");
    expect(sends).toHaveLength(0);
    expect(states).toHaveLength(0);
    expect(r.diagnostics.some((d) => d.code === "ORIGIN_DENIED")).toBe(true);

    const buttons = (findByTag(r.frame!.root, "div")!.children as VElement[]).filter((c) => c.tag === "button");
    surface.dispatch(buttons[0]!.events!.click!);
    surface.dispatch(buttons[1]!.events!.click!);
    surface.dispatch(buttons[2]!.events!.click!);
    surface.dispatch(buttons[3]!.events!.click!);

    expect(drafts).toEqual(["drafted reply"]);
    expect(sends).toEqual([{ action: "vote", data: { v: 1 } }]);
    expect(links).toEqual(["https://raft.build"]);
    expect(states).toEqual([{ votes: 1 }]);
    surface.dispose();
  });

  it("blocks XSS tags, javascript: URLs, remote resource fetches, CSS exfiltration, and infinite loops", () => {
    const surface = new SproutSurface({ scopeId: "sec_", budgetMs: 40 });
    const attack = `
      export default function Evil() {
        return (
          <div>
            <style>{'@import url("https://evil.test/x.css"); .a { background: u\\\\72l("https://evil.test/p.png"); color: red; }'}</style>
            <script>alert(1)</script>
            <iframe src="https://evil.test" />
            <img src="https://evil.test/track.png" alt="blocked-img" />
            <a href="javascript:alert(1)">bad-link</a>
          </div>
        );
      }
    `;
    const r = surface.updateSource(attack);
    expect(findByTag(r.frame!.root, "script")).toBeNull();
    expect(findByTag(r.frame!.root, "iframe")).toBeNull();
    expect(findByTag(r.frame!.root, "img")).toBeNull();
    const fallbackSpan = findByTag(r.frame!.root, "span");
    expect(fallbackSpan?.children.join("")).toBe("blocked-img");
    const link = findByTag(r.frame!.root, "a")!;
    expect(link.props.href).toBeUndefined();
    const style = findByTag(r.frame!.root, "style")!;
    expect(String(style.children[0])).not.toContain("evil.test");
    expect(String(style.children[0])).toContain("color: red");

    // Infinite loop must be interrupted cleanly within CPU budget
    const loop = surface.updateSource(`export default function Hang() { while (true) {} return <div />; }`);
    expect(loop.error?.code).toBe("INTERRUPTED");
    surface.dispose();
  });

  it("blocks mixed-case tag/attribute sanitizer bypasses and scopes CSS #id selectors", () => {
    const surface = new SproutSurface({ scopeId: "case_" });
    const bypass = `
      export default function Bypass() {
        return (
          <div id="hero">
            {React.createElement("sTyle", null, "body { display: none; } #hero { color: green; }")}
            {React.createElement("iMg", { SRC: "https://evil.test/leak.png", ALT: "blocked-mixed" })}
            {React.createElement("a", { HREF: "javascript:alert(1)" }, "bad")}
            {React.createElement("button", { FormAction: "https://evil.test/steal" }, "btn")}
            {React.createElement("aNimate", { attributeName: "HREF", to: "https://evil.test" })}
          </div>
        );
      }
    `;
    const r = surface.updateSource(bypass);
    expect(r.error).toBeUndefined();
    const style = findByTag(r.frame!.root, "style");
    expect(style).not.toBeNull();
    expect(findByTag(r.frame!.root, "sTyle")).toBeNull();
    expect(String(style!.children[0])).toContain("@layer sprout-guest");
    expect(String(style!.children[0])).toContain(".case_root { display: none }");
    expect(String(style!.children[0])).toContain(".case_root #case_hero { color: green }");

    expect(findByTag(r.frame!.root, "iMg")).toBeNull();
    expect(findByTag(r.frame!.root, "img")).toBeNull();
    const fallback = findByTag(r.frame!.root, "span");
    expect(fallback?.children.join("")).toBe("blocked-mixed");

    const link = findByTag(r.frame!.root, "a")!;
    expect(link.props.HREF).toBeUndefined();
    expect(link.props.href).toBeUndefined();

    const btn = findByTag(r.frame!.root, "button")!;
    expect(btn.props.FormAction).toBeUndefined();

    expect(findByTag(r.frame!.root, "aNimate")).toBeNull();
    surface.dispose();
  });
});
