import { beforeAll, describe, expect, it } from "vitest";
import { SandboxPool, SproutRuntime, initEngine, toStaticTreeSnapshot } from "../src/index";
import { AUTHOR_ACTOR, TEST_COMPONENTS, findV2ByTag } from "./helpers";

beforeAll(async () => {
  await initEngine();
});

describe("@sprout-build/core host hooks", () => {
  it("frames and static snapshots carry the author-id scope prefix (idScope)", () => {
    const runtime = new SproutRuntime({
      messageId: "msg_id_scope",
      components: TEST_COMPONENTS,
      actor: AUTHOR_ACTOR,
      pool: null,
      scopeId: "sc_test_",
    });
    const res = runtime.updateSource(`export default function App() { return <p id="hero">x</p>; }`);
    const frame = res.frame!;
    expect(frame.idScope).toBe("sc_test_");
    const p = findV2ByTag(frame.root, "p")!;
    expect(p.props?.id).toBe("sc_test_hero");
    expect(toStaticTreeSnapshot(frame)?.idScope).toBe("sc_test_");
    runtime.dispose();
  });
});

describe("@sprout-build/core hostData", () => {
  const SRC = `
    let renders = 0;
    const Memo = memo(function Memo() {
      const d = useHostData();
      return <i>{d ? d.items.length : -1}</i>;
    });
    export default function App() {
      renders++;
      const d = useHostData();
      const [local, setLocal] = useState(0);
      let mutated = "no";
      try { d.items.push(9); mutated = "yes"; } catch (e) { mutated = "frozen"; }
      return (
        <div>
          <p>{d ? d.items.join(",") : "none"}</p>
          <b>{host.data ? host.data.title : "-"}</b>
          <s>{mutated}</s>
          <u>{local}</u>
          <button onClick={() => setLocal(local + 1)}>inc</button>
          <Memo />
          <em>{renders}</em>
        </div>
      );
    }
  `;

  function text(frame: { root: readonly unknown[] } | null | undefined, tag: string): string {
    const el = frame ? findV2ByTag(frame.root as never, tag) : null;
    return el ? (el.children ?? []).join("") : "";
  }

  it("exposes JSON host data via useHostData()/host.data and re-renders on change without recompiling", () => {
    const logs: string[] = [];
    const runtime = new SproutRuntime({
      messageId: "msg_host_data",
      components: TEST_COMPONENTS,
      actor: AUTHOR_ACTOR,
      pool: null,
      hostData: { title: "T1", items: [1, 2] },
      maxHostDataChars: 200,
      callbacks: { onLog: (_l, m) => logs.push(m) },
    });
    const res = runtime.updateSource(SRC);
    expect(res.error).toBeUndefined();
    let frame = res.frame!;
    expect(text(frame, "p")).toBe("1,2");
    expect(text(frame, "b")).toBe("T1");
    expect(text(frame, "s")).toBe("frozen");
    expect(text(frame, "i")).toBe("2");

    // Local state survives host data updates (no recompile/remount).
    const btn = findV2ByTag(frame.root, "button")!;
    frame = runtime.dispatch(btn.events!.click!).frame!;
    expect(text(frame, "u")).toBe("1");

    const next = runtime.setHostData({ title: "T2", items: [1, 2, 3] })!;
    expect(text(next, "p")).toBe("1,2,3");
    expect(text(next, "b")).toBe("T2");
    expect(text(next, "u")).toBe("1");
    expect(text(next, "i")).toBe("3"); // memo() components see the new data too

    // Equal JSON is a no-op (no re-render).
    expect(runtime.setHostData({ title: "T2", items: [1, 2, 3] })).toBeNull();

    // Over its own size limit: rejected (cleared) with a diagnostic, independent of the source budget.
    const big = runtime.setHostData({ title: "x".repeat(500), items: [] })!;
    expect(text(big, "p")).toBe("none");
    expect(big.diagnostics?.some((d) => d.code === "RESOURCE_BLOCKED" && /hostData exceeds 200/.test(d.message))).toBe(true);
    expect(logs.some((m) => /hostData exceeds/.test(m))).toBe(true);

    const cleared = runtime.setHostData({ title: "T3", items: [7] })!;
    expect(text(cleared, "p")).toBe("7");
    expect(runtime.setHostData(null)).not.toBeNull();
    runtime.dispose();
  });

  it("re-applies host data after pool eviction and rehydration", () => {
    const pool = new SandboxPool({ maxActive: 1 });
    const a = new SproutRuntime({ messageId: "msg_hd_a", components: TEST_COMPONENTS, actor: AUTHOR_ACTOR, pool, hostData: { title: "A", items: [1] } });
    const b = new SproutRuntime({ messageId: "msg_hd_b", components: TEST_COMPONENTS, actor: AUTHOR_ACTOR, pool });
    expect(text(a.updateSource(SRC).frame, "p")).toBe("1");
    b.updateSource(SRC); // evicts a
    expect(a.hydrated).toBe(false);
    expect(a.setHostData({ title: "A2", items: [4, 5] })).toBeNull();
    const refreshed = a.refresh();
    expect(text(refreshed, "p")).toBe("4,5");
    expect(text(refreshed, "b")).toBe("A2");
    a.dispose();
    b.dispose();
  });
});

