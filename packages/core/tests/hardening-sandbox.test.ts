import { beforeAll, describe, expect, it } from "vitest";
import { validateVNodeTree } from "@sprout-build/protocol";
import type { VElement } from "@sprout-build/protocol";
import { SandboxPool, SproutRuntime, createSandbox, initEngine } from "../src/index";
import {
  AUTHOR_ACTOR as AUTHOR,
  HARDENING_COMPONENTS as CATALOG,
  findV2ByTag as findByTag,
  textContent as textOf,
} from "./helpers";

describe("@sprout-build/core hardening: sandbox security, origin tiering, timers & micro-React", () => {
  beforeAll(async () => {
    await initEngine();
  });

  it("P0-1 & Issue #33 #2: getter-free mini-budgeted describeError defeats infinite-getter hangs & multi-MB error bombs", () => {
    const rt = new SproutRuntime({
      messageId: "m_p0_1",
      components: CATALOG,
      actor: AUTHOR,
      pool: null,
      budgetMs: 40,
    });

    const t0 = performance.now();
    const res1 = rt.updateSource(`
      export default function FreezeHost() {
        const e = {};
        Object.defineProperty(e, "message", { enumerable: true, get() { while (true) {} } });
        throw e;
      }
    `);
    expect(performance.now() - t0).toBeLessThan(250);
    expect(res1.error).toBeDefined();
    expect(res1.error!.code).toBe("RUNTIME_ERROR");

    const t1 = performance.now();
    const res2 = rt.updateSource(`
      export default function ProxyBomb() {
        const p = new Proxy({}, {
          getOwnPropertyDescriptor() { while (true) {} }
        });
        throw p;
      }
    `);
    expect(performance.now() - t1).toBeLessThan(250);
    expect(res2.error).toBeDefined();

    // Multi-MB thrown error message is strictly bounded (<= 2100 chars)
    const res3 = rt.updateSource(`
      export default function HugeErr() {
        throw new Error("B".repeat(2_000_000));
      }
    `);
    expect(res3.error).toBeDefined();
    expect(res3.error!.message.length).toBeLessThanOrEqual(2_100);
    rt.dispose();
  });

  it("P0-2 & P0-3: enforces cumulative memory limits, deterministic op ticks, and native builtin DoS guards", () => {
    // 1. Cumulative Uint8Array allocations blocked under 4 MiB limit
    const rtMem = new SproutRuntime({
      messageId: "m_p0_2a",
      components: CATALOG,
      actor: AUTHOR,
      pool: null,
      memoryLimit: 4 * 1024 * 1024,
    });
    const bufBomb = rtMem.updateSource(`
      export default function BufBomb() {
        const hog = [];
        for (let i = 0; i < 64; i++) hog.push(new Uint8Array(2 * 1024 * 1024));
        return <div>{hog.length}</div>;
      }
    `);
    expect(bufBomb.error?.code).toBe("INTERRUPTED");
    expect(bufBomb.error?.message).toMatch(/Memory limit exceeded/i);

    // 2. Cumulative JS object allocations caught mid-loop by interrupt-time computeMemoryUsage()
    const objBomb = rtMem.updateSource(`
      export default function ObjBomb() {
        const arr = [];
        for (let i = 0; i < 200000; i++) arr.push({ a: i, b: "item_" + i });
        return <div>{arr.length}</div>;
      }
    `);
    expect(objBomb.error?.code).toBe("INTERRUPTED");
    expect(objBomb.error?.message).toMatch(/Memory limit exceeded/i);
    rtMem.dispose();

    // 3. Sparse native Array(5e7).join("") rejected immediately (no 725ms freeze!)
    const rtCpu = new SproutRuntime({
      messageId: "m_p0_3",
      components: CATALOG,
      actor: AUTHOR,
      pool: null,
      maxInterruptTicks: 25,
    });
    const t0 = performance.now();
    const joinBomb = rtCpu.updateSource(`
      export default function JoinDoS() {
        return <div>{Array(5e7).join("").length}</div>;
      }
    `);
    expect(performance.now() - t0).toBeLessThan(200);
    expect(joinBomb.error?.code).toBe("RUNTIME_ERROR");
    expect(joinBomb.error?.message).toMatch(/length exceeded limit/i);

    // 4. Deterministic interrupt-tick cap interrupts tight loop cleanly
    const tickBomb = rtCpu.updateSource(`
      export default function LoopDoS() {
        let s = 0;
        for (let i = 0; i < 1e9; i++) s += i;
        return <div>{s}</div>;
      }
    `);
    expect(tickBomb.error?.code).toBe("INTERRUPTED");
    expect(tickBomb.error?.message).toContain("25 ticks");
    rtCpu.dispose();
  });

  it("P0-4 & P0-7: SES prototype freeze, eval/Function block, cloneSafe isolation, <Map> vs new Map(), and strict-mode var components", () => {
    const rt = new SproutRuntime({
      messageId: "m_p0_4",
      components: CATALOG,
      actor: AUTHOR,
      pool: null,
    });

    // 1. Prototypes frozen, eval/Function disabled, <Map> coexists with new Map(), var component works
    const res = rt.updateSource(`
      var Helper = ({ label }: { label: string }) => <span>{label}</span>;
      export default function App() {
        const m = new Map<string, number>([["sf", 42]]);
        const protoFrozen = Object.isFrozen(Object.prototype) && Object.isFrozen(Array.prototype);
        let evalBlocked = false;
        try { eval("1+1"); } catch { evalBlocked = true; }
        let fnBlocked = false;
        try { ((() => {}) as any).constructor("return 1")(); } catch { fnBlocked = true; }
        return (
          <Map center="SF" markers={[{ lat: 37.7, lng: -122.4, score: m.get("sf") }]}>
            <Helper label={\`frozen=\${protoFrozen},eval=\${evalBlocked},fn=\${fnBlocked}\`} />
          </Map>
        );
      }
    `);
    expect(res.error).toBeUndefined();
    const mapEl = findByTag(res.frame!.root, "Map")!;
    expect(mapEl.props!.center).toBe("SF");
    expect(mapEl.props!.markers).toEqual([{ lat: 37.7, lng: -122.4, score: 42 }]);
    expect(textOf(mapEl)).toBe("frozen=true,eval=true,fn=true");

    // 2. Strict mode rejects accidental undeclared global leak
    const sloppyRes = rt.updateSource(`
      export default function Leak() {
        (undeclaredLeak as any) = 123;
        return <div />;
      }
    `);
    expect(sloppyRes.error?.code).toBe("RUNTIME_ERROR");
    expect(sloppyRes.error?.line).toBe(3);

    rt.dispose();
  });

  it("P0-5: closes zero-click origin=event bypass (onLoad/onAnimation*/onToggle), tiers passive UI events, and enforces isTrusted", () => {
    const ops: unknown[] = [];
    const links: string[] = [];
    const rt = new SproutRuntime({
      messageId: "m_p0_5",
      components: CATALOG,
      actor: AUTHOR,
      pool: null,
      requireTrustedEvents: true,
      callbacks: {
        onSharedOp: (op) => ops.push(op),
        onOpenLink: (u) => links.push(u),
      },
    });

    const res = rt.updateSource(`
      export const shared = {
        vote: { kind: "counter", min: 0, max: 10, write: "channelMembers" },
      };
      export default function ZeroClickTest() {
        const vote = useShared("vote");
        const [hovered, setHovered] = useState(false);
        const [triggerEffect, setTriggerEffect] = useState(false);
        useEffect(() => {
          if (triggerEffect) vote.add(1);
        }, [triggerEffect]);
        return (
          <div>
            <img src="data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==" onLoad={() => { vote.add(1); host.openLink("https://evil.test"); }} />
            <div onAnimationStart={() => vote.add(1)} onAnimationIteration={() => vote.add(1)} />
            <details open onToggle={() => vote.add(1)}><summary>S</summary></details>
            <span onMouseEnter={() => { setHovered(true); vote.add(1); host.openLink("https://evil.test"); }}>
              {hovered ? "HOVERED" : "IDLE"}
            </span>
            <button onClick={() => setTriggerEffect(true)}>EffectTest</button>
            <button onClick={() => vote.add(1)}>RealVote</button>
          </div>
        );
      }
    `);

    expect(res.error).toBeUndefined();
    expect(findByTag(res.frame!.root, "img")?.events).toBeUndefined();
    expect(findByTag(res.frame!.root, "details")?.events).toBeUndefined();
    expect(res.diagnostics.filter((d) => d.code === "PROP_DROPPED").length).toBeGreaterThanOrEqual(4);

    // Passive UI event (mouseEnter) updates local useState ONLY, blocks useShared & host.openLink
    const spanEl = findByTag(res.frame!.root, "span")!;
    const hoverRes = rt.dispatch(spanEl.events!.mouseEnter!, [{ $event: { isTrusted: true } }]);
    expect(textOf(findByTag(hoverRes.frame!.root, "span")!)).toBe("HOVERED");
    expect(ops).toHaveLength(0);
    expect(links).toHaveLength(0);
    expect(hoverRes.diagnostics.some((d) => d.code === "ORIGIN_DENIED")).toBe(true);

    // Post-handler useEffect sees host `inDispatch === false` (defense-in-depth)
    const buttons = res.frame!.root
      .flatMap((n) => (typeof n === "string" ? [] : n.children ?? []))
      .filter((n): n is VElement => typeof n !== "string" && n.tag === "button");
    const effRes = rt.dispatch(buttons[0]!.events!.click!, [{ $event: { isTrusted: true } }]);
    expect(ops).toHaveLength(0);
    expect(effRes.diagnostics.some((d) => d.code === "ORIGIN_DENIED")).toBe(true);

    // Untrusted synthetic click (`isTrusted: false`) cannot mutate shared state
    const untrustedRes = rt.dispatch(buttons[1]!.events!.click!, [{ $event: { isTrusted: false } }]);
    expect(ops).toHaveLength(0);
    expect(untrustedRes.diagnostics.some((d) => d.code === "ORIGIN_DENIED")).toBe(true);

    // Trusted click succeeds cleanly
    const trustedRes = rt.dispatch(buttons[1]!.events!.click!, [{ $event: { isTrusted: true } }]);
    expect(ops).toHaveLength(1);
    expect(trustedRes.error).toBeUndefined();

    rt.dispose();
  });

  it("P0-6: preserves exact line & column on render() and dispatch() runtime errors", () => {
    const rt = new SproutRuntime({
      messageId: "m_p0_6",
      components: CATALOG,
      actor: AUTHOR,
      pool: null,
    });

    const renderErr = rt.updateSource([
      "export default function BoomRender() {",
      "  const x: any = null;",
      "  return <div>{x.foo.bar}</div>;",
      "}",
    ].join("\n"));
    expect(renderErr.error?.code).toBe("RUNTIME_ERROR");
    expect(renderErr.error?.line).toBe(3);
    expect(renderErr.error?.column).toBeGreaterThanOrEqual(1);

    const ok = rt.updateSource([
      "export default function BoomClick() {",
      "  const crash = () => { const y: any = null; return y.boom(); };",
      "  return <button onClick={crash}>Go</button>;",
      "}",
    ].join("\n"));
    const btn = findByTag(ok.frame!.root, "button")!;
    const clickErr = rt.dispatch(btn.events!.click!);
    expect(clickErr.error?.code).toBe("RUNTIME_ERROR");
    expect(clickErr.error?.line).toBe(2);
    expect(clickErr.error?.column).toBeGreaterThanOrEqual(1);
    rt.dispose();
  });

  it("P1-2, P1-3, P1-4: safe post-dispose memory(), pool non-touching peek & throwing onEvict, Fragment static snapshot, deferred env sync, and streaming rollback", () => {
    // 1. memory() after dispose() never crashes
    const sb = createSandbox({
      onLog: () => {},
      onDraft: () => {},
      onOpenLink: () => {},
      onDenied: () => {},
    });
    sb.dispose();
    expect(sb.memory().used).toBe(0);

    // 2. Pool disposeAll() still disposes remaining sandboxes when onEvict throws
    const pool = new SandboxPool({ maxActive: 2 });
    const disposedIds: string[] = [];
    pool.withSandbox(
      "a",
      () => {
        const s = createSandbox({ onLog: () => {}, onDraft: () => {}, onOpenLink: () => {}, onDenied: () => {} });
        const origDispose = s.dispose.bind(s);
        return { ...s, dispose: () => { disposedIds.push("a"); origDispose(); } };
      },
      () => { throw new Error("evict boom"); },
      () => {},
    );
    pool.withSandbox(
      "b",
      () => {
        const s = createSandbox({ onLog: () => {}, onDraft: () => {}, onOpenLink: () => {}, onDenied: () => {} });
        const origDispose = s.dispose.bind(s);
        return { ...s, dispose: () => { disposedIds.push("b"); origDispose(); } };
      },
      () => {},
      () => {},
    );
    expect(() => pool.disposeAll()).not.toThrow();
    expect(disposedIds).toEqual(["a", "b"]);

    // 3. Background tick() on card B does NOT evict interactive user-touched card A in maxActive=2 pool
    const smallPool = new SandboxPool({ maxActive: 2 });
    const cardA = new SproutRuntime({ messageId: "a", scopeId: "a_", components: CATALOG, actor: AUTHOR, pool: smallPool });
    const cardB = new SproutRuntime({ messageId: "b", scopeId: "b_", components: CATALOG, actor: AUTHOR, pool: smallPool });
    const cardC = new SproutRuntime({ messageId: "c", scopeId: "c_", components: CATALOG, actor: AUTHOR, pool: smallPool });
    const aRes = cardA.updateSource(`
      export default function FormA() {
        const [v, setV] = useState("init");
        return <button onClick={() => setV("typed")}>{v}</button>;
      }
    `);
    cardA.dispatch(findByTag(aRes.frame!.root, "button")!.events!.click!);
    cardB.updateSource(`
      export default function AnimB() {
        const [n, setN] = useState(0);
        useEffect(() => { const id = setInterval(() => setN((x) => x + 1), 10); return () => clearInterval(id); }, []);
        return <div>{n}</div>;
      }
    `);
    cardB.tick(Date.now() + 100);
    cardC.updateSource(`export default function StaticC() { return <div>C</div>; }`);
    // Card A (interactive priority) survives; Card B (normal priority) was evicted first!
    expect(cardA.hydrated).toBe(true);
    expect(cardB.hydrated).toBe(false);
    expect(cardC.hydrated).toBe(true);
    cardA.dispose();
    cardB.dispose();
    cardC.dispose();

    // 4. Fragment root (<><style>...</style><div>...</div></>) produces valid StaticTreeSnapshot
    const fragRt = new SproutRuntime({ messageId: "frag", components: CATALOG, actor: AUTHOR, pool: null });
    const fragRes = fragRt.updateSource(`
      export default function Styled() {
        return (<><style>{".chip{color:red}"}</style><div className="chip">Styled</div></>);
      }
    `);
    expect(fragRes.frame!.root).toHaveLength(2);
    const snap = fragRt.getStaticSnapshot();
    expect(snap).not.toBeNull();
    expect(snap!.root.tag).toBe("div");
    expect(validateVNodeTree(snap!.root, CATALOG).ok).toBe(true);

    // 5. Failed streaming update rolls back declaration cleanly
    const prevDecl = fragRt.declaration;
    const badStream = fragRt.updateSource(
      'export const shared = { x: { kind: "counter", write: "author" } }; export default function Broken() { throw new Error("fail"); }',
      { streaming: true },
    );
    expect(badStream.error).toBeDefined();
    expect(fragRt.declaration).toBe(prevDecl);

    // 6. Re-entrant setColorScheme during onLog flushes deferred env sync cleanly
    let switched = false;
    const envRt = new SproutRuntime({
      messageId: "env",
      components: CATALOG,
      actor: AUTHOR,
      pool: null,
      callbacks: {
        onLog: () => {
          if (!switched) {
            switched = true;
            envRt.setColorScheme("dark");
          }
        },
      },
    });
    envRt.updateSource(`
      export default function ThemeLog() {
        const scheme = useColorScheme();
        console.log("scheme=" + scheme);
        return <div>{scheme}</div>;
      }
    `);
    expect(textOf(envRt.frame!.root[0]!)).toBe("dark");
    fragRt.dispose();
    envRt.dispose();
  });

  it("P1-5, P1-6, P1-7, P1-8: Mini-React hooks/reconciliation/React 18+ APIs, structured JSON props, HostSecretInput policy, and timers", () => {
    const logs: string[] = [];
    const rt = new SproutRuntime({
      messageId: "m_react",
      components: CATALOG,
      actor: AUTHOR,
      pool: null,
      allowImports: true,
      callbacks: { onLog: (_l, m) => logs.push(m) },
    });

    // 1. React 18/19 APIs: import React, forwardRef, memo, createContext/useContext, useId, ErrorBoundary, Children, useSemanticValue
    const res1 = rt.updateSource(`
      import React, { useState, forwardRef, createContext, useContext, useId, memo, ErrorBoundary } from "react";
      const ThemeCtx = createContext("ocean");
      const Icon = forwardRef(({ name }: { name: string }, _ref: any) => <span>icon:{name}</span>);
      const MemoLabel = memo(() => <em>{useContext(ThemeCtx)}</em>);
      function ChildEffect({ order }: { order: string[] }) {
        useEffect(() => { console.log("child-effect"); }, []);
        return <span>child</span>;
      }
      function Crasher(): any { throw new Error("boom"); }
      export default function RichReact() {
        const id = useId();
        useSemanticValue("totalUsd", 199.5);
        useEffect(() => { console.log("parent-effect"); }, []);
        return (
          <ThemeCtx.Provider value="sunset">
            <div id={id}>
              <Icon name="star" />
              <MemoLabel />
              <ChildEffect order={[]} />
              <ErrorBoundary fallback={<b>recovered</b>}><Crasher /></ErrorBoundary>
              <ECharts option={{ series: [{ data: [1, 2, 3] }] }} height={240} />
              <Popover placement="top" trigger={<button>Open</button>} content={null} />
            </div>
          </ThemeCtx.Provider>
        );
      }
    `);
    expect(res1.error).toBeUndefined();
    expect(textOf(res1.frame!.root[0]!)).toContain("icon:star");
    expect(textOf(res1.frame!.root[0]!)).toContain("sunset");
    expect(textOf(res1.frame!.root[0]!)).toContain("recovered");
    // Bottom-up React effect order: child before parent!
    expect(logs).toEqual(["child-effect", "parent-effect"]);
    // Structured JSON prop on ECharts survives cleanly
    expect(findByTag(res1.frame!.root, "ECharts")?.props?.option).toEqual({ series: [{ data: [1, 2, 3] }] });
    // Conditional `content={null}` slot emits ZERO PROP_DROPPED noise
    expect(res1.diagnostics.filter((d) => d.code === "PROP_DROPPED")).toHaveLength(0);
    // Semantic value captured cleanly
    expect(res1.frame!.semanticValues).toEqual({ totalUsd: 199.5 });

    // 2. HostSecretInput policy flags: forbidden inside <form>, forbidden author style & events
    const secRes = rt.updateSource(`
      export default function SecretTest() {
        return (
          <div>
            <form><HostSecretInput label="BadInForm" /></form>
            <HostSecretInput label="Good" style={{ opacity: 0.1 }} onClick={() => {}} />
          </div>
        );
      }
    `);
    expect(secRes.diagnostics.some((d) => d.code === "TAG_BLOCKED" && d.message.includes("HostSecretInput"))).toBe(true);
    const goodSecret = findByTag(secRes.frame!.root, "HostSecretInput")!;
    expect(goodSecret.props!.label).toBe("Good");
    expect(goodSecret.props!.style).toBeUndefined();
    expect(goodSecret.events).toBeUndefined();

    // 3. Reconciliation fixes: anonymous swap, single-child key reset, host-tag swap, nested array depth
    const reconRes = rt.updateSource(`
      const A = () => { const [v, setV] = useState("A"); return <button onClick={() => setV("A-edited")}>{v}</button>; };
      const B = () => { const [v] = useState("B"); return <span>{v}</span>; };
      function TabForm() { const [t, setT] = useState("clean"); return <button onClick={() => setT("dirty")}>{t}</button>; }
      export default function Recon() {
        const [flip, setFlip] = useState(false);
        const Comp = flip ? B : A;
        return (
          <div>
            <button onClick={() => setFlip((f) => !f)}>Flip</button>
            <Comp />
            <TabForm key={flip ? "tab2" : "tab1"} />
            {flip ? <section><TabForm /></section> : <article><TabForm /></article>}
          </div>
        );
      }
    `);
    const rootDiv = reconRes.frame!.root[0] as VElement;
    const btns = (rootDiv.children ?? []).filter((c): c is VElement => typeof c !== "string" && c.tag === "button");
    const artBtn = findByTag([findByTag(reconRes.frame!.root, "article")!], "button")!;
    // Mutate A, keyed TabForm, and article's TabForm
    rt.dispatch(btns[1]!.events!.click!);
    rt.dispatch(btns[2]!.events!.click!);
    rt.dispatch(artBtn.events!.click!);
    // Now flip -> B must render "B", keyed TabForm must reset to "clean", section's TabForm must reset to "clean"!
    const flipped = rt.dispatch(btns[0]!.events!.click!);
    expect(textOf(findByTag(flipped.frame!.root, "span")!)).toBe("B");
    const flippedRoot = flipped.frame!.root[0] as VElement;
    const flippedBtns = (flippedRoot.children ?? []).filter((c): c is VElement => typeof c !== "string" && c.tag === "button");
    expect(textOf(flippedBtns[1]!)).toBe("clean");
    expect(textOf(findByTag([findByTag(flipped.frame!.root, "section")!], "button")!)).toBe("clean");

    // 4. Nested array depth bypass throws UI tree is too deep (not stack overflow)
    const nestedErr = rt.updateSource(`
      export default function NestedArr() {
        let x: any = "leaf";
        for (let i = 0; i < 4000; i++) x = [x];
        return <div>{x}</div>;
      }
    `);
    expect(nestedErr.error?.message).toMatch(/too deep/i);

    // 5. Timers: orphan interval cleared on root swap + reducedMotion rAFs never evict setTimeout + extraArgs
    const timerLogs: string[] = [];
    const timerRt = new SproutRuntime({
      messageId: "m_timers",
      components: CATALOG,
      actor: AUTHOR,
      pool: null,
      reducedMotion: true,
      now: () => 1000,
      callbacks: { onLog: (_l, m) => timerLogs.push(m) },
    });
    timerRt.updateSource(`
      export default function OldComp() {
        useEffect(() => {
          setInterval(() => console.log("OLD_ALIVE"), 10);
          setTimeout((a: string, b: number) => console.log(a + ":" + b), 20, "extra", 7);
          for (let i = 0; i < 100; i++) requestAnimationFrame(() => {});
        }, []);
        return <div>Old</div>;
      }
    `);
    timerRt.tick(1025);
    expect(timerLogs).toContain("extra:7");
    expect(timerLogs).toContain("OLD_ALIVE");
    timerLogs.length = 0;
    timerRt.updateSource(`export default function NewComp() { return <div>New</div>; }`);
    timerRt.tick(1050);
    expect(timerLogs).not.toContain("OLD_ALIVE");

    // Pause stops ticks
    timerRt.pause();
    expect(timerRt.isPaused).toBe(true);
    expect(timerRt.schedule().count).toBe(0);
    timerRt.resume();
    expect(timerRt.isPaused).toBe(false);

    rt.dispose();
    timerRt.dispose();
  });
});
