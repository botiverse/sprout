import { beforeAll, describe, expect, it } from "vitest";
import { applySharedOp, createInitialSnapshot, projectSnapshotForViewer } from "@sprout-build/protocol";
import type { SharedOpRequest, ViewerSnapshot } from "@sprout-build/protocol";
import { SandboxPool, SproutRuntime, initEngine } from "../src/index";
import {
  AUTHOR_ACTOR,
  TEST_COMPONENTS as TEST_CATALOG,
  collectV2ByTag,
  findV2ByTag,
  textContent,
} from "./helpers";

beforeAll(async () => {
  await initEngine();
});

describe("@sprout-build/core runtime: callback isolation, scoped rollback & per-phase CPU budgets", () => {
  it("Round 3 #3 & Small #1: isolates throwing host callbacks per callback and stops flushing after dispose()", () => {
    // #3: Throwing on 1st of 3 `onSharedOp` callbacks must NOT throw out of `dispatch()` or drop remaining ops/openLink
    const wire: string[] = [];
    const links: string[] = [];
    const errorLogs: string[] = [];
    let invocations = 0;

    const rt = new SproutRuntime({
      messageId: "msg_r3_f1",
      components: TEST_CATALOG,
      actor: AUTHOR_ACTOR,
      pool: null,
      callbacks: {
        onSharedOp: (w) => {
          invocations++;
          if (invocations === 1) throw new Error("transport hiccup");
          wire.push(w.opId);
        },
        onOpenLink: (u) => links.push(u),
        onLog: (lvl, msg) => {
          if (lvl === "error") errorLogs.push(msg);
        },
      },
    });
    const r0 = rt.updateSource(`
      export const shared = { count: { kind: "counter", min: 0, max: 100, write: "channelMembers" } };
      export default function Multi() {
        const c = useShared("count");
        return (
          <Card title="M">
            <Text>{c.value}</Text>
            <Button onClick={() => { c.add(1); c.add(1); c.add(1); host.openLink("https://example.com/"); }}>Go</Button>
          </Card>
        );
      }
    `);
    const goBtn = findV2ByTag(r0.frame!.root, "Button")!;
    const res = rt.dispatch(goBtn.events!.click!);
    expect(res.replayed).toBe(true);
    expect(res.error).toBeUndefined();
    expect(invocations).toBe(3);
    expect(wire).toHaveLength(2);
    expect(links).toEqual(["https://example.com/"]);
    expect(rt.getPendingOps()).toHaveLength(3);
    expect(res.diagnostics.some((d) => d.code === "RUNTIME_ERROR" && d.message.includes("transport hiccup"))).toBe(true);
    expect(errorLogs.some((m) => m.includes("transport hiccup"))).toBe(true);
    rt.dispose();

    // Small #1: `dispose()` called during `onSharedOp` stops remaining `onSharedOp` / `onLocalOpRejected` / `onOpenLink` / `onDraft` / `onDelayedRemoveQueued`
    const events: string[] = [];
    let rtDisp!: SproutRuntime;
    rtDisp = new SproutRuntime({
      messageId: "msg_r3_d4",
      components: TEST_CATALOG,
      actor: AUTHOR_ACTOR,
      pool: null,
      delayedRemoveMs: 5_000,
      snapshot: {
        protocolVersion: 2,
        seq: 1,
        lockedStates: [],
        states: {
          items: {
            kind: "list",
            seq: 1,
            items: [{ id: "i1", value: { text: "one" }, owner: "u_alice", seq: 1, updatedBy: "u_alice" }],
          },
          count: { kind: "counter", value: 0, seq: 1 },
        },
      },
      callbacks: {
        onSharedOp: (w) => {
          events.push(`wire:${w.state}.${w.op.type}`);
          rtDisp.dispose();
        },
        onDelayedRemoveQueued: () => events.push("queued"),
        onDraft: () => events.push("draft"),
        onOpenLink: () => events.push("link"),
        onLocalOpRejected: () => events.push("rejected"),
      },
    });
    const rDisp = rtDisp.updateSource(`
      export const shared = {
        items: { kind: "list", item: { text: "string<=40" }, write: "channelMembers" },
        count: { kind: "counter", min: 0, max: 9, write: "channelMembers" },
      };
      export default function DispMidFlush() {
        const items = useShared("items");
        const c = useShared("count");
        return (
          <Card title="D">
            <Button onClick={() => {
              c.add(1);
              items.remove("i1");
              host.chat.draft("d");
              host.openLink("https://example.com/");
              c.add(100);
              c.add(1);
            }}>Go</Button>
          </Card>
        );
      }
    `);
    rtDisp.dispatch(findV2ByTag(rDisp.frame!.root, "Button")!.events!.click!);
    expect(events).toEqual(["wire:count.add", "wire:items.remove"]);
  });

  it("Round 3 #4: scoped rollback preserves authoritative host snapshot/confirm delivered via onLog when handler throws or hangs", () => {
    const snapT = (v: number, seq: number, tseq: number): ViewerSnapshot => ({
      protocolVersion: 2,
      seq,
      lockedStates: [],
      states: {
        count: { kind: "counter", value: v, seq },
        title: { kind: "field", value: `T${tseq}`, seq: tseq, updatedBy: "u_bob" },
      },
    });

    for (const mode of ["throw", "hang"] as const) {
      for (const via of ["snapshot", "confirm"] as const) {
        const wire: SharedOpRequest[] = [];
        let rt!: SproutRuntime;
        rt = new SproutRuntime({
          messageId: `msg_r3_a_${mode}_${via}`,
          components: TEST_CATALOG,
          actor: AUTHOR_ACTOR,
          pool: null,
          budgetMs: 40,
          snapshot: snapT(5, 5, 2),
          callbacks: {
            onSharedOp: (w) => wire.push(w),
            onLog: (_lvl, m) => {
              if (m !== "deliver") return;
              if (via === "snapshot") rt.setViewerSnapshot(snapT(50, 9, 8));
              else rt.confirmSharedOp(wire[0]!.opId, snapT(50, 9, 8));
            },
          },
        });
        const r0 = rt.updateSource(`
          export const shared = {
            count: { kind: "counter", min: 0, max: 100000, write: "channelMembers" },
            title: { kind: "field", value: "string<=80", initial: "Init", write: "channelMembers", conflictMode: "ifSeq" },
          };
          export default function A() {
            const c = useShared("count");
            const t = useShared("title");
            return (
              <Card title="A">
                <Text>{c.value}</Text>
                <Button onClick={() => c.add(1)}>add</Button>
                <Button onClick={() => {
                  c.add(7);
                  console.log("deliver");
                  ${mode === "throw" ? 'throw new Error("boom");' : "while (true) {}"}
                }}>fail</Button>
                <Button onClick={() => t.set("new")}>title</Button>
              </Card>
            );
          }
        `);
        const [addBtn, failBtn, titleBtn] = collectV2ByTag(r0.frame!.root, "Button");
        rt.dispatch(addBtn!.events!.click!);
        expect(rt.projectedSnapshot.seq).toBe(5);
        expect(rt.getPendingOps()).toHaveLength(1);

        const failRes = rt.dispatch(failBtn!.events!.click!);
        expect(failRes.error?.code).toBe(mode === "throw" ? "RUNTIME_ERROR" : "INTERRUPTED");
        // The failing dispatch's own `c.add(7)` MUST be rolled back, while the host's authoritative
        // `seq=9, count=50, title.seq=8` (and confirm of the prior op) MUST survive!
        const expectedVal = via === "confirm" ? 50 : 51;
        const expectedPending = via === "confirm" ? 0 : 1;
        expect(rt.projectedSnapshot.seq, `${mode}.${via}`).toBe(9);
        expect((rt.projectedSnapshot.states.count as { value: number }).value, `${mode}.${via}`).toBe(expectedVal);
        expect(rt.getPendingOps(), `${mode}.${via}`).toHaveLength(expectedPending);

        if (mode === "throw") {
          expect(textContent(findV2ByTag(failRes.frame!.root, "Text")!)).toBe(String(expectedVal));
          rt.dispatch(titleBtn!.events!.click!);
          const lastWire = wire[wire.length - 1]!;
          expect(lastWire.state).toBe("title");
          expect(lastWire.ifSeq).toBe(8);
        } else {
          // After INTERRUPTED sandbox invalidation, re-hydrating reflects the authoritative seq 9 state.
          const rehyd = rt.dispatch(titleBtn!.events!.click!);
          expect(textContent(findV2ByTag(rehyd.frame!.root, "Text")!)).toBe(String(expectedVal));
        }
        rt.dispose();
      }
    }
  });

  it("Round 3 Small #2 (2d): coalesces local-echo confirmSharedOp inside onSharedOp and enforces total per-click CPU budget", () => {
    // Fast card emitting 16 ops with synchronous local-echo confirmSharedOp coalesces into ONE post-flush render!
    let serverFast = createInitialSnapshot({
      count: { kind: "counter", min: 0, max: 100000, write: "channelMembers" },
    });
    let rendersFast = 0;
    let rtFast!: SproutRuntime;
    rtFast = new SproutRuntime({
      messageId: "msg_r3_2d_fast",
      components: TEST_CATALOG,
      actor: AUTHOR_ACTOR,
      pool: null,
      budgetMs: 40,
      callbacks: {
        onSharedOp: (w) => {
          const applied = applySharedOp(rtFast.declaration.shared, serverFast, w, {
            ...AUTHOR_ACTOR,
            timestamp: 1,
          });
          if (applied.ok) {
            serverFast = applied.snapshot;
            rtFast.confirmSharedOp(
              w.opId,
              projectSnapshotForViewer(rtFast.declaration.shared, serverFast, {
                viewerId: AUTHOR_ACTOR.actorId,
                isAuthor: true,
                isAgent: false,
              }),
            );
          }
        },
        onLog: (_lvl, m) => {
          if (m === "render") rendersFast++;
        },
      },
    });
    const rFast0 = rtFast.updateSource(`
      export const shared = { count: { kind: "counter", min: 0, max: 100000, write: "channelMembers" } };
      export default function FastEcho() {
        const c = useShared("count");
        console.log("render");
        return (
          <Card title="F">
            <Text>{c.value}/{c.pending ? "p" : "c"}</Text>
            <Button onClick={() => { for (let i = 0; i < 16; i++) c.add(1); }}>Go</Button>
          </Card>
        );
      }
    `);
    rendersFast = 0;
    const fastRes = rtFast.dispatch(findV2ByTag(rFast0.frame!.root, "Button")!.events!.click!);
    expect(fastRes.error).toBeUndefined();
    expect(rtFast.getPendingOps()).toHaveLength(0);
    expect(textContent(findV2ByTag(fastRes.frame!.root, "Text")!)).toBe("16/c");
    // 1 optimistic render + 1 coalesced post-flush render = 2 total (NOT 17!).
    expect(rendersFast).toBe(2);
    rtFast.dispose();

    // Slow-render card (30ms per render) with 16 local-echo ops coalesces 17 renders down to 2 (~60ms, NOT 541ms!)
    // without falsely interrupting or invalidating a live sandbox whose per-phase render is under budgetMs.
    let serverSlow = createInitialSnapshot({
      count: { kind: "counter", min: 0, max: 100000, write: "channelMembers" },
    });
    let slowRenders = 0;
    let rtSlow!: SproutRuntime;
    rtSlow = new SproutRuntime({
      messageId: "msg_r3_2d_slow",
      components: TEST_CATALOG,
      actor: AUTHOR_ACTOR,
      pool: null,
      budgetMs: 40,
      callbacks: {
        onLog: (_lvl, m) => {
          if (m === "render") slowRenders++;
        },
        onSharedOp: (w) => {
          const applied = applySharedOp(rtSlow.declaration.shared, serverSlow, w, {
            ...AUTHOR_ACTOR,
            timestamp: 1,
          });
          if (applied.ok) {
            serverSlow = applied.snapshot;
            rtSlow.confirmSharedOp(
              w.opId,
              projectSnapshotForViewer(rtSlow.declaration.shared, serverSlow, {
                viewerId: AUTHOR_ACTOR.actorId,
                isAuthor: true,
                isAgent: false,
              }),
            );
          }
        },
      },
    });
    const rSlow0 = rtSlow.updateSource(`
      export const shared = { count: { kind: "counter", min: 0, max: 100000, write: "channelMembers" } };
      let first = true;
      export default function SlowEcho() {
        const c = useShared("count");
        if (!first) { const t = Date.now(); while (Date.now() - t < 20) {} }
        first = false;
        console.log("render");
        return (
          <Card title="S">
            <Text>{c.value}</Text>
            <Button onClick={() => { for (let i = 0; i < 16; i++) c.add(1); }}>Go</Button>
          </Card>
        );
      }
    `);
    slowRenders = 0;
    const slowRes = rtSlow.dispatch(findV2ByTag(rSlow0.frame!.root, "Button")!.events!.click!);
    expect(slowRes.error).toBeUndefined();
    expect(slowRenders).toBe(2);
    expect(rtSlow.hydrated).toBe(true);
    expect(rtSlow.getPendingOps()).toHaveLength(0);
    rtSlow.dispose();
  });

  it("Round 4 #2, #3, #4, #5: per-phase rehydrate/echo budgets, tick catch guard, exotic thrown values, and mid-flush eviction", () => {
    const makeSnap = (v: number, seq: number): ViewerSnapshot => ({
      protocolVersion: 2,
      seq,
      lockedStates: [],
      states: { count: { kind: "counter", value: v, seq } },
    });

    // #2A: Re-hydration load + render + handler each get their own `budgetMs` (matching initial `updateSource`),
    //      so an evicted card with L=120ms + R=120ms under budgetMs=180ms NEVER permanently bricks!
    const pool2 = new SandboxPool({ maxActive: 1 });
    const ops2: SharedOpRequest[] = [];
    const card2 = new SproutRuntime({
      messageId: "msg_r4_b1",
      scopeId: "r4_b1_",
      components: TEST_CATALOG,
      actor: AUTHOR_ACTOR,
      pool: pool2,
      budgetMs: 180,
      callbacks: { onSharedOp: (op) => ops2.push(op) },
    });
    const filler2 = new SproutRuntime({
      messageId: "msg_r4_b1f",
      scopeId: "r4_b1f_",
      components: TEST_CATALOG,
      actor: AUTHOR_ACTOR,
      pool: pool2,
    });
    const r2Init = card2.updateSource(`
      export const shared = { count: { kind: "counter", min: 0, max: 1000, write: "channelMembers" } };
      const burn = (ms: number) => { const t = Date.now(); while (Date.now() - t < ms) {} };
      burn(110);
      export default function Heavy() {
        const c = useShared("count");
        burn(110);
        return <Card title="H"><Text>{c.value}</Text><Button onClick={() => c.add(1)}>Add</Button></Card>;
      }
    `);
    expect(r2Init.error).toBeUndefined();
    filler2.updateSource(`export default function F() { return <Card title="F" />; }`);
    expect(card2.hydrated).toBe(false);

    const r2Click = card2.dispatch(findV2ByTag(r2Init.frame!.root, "Button")!.events!.click!);
    expect(r2Click.error).toBeUndefined();
    expect(r2Click.replayed).toBe(true);
    expect(card2.hydrated).toBe(true);
    expect(ops2).toHaveLength(1);
    pool2.disposeAll();

    // #2B: Local-echo confirm render (H=60ms + R=90ms + echo R=90ms under budgetMs=200ms) succeeds & preserves useState!
    let srv2b = 0;
    let rt2b!: SproutRuntime;
    rt2b = new SproutRuntime({
      messageId: "msg_r4_b3",
      components: TEST_CATALOG,
      actor: AUTHOR_ACTOR,
      pool: null,
      budgetMs: 200,
      snapshot: makeSnap(0, 1),
      callbacks: {
        onSharedOp: (w) => {
          srv2b += 1;
          rt2b.confirmSharedOp(w.opId, makeSnap(srv2b, 1 + srv2b));
        },
      },
    });
    const r2bInit = rt2b.updateSource(`
      export const shared = { count: { kind: "counter", min: 0, max: 1000, write: "channelMembers" } };
      const burn = (ms: number) => { const t = Date.now(); while (Date.now() - t < ms) {} };
      export default function EchoState() {
        const c = useShared("count");
        const [n, setN] = useState(0);
        burn(85);
        return <Card title="E"><Text>{c.value}/{n}</Text><Button onClick={() => { burn(55); setN(n + 1); c.add(1); }}>Go</Button></Card>;
      }
    `);
    const r2bClick1 = rt2b.dispatch(findV2ByTag(r2bInit.frame!.root, "Button")!.events!.click!);
    expect(r2bClick1.error).toBeUndefined();
    expect(rt2b.hydrated).toBe(true);
    expect(textContent(findV2ByTag(r2bClick1.frame!.root, "Text")!)).toBe("1/1");
    const r2bClick2 = rt2b.dispatch(findV2ByTag(rt2b.frame!.root, "Button")!.events!.click!);
    expect(r2bClick2.error).toBeUndefined();
    expect(textContent(findV2ByTag(r2bClick2.frame!.root, "Text")!)).toBe("2/2");
    rt2b.dispose();

    // #3: Timer callback mutates hidden module var and triggers a throwing re-render -> catch must set replay guard!
    const pool3 = new SandboxPool({ maxActive: 1 });
    const ops3: SharedOpRequest[] = [];
    const card3 = new SproutRuntime({
      messageId: "msg_r4_g3",
      scopeId: "r4_g3_",
      components: TEST_CATALOG,
      actor: AUTHOR_ACTOR,
      pool: pool3,
      callbacks: { onSharedOp: (op) => ops3.push(op) },
    });
    const filler3 = new SproutRuntime({
      messageId: "msg_r4_g3f",
      scopeId: "r4_g3f_",
      components: TEST_CATALOG,
      actor: AUTHOR_ACTOR,
      pool: pool3,
    });
    const r3Init = card3.updateSource(`
      export const shared = { count: { kind: "counter", min: 0, max: 1000, write: "channelMembers" } };
      let step = 100;
      let boom = false;
      export default function ThrowTick() {
        const c = useShared("count");
        const [, setN] = useState(0);
        useEffect(() => { setTimeout(() => { step = 1; boom = true; setN(1); }, 10); }, []);
        if (boom) { boom = false; throw new Error("transient render error"); }
        return <Card title="G3"><Button onClick={() => c.add(step)}>Add</Button></Card>;
      }
    `);
    const s3 = card3.schedule();
    card3.tick((s3.nextAt ?? 0) + 5);
    filler3.updateSource(`export default function F() { return <Card title="F" />; }`);
    const r3Click = card3.dispatch(findV2ByTag(r3Init.frame!.root, "Button")!.events!.click!);
    expect(r3Click.replayed).toBe(false);
    expect(r3Click.staleFrame).toBe(true);
    expect(ops3).toHaveLength(0);
    pool3.disposeAll();

    // #4: Host callback throwing unprintable values (`Object.create(null)`, throwing `toString`, throwing `message` getter, throwing `Proxy`)
    const exoticFactories: Array<() => unknown> = [
      () => Object.create(null),
      () => ({ toString() { throw new Error("ts"); } }),
      () => {
        const e = new Error("x");
        Object.defineProperty(e, "message", { get() { throw new Error("mg"); } });
        return e;
      },
      () =>
        new Proxy(
          {},
          {
            get() { throw new Error("px"); },
            getPrototypeOf() { throw new Error("gp"); },
          },
        ),
    ];
    for (const makeErr of exoticFactories) {
      let calls = 0;
      let srv = 0;
      let rt4!: SproutRuntime;
      rt4 = new SproutRuntime({
        messageId: "msg_r4_c1",
        components: TEST_CATALOG,
        actor: AUTHOR_ACTOR,
        pool: null,
        snapshot: makeSnap(0, 1),
        callbacks: {
          onSharedOp: (w) => {
            calls++;
            srv++;
            rt4.confirmSharedOp(w.opId, makeSnap(srv, 1 + calls));
            if (calls === 1) throw makeErr();
          },
        },
      });
      const r4Init = rt4.updateSource(`
        export const shared = { count: { kind: "counter", min: 0, max: 100, write: "channelMembers" } };
        export default function Exotic() {
          const c = useShared("count");
          return <Card title="C1"><Text>{c.value}</Text><Button onClick={() => { c.add(1); c.add(1); c.add(1); }}>Go</Button></Card>;
        }
      `);
      const r4Disp = rt4.dispatch(findV2ByTag(r4Init.frame!.root, "Button")!.events!.click!);
      expect(calls).toBe(3);
      expect(rt4.getPendingOps()).toHaveLength(0);
      expect(textContent(findV2ByTag(r4Disp.frame!.root, "Text")!)).toBe("3");
      expect(r4Disp.diagnostics.some((d) => d.code === "RUNTIME_ERROR")).toBe(true);
      rt4.dispose();
    }

    // #5: Eviction during `onSharedOp` after `confirmSharedOp` clears deferred sync and flags `staleFrame`!
    const pool5 = new SandboxPool({ maxActive: 1 });
    let srv5 = 0;
    const other5 = new SproutRuntime({
      messageId: "msg_r4_pf1_o",
      scopeId: "r4_pf1_o_",
      components: TEST_CATALOG,
      actor: AUTHOR_ACTOR,
      pool: pool5,
    });
    let rt5!: SproutRuntime;
    rt5 = new SproutRuntime({
      messageId: "msg_r4_pf1",
      scopeId: "r4_pf1_",
      components: TEST_CATALOG,
      actor: AUTHOR_ACTOR,
      pool: pool5,
      snapshot: makeSnap(0, 1),
      callbacks: {
        onSharedOp: (w) => {
          srv5 += 1;
          rt5.confirmSharedOp(w.opId, makeSnap(srv5, 1 + srv5));
          other5.updateSource(`export default function F() { return <Card title="F" />; }`);
        },
      },
    });
    const r5Init = rt5.updateSource(`
      export const shared = { count: { kind: "counter", min: 0, max: 100, write: "channelMembers" } };
      export default function PF() {
        const c = useShared("count");
        return <Card title="PF"><Text>{c.value}|{c.pending ? "pending" : "settled"}</Text><Button onClick={() => c.add(1)}>Add</Button></Card>;
      }
    `);
    const r5Disp = rt5.dispatch(findV2ByTag(r5Init.frame!.root, "Button")!.events!.click!);
    expect(r5Disp.replayed).toBe(true);
    expect(r5Disp.staleFrame).toBe(true);
    expect(rt5.hydrated).toBe(false);
    expect(rt5.getPendingOps()).toHaveLength(0);
    const r5Next = rt5.dispatch(findV2ByTag(rt5.frame!.root, "Button")!.events!.click!);
    expect(r5Next.replayed).toBe(false);
    expect(r5Next.staleFrame).toBe(true);
    expect(textContent(findV2ByTag(r5Next.frame!.root, "Text")!)).toBe("1|settled");
    pool5.disposeAll();
  });

});