describe("@sprout-build/core host.invoke results", () => {
  const SRC = `
    export default function App() {
      const [status, setStatus] = useState("idle");
      const [extra, setExtra] = useState("");
      async function send(action, params) {
        setStatus("sending");
        const r = await host.invoke(action, params);
        setStatus(r.ok ? "ok:" + JSON.stringify(r.value === undefined ? null : r.value) : "err:" + r.error);
      }
      async function twice() {
        const a = host.invoke("ottie.ask", { n: 1 });
        const b = host.invoke("ottie.ask", { n: 2 });
        const [ra, rb] = await Promise.all([a, b]);
        setExtra(String(ra.ok) + "/" + String(rb.ok) + ":" + rb.error);
      }
      return (
        <div>
          <p>{status}</p>
          <q>{extra}</q>
          <button id="ask" onClick={() => send("ottie.ask", { text: "hi" })}>ask</button>
          <button id="bad" onClick={() => send("ottie.unknown", {})}>bad</button>
          <button id="twice" onClick={twice}>twice</button>
          <button id="fire" onClick={() => { host.invoke("ottie.decide", { title: "T" }); }}>fire</button>
        </div>
      );
    }
  `;

  function text(frame: { root: readonly unknown[] } | null | undefined, tag: string): string {
    const el = frame ? findV2ByTag(frame.root as never, tag) : null;
    return el ? (el.children ?? []).join("") : "";
  }
  function button(frame: { root: readonly unknown[] }, id: string): string {
    const stack = [...(frame.root as never[])] as Array<{ tag?: string; props?: { id?: string }; events?: { click?: string }; children?: unknown[] }>;
    while (stack.length) {
      const n = stack.shift()!;
      if (n && typeof n === "object") {
        if (n.tag === "button" && String(n.props?.id ?? "").endsWith(id)) return n.events!.click!;
        stack.push(...((n.children ?? []) as never[]));
      }
    }
    throw new Error("no button " + id);
  }
  const tick = () => new Promise((r) => setTimeout(r, 0));

  it("delivers onHostAction results to awaiting guest code, keeping manifest validation and rate limits", async () => {
    const calls: Array<{ action: string; params: unknown }> = [];
    const asyncFrames: Array<{ root: readonly unknown[] }> = [];
    let next: () => unknown = () => ({ decisionId: "d1" });
    const runtime = new SproutRuntime({
      messageId: "msg_invoke",
      components: TEST_COMPONENTS,
      actor: AUTHOR_ACTOR,
      pool: null,
      manifest: {
        hostId: "ottie",
        actions: {
          "ottie.ask": { description: "ask", maxPerEvent: 1 },
          "ottie.decide": { description: "decide" },
        },
      },
      callbacks: {
        onHostAction: (action, params) => {
          calls.push({ action, params });
          return next();
        },
        onAsyncFrame: (f) => asyncFrames.push(f),
      },
    });
    let frame = runtime.updateSource(SRC).frame!;

    // 1. Async success: awaited value reaches the guest and re-renders via onAsyncFrame.
    next = () => new Promise((r) => setTimeout(() => r({ decisionId: "d1" }), 5));
    frame = runtime.dispatch(button(frame, "ask")).frame!;
    expect(text(frame, "p")).toBe("sending");
    expect(calls).toEqual([{ action: "ottie.ask", params: { text: "hi" } }]);
    await new Promise((r) => setTimeout(r, 20));
    expect(text(asyncFrames.at(-1), "p")).toBe('ok:{"decisionId":"d1"}');
    expect(text(runtime.frame, "p")).toBe('ok:{"decisionId":"d1"}');

    // 2. Host rejection becomes { ok: false, error }.
    next = () => Promise.reject(new Error("Too many requests"));
    runtime.dispatch(button(runtime.frame!, "ask"));
    await tick();
    expect(text(runtime.frame, "p")).toBe("err:Too many requests");

    // 3. Sync throw also resolves the guest promise (and is still reported as a host callback error).
    next = () => {
      throw new Error("boom");
    };
    const thrown = runtime.dispatch(button(runtime.frame!, "ask"));
    expect(thrown.diagnostics.some((d) => /Host callback error: boom/.test(d.message))).toBe(true);
    await tick();
    expect(text(runtime.frame, "p")).toBe("err:boom");

    // 4. Undeclared action: rejected synchronously by manifest validation, never reaches the host.
    const before = calls.length;
    const bad = runtime.dispatch(button(runtime.frame!, "bad"));
    expect(calls.length).toBe(before);
    expect(text(bad.frame, "p")).toBe('err:host.invoke("ottie.unknown") is not declared in HostManifest');

    // 5. Per-event limits: the second ask in one event is rate limited.
    next = () => "ok";
    runtime.dispatch(button(runtime.frame!, "twice"));
    await tick();
    expect(calls.length).toBe(before + 1);
    expect(text(runtime.frame, "q")).toBe('true/false:host.invoke("ottie.ask") exceeded per-event action limit');

    // 6. Non-JSON results are reported as errors to awaiting code.
    next = () => ({ big: BigInt(1) });
    runtime.dispatch(button(runtime.frame!, "ask"));
    await tick();
    expect(text(runtime.frame, "p")).toBe("err:Host action result is not JSON-serializable");

    // 7. Fire-and-forget usage (ignoring the returned promise) keeps working.
    next = () => undefined;
    runtime.dispatch(button(runtime.frame!, "fire"));
    expect(calls.at(-1)).toEqual({ action: "ottie.decide", params: { title: "T" } });
    await tick();
    runtime.dispose();
  });

  it("resolves host.invoke() outside user events with { ok: false } and drops results after disposal", async () => {
    let resolveLater: (v: unknown) => void = () => {};
    const asyncFrames: unknown[] = [];
    const runtime = new SproutRuntime({
      messageId: "msg_invoke_dispose",
      components: TEST_COMPONENTS,
      actor: AUTHOR_ACTOR,
      pool: null,
      callbacks: {
        onHostAction: () => new Promise((r) => (resolveLater = r)),
        onAsyncFrame: (f) => asyncFrames.push(f),
      },
    });
    const res = runtime.updateSource(`
      export default function App() {
        const [s, setS] = useState("idle");
        useEffect(() => { host.invoke("x").then((r) => setS("effect:" + r.ok)); }, []);
        return <div><p>{s}</p><button onClick={async () => { const r = await host.invoke("x"); setS("click:" + r.ok); }}>go</button></div>;
      }
    `);
    expect(res.frame!.diagnostics?.some((d) => d.code === "ORIGIN_DENIED")).toBe(true);
    const btn = findV2ByTag(res.frame!.root, "button")!;
    // The denied effect call settles on the next drain (this dispatch).
    expect(text(runtime.dispatch(btn.events!.click!).frame, "p")).toBe("effect:false");
    runtime.dispose();
    resolveLater({ late: true });
    await tick();
    expect(asyncFrames).toHaveLength(0);
  });
});
