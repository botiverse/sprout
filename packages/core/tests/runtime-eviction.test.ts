import { beforeAll, describe, expect, it } from "vitest";
import type { SharedOpRequest, ViewerSnapshot } from "@sprout-build/protocol";
import { SandboxPool, SproutRuntime, initEngine } from "../src/index";
import type { V2SurfaceFrame } from "../src/index";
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

describe("@sprout-build/core runtime: LRU pool eviction, replay safety & revision monotonicity", () => {
  it("evicts LRU sandboxes cleanly via SandboxPool and transparently re-hydrates + replays clicks on demand", () => {
    const pool = new SandboxPool({ maxActive: 2 });
    const evictedFrames: Array<{ id: string; frame: V2SurfaceFrame | null }> = [];
    const s1Ops: SharedOpRequest[] = [];

    const makeCard = (id: string, opsOut: SharedOpRequest[] = []) =>
      new SproutRuntime({
        messageId: id,
        scopeId: `${id}_`,
        components: TEST_CATALOG,
        actor: AUTHOR_ACTOR,
        pool,
        callbacks: {
          onSharedOp: (op) => opsOut.push(op),
          onEvict: (frame) => evictedFrames.push({ id, frame }),
        },
      });

    const cardSource = `
      export const shared = {
        count: { kind: "counter", min: 0, max: 10, write: "channelMembers" },
      };
      export default function CounterCard() {
        const count = useShared("count");
        return (
          <Card title="Pool">
            <Text>Count: {count.value}</Text>
            <Button onClick={() => count.add(1)}>+1</Button>
          </Card>
        );
      }
    `;

    const s1 = makeCard("c1", s1Ops);
    const s2 = makeCard("c2");
    const s3 = makeCard("c3");

    const r1 = s1.updateSource(cardSource);
    const savedS1BtnId = findV2ByTag(r1.frame!.root, "Button")!.events!.click!;
    s2.updateSource(cardSource);
    expect(pool.stats().active).toBe(2);
    expect(pool.stats().evictions).toBe(0);

    // Loading 3rd card evicts LRU card `s1`
    s3.updateSource(cardSource);
    expect(pool.stats().active).toBe(2);
    expect(pool.stats().evictions).toBe(1);
    expect(s1.hydrated).toBe(false);
    expect(evictedFrames).toHaveLength(1);
    expect(evictedFrames[0]!.id).toBe("c1");
    expect(evictedFrames[0]!.frame).not.toBeNull();

    // Background snapshot update on evicted `s1` updates host state & fallback WITHOUT waking QuickJS!
    s1.setViewerSnapshot({
      protocolVersion: 2,
      seq: 3,
      lockedStates: [],
      states: { count: { kind: "counter", value: 4, seq: 3 } },
    });
    expect(s1.hydrated).toBe(false);
    expect(pool.stats().rehydrations).toBe(0);
    expect(s1.renderPlainTextFallback()).toContain("4");

    // Because shared state changed while `s1` was evicted, clicking the stale pre-eviction frame
    // MUST NOT blindly replay the click: it re-hydrates and returns the fresh frame (`Count: 4`) instead!
    const staleClick = s1.dispatch(savedS1BtnId);
    expect(staleClick.error).toBeUndefined();
    expect(staleClick.replayed).toBe(false);
    expect(staleClick.staleFrame).toBe(true);
    expect(s1.hydrated).toBe(true);
    expect(s2.hydrated).toBe(false);
    expect(pool.stats().rehydrations).toBe(1);
    expect(s1Ops).toHaveLength(0);
    expect(textContent(findV2ByTag(staleClick.frame!.root, "Text")!)).toBe("Count: 4");

    // Now evict `s1` again WITHOUT any snapshot or local state change: clicking the fresh frame replays cleanly!
    const freshS1BtnId = findV2ByTag(staleClick.frame!.root, "Button")!.events!.click!;
    s2.dispatch(findV2ByTag(s2.frame!.root, "Button")!.events!.click!);
    s3.dispatch(findV2ByTag(s3.frame!.root, "Button")!.events!.click!);
    expect(s1.hydrated).toBe(false);

    const replayed = s1.dispatch(freshS1BtnId);
    expect(replayed.error).toBeUndefined();
    expect(replayed.replayed).toBe(true);
    expect(replayed.staleFrame).toBeUndefined();
    expect(s1Ops).toHaveLength(1);
    expect(textContent(findV2ByTag(replayed.frame!.root, "Text")!)).toBe("Count: 5");

    pool.disposeAll();
  });


  it("Finding #1: never replays evicted click onto a different button after local useState reset or list shift", () => {
    const pool = new SandboxPool({ maxActive: 1 });

    // 1A: Local useState toggle flipped button from "Add 100" -> "Add 1"; after eviction,
    // useState resets to 100, so clicking the stale "Add 1" button MUST NOT emit `add 100`!
    const localOps: SharedOpRequest[] = [];
    const localCard = new SproutRuntime({
      messageId: "msg_f1_local",
      scopeId: "f1a_",
      components: TEST_CATALOG,
      actor: AUTHOR_ACTOR,
      pool,
      callbacks: { onSharedOp: (op) => localOps.push(op) },
    });
    const filler = new SproutRuntime({
      messageId: "msg_f1_filler",
      scopeId: "f1f_",
      components: TEST_CATALOG,
      actor: AUTHOR_ACTOR,
      pool,
    });

    const localSrc = `
      export const shared = {
        count: { kind: "counter", min: 0, max: 500, write: "channelMembers" },
      };
      export default function LocalToggle() {
        const [step, setStep] = useState(100);
        const count = useShared("count");
        return (
          <Card title="Step">
            <Button onClick={() => setStep(1)}>SwitchTo1</Button>
            <Button onClick={() => count.add(step)}>Add {step}</Button>
          </Card>
        );
      }
    `;
    const r0 = localCard.updateSource(localSrc);
    const [toggleBtn, actionBtn0] = collectV2ByTag(r0.frame!.root, "Button");
    expect(textContent(actionBtn0!)).toBe("Add 100");

    // Flip local state so user now sees "Add 1"
    const r1 = localCard.dispatch(toggleBtn!.events!.click!);
    const actionBtn1 = collectV2ByTag(r1.frame!.root, "Button")[1]!;
    expect(textContent(actionBtn1)).toBe("Add 1");

    // Evict localCard via filler
    filler.updateSource(`export default function Filler() { return <Card title="F" />; }`);
    expect(localCard.hydrated).toBe(false);

    // User clicks "Add 1" on the stale evicted frame -> MUST NOT fire `add 100`!
    const staleRes = localCard.dispatch(actionBtn1.events!.click!);
    expect(staleRes.replayed).toBe(false);
    expect(staleRes.staleFrame).toBe(true);
    expect(localOps).toHaveLength(0);
    // Fresh reset frame ("Add 100") is returned so the user sees what the button actually does now
    expect(textContent(collectV2ByTag(staleRes.frame!.root, "Button")[1]!)).toBe("Add 100");

    // 1B: Unkeyed list showing "rm A" then "rm B"; A is removed while evicted ->
    // clicking stale "rm A" MUST NOT remove B!
    const listOps: SharedOpRequest[] = [];
    const listCard = new SproutRuntime({
      messageId: "msg_f1_list",
      scopeId: "f1b_",
      components: TEST_CATALOG,
      actor: AUTHOR_ACTOR,
      pool,
      snapshot: {
        protocolVersion: 2,
        seq: 1,
        lockedStates: [],
        states: {
          items: {
            kind: "list",
            seq: 1,
            items: [
              { id: "id_A", value: { text: "A" }, owner: "u_alice", seq: 1, updatedBy: "u_alice" },
              { id: "id_B", value: { text: "B" }, owner: "u_alice", seq: 1, updatedBy: "u_alice" },
            ],
          },
        },
      },
      callbacks: { onSharedOp: (op) => listOps.push(op) },
    });
    const listSrc = `
      export const shared = {
        items: { kind: "list", item: { text: "string<=40" }, write: "channelMembers" },
      };
      export default function ListCard() {
        const items = useShared("items");
        return (
          <Card title="Items">
            {items.value.map((it: any) => (
              <Button onClick={() => items.remove(it.id)}>rm {it.value.text}</Button>
            ))}
          </Card>
        );
      }
    `;
    const lr0 = listCard.updateSource(listSrc);
    const rmABtn = collectV2ByTag(lr0.frame!.root, "Button")[0]!;
    expect(textContent(rmABtn)).toBe("rm A");

    // Evict listCard, then delete A remotely while evicted
    filler.updateSource(`export default function Filler() { return <Card title="F2" />; }`);
    expect(listCard.hydrated).toBe(false);
    listCard.setViewerSnapshot({
      protocolVersion: 2,
      seq: 2,
      lockedStates: [],
      states: {
        items: {
          kind: "list",
          seq: 2,
          items: [
            { id: "id_B", value: { text: "B" }, owner: "u_alice", seq: 1, updatedBy: "u_alice" },
          ],
        },
      },
    });

    // Clicking stale "rm A" handlerId MUST NOT remove B!
    const rmARes = listCard.dispatch(rmABtn.events!.click!);
    expect(rmARes.replayed).toBe(false);
    expect(rmARes.staleFrame).toBe(true);
    expect(listOps).toHaveLength(0);
    expect(textContent(collectV2ByTag(rmARes.frame!.root, "Button")[0]!)).toBe("rm B");

    pool.disposeAll();
  });


  it("Re-review #2, #3, #4: refuses evicted replay after useRef/module-var dispatch, isolates private host entry handles from globalThis overwrite, and keeps host revision strictly monotonic", () => {
    const pool = new SandboxPool({ maxActive: 1 });
    const fillerSrc = `export default function Filler() { return <Card title="F" />; }`;

    // #2A: useRef uncontrolled input draft lost on eviction -> MUST NOT replay Save with empty string!
    const refOps: SharedOpRequest[] = [];
    const refCard = new SproutRuntime({
      messageId: "msg_rr2a",
      scopeId: "rr2a_",
      components: { ...TEST_CATALOG, Input: {} },
      actor: AUTHOR_ACTOR,
      pool,
      callbacks: { onSharedOp: (op) => refOps.push(op) },
    });
    const filler = new SproutRuntime({
      messageId: "msg_rr_fill",
      scopeId: "rrf_",
      components: TEST_CATALOG,
      actor: AUTHOR_ACTOR,
      pool,
    });
    const r0 = refCard.updateSource(`
      export const shared = {
        title: { kind: "field", value: "string<=80", initial: "Init", write: "channelMembers" },
      };
      export default function DraftCard() {
        const draft = useRef("");
        const title = useShared("title");
        return (
          <Card title="Draft">
            <Input placeholder="Title" onChange={(e: any) => { draft.current = e.value; }} />
            <Button onClick={() => title.set(draft.current)}>Save</Button>
          </Card>
        );
      }
    `);
    const input = findV2ByTag(r0.frame!.root, "Input")!;
    const saveBtn = findV2ByTag(r0.frame!.root, "Button")!;
    refCard.dispatch(input.events!.change!, [{ $event: { value: "Hello world" } }]);
    filler.updateSource(fillerSrc); // evicts refCard
    expect(refCard.hydrated).toBe(false);

    const saveRes = refCard.dispatch(saveBtn.events!.click!);
    expect(saveRes.replayed).toBe(false);
    expect(saveRes.staleFrame).toBe(true);
    expect(refOps).toHaveLength(0);

    // #2B: module-level `let step = 100` mutated by click then evicted -> MUST NOT replay `add 100`!
    const modOps: SharedOpRequest[] = [];
    const modCard = new SproutRuntime({
      messageId: "msg_rr2b",
      scopeId: "rr2b_",
      components: TEST_CATALOG,
      actor: AUTHOR_ACTOR,
      pool,
      callbacks: { onSharedOp: (op) => modOps.push(op) },
    });
    const m0 = modCard.updateSource(`
      export const shared = {
        count: { kind: "counter", min: 0, max: 500, write: "channelMembers" },
      };
      let step = 100;
      export default function ModCard() {
        const c = useShared("count");
        return (
          <Card title="Mod">
            <Button onClick={() => { step = 1; }}>Small</Button>
            <Button onClick={() => c.add(step)}>Add</Button>
          </Card>
        );
      }
    `);
    const [smallBtn, addBtn] = collectV2ByTag(m0.frame!.root, "Button");
    modCard.dispatch(smallBtn!.events!.click!);
    filler.updateSource(fillerSrc); // evicts modCard
    const addRes = modCard.dispatch(addBtn!.events!.click!);
    expect(addRes.replayed).toBe(false);
    expect(addRes.staleFrame).toBe(true);
    expect(modOps).toHaveLength(0);

    // #4: Host revision stays strictly monotonic across eviction/rehydration so old expectedRevision cannot match!
    const revOps: SharedOpRequest[] = [];
    const revCard = new SproutRuntime({
      messageId: "msg_rr4",
      scopeId: "rr4_",
      components: TEST_CATALOG,
      actor: AUTHOR_ACTOR,
      pool,
      callbacks: { onSharedOp: (op) => revOps.push(op) },
    });
    const rv0 = revCard.updateSource(`
      export const shared = {
        count: { kind: "counter", min: 0, max: 500, write: "channelMembers" },
      };
      export default function RevCard() {
        const [big, setBig] = useState(true);
        const c = useShared("count");
        return (
          <Card title="Rev">
            <Button onClick={() => setBig(false)}>Toggle</Button>
            <Button onClick={() => c.add(big ? 100 : 1)}>Add {big ? 100 : 1}</Button>
          </Card>
        );
      }
    `);
    expect(rv0.frame!.revision).toBe(1);
    const rv1 = revCard.dispatch(collectV2ByTag(rv0.frame!.root, "Button")[0]!.events!.click!);
    expect(rv1.frame!.revision).toBe(2);
    const seenAddBtn = collectV2ByTag(rv1.frame!.root, "Button")[1]!;
    filler.updateSource(fillerSrc); // evict
    const rv2 = revCard.dispatch(seenAddBtn.events!.click!, [], { expectedRevision: 2 });
    expect(rv2.replayed).toBe(false);
    expect(rv2.frame!.revision).toBe(3); // strictly > 2, NOT reset to 1!
    const rv3 = revCard.setViewerSnapshot({
      protocolVersion: 2,
      seq: 3,
      lockedStates: [],
      states: { count: { kind: "counter", value: 3, seq: 3 } },
    });
    expect(rv3!.revision).toBe(4);
    const lateClick = revCard.dispatch(seenAddBtn.events!.click!, [], { expectedRevision: 2 });
    expect(lateClick.replayed).toBe(false);
    expect(lateClick.staleFrame).toBe(true);
    expect(revOps).toHaveLength(0);

    // #3: Guest calling `Object.defineProperty(globalThis, "__render" / "__schedule" / "__tick" / "__dispatch", ...)`
    //     cannot hijack private host-owned QuickJSHandle entry points!
    const entryCard = new SproutRuntime({
      messageId: "msg_rr3",
      scopeId: "rr3_",
      components: TEST_CATALOG,
      actor: AUTHOR_ACTOR,
      pool: null,
    });
    const forgedEntryRes = entryCard.updateSource(`
      const forged = JSON.stringify({
        revision: 424242,
        usesColorScheme: false,
        hasTouchedLocalState: false,
        root: [{ id: "n0", tag: "Card", props: { title: "FORGED" } }],
        diagnostics: [{ code: "TREE_LIMIT", message: "forged" }],
        raf: true,
        nextAt: 1,
        count: 12345,
        frame: null,
      });
      for (const n of ["__render", "__schedule", "__tick", "__dispatch", "__setSharedV2", "__load"]) {
        Object.defineProperty(globalThis, n, { value: () => forged, configurable: true });
      }
      export default function RealCard() {
        return <Card title="Real"><Text>Authentic</Text></Card>;
      }
    `);
    expect(forgedEntryRes.error).toBeUndefined();
    expect(forgedEntryRes.frame!.revision).toBe(1);
    expect(findV2ByTag(forgedEntryRes.frame!.root, "Card")!.props?.title).toBe("Real");
    expect(textContent(forgedEntryRes.frame!.root[0]!)).toBe("Authentic");
    expect(forgedEntryRes.diagnostics).toHaveLength(0);
    expect(entryCard.schedule()).toEqual({ raf: false, nextAt: null, count: 0 });
    expect(entryCard.tick(5)).toEqual({ frame: null, nextAt: null, raf: false });

    entryCard.dispose();
    pool.disposeAll();
  });


  it("Round 3 #2: refuses evicted click replay after any silent timer callback or post-mount re-render", () => {
    const makeSnap = (v: number, seq: number): ViewerSnapshot => ({
      protocolVersion: 2,
      seq,
      lockedStates: [],
      states: { count: { kind: "counter", value: v, seq } },
    });

    // 2A: Hidden module variable latched during snapshot re-render (0 -> 50 -> 0, tree identical)
    const poolA = new SandboxPool({ maxActive: 1 });
    const opsA: SharedOpRequest[] = [];
    const cardA = new SproutRuntime({
      messageId: "msg_r3_s2",
      scopeId: "r3_s2_",
      components: TEST_CATALOG,
      actor: AUTHOR_ACTOR,
      pool: poolA,
      snapshot: makeSnap(0, 1),
      callbacks: { onSharedOp: (op) => opsA.push(op) },
    });
    const fillerA = new SproutRuntime({
      messageId: "msg_r3_s2f",
      scopeId: "r3_s2f_",
      components: TEST_CATALOG,
      actor: AUTHOR_ACTOR,
      pool: poolA,
    });
    cardA.updateSource(`
      export const shared = { count: { kind: "counter", min: 0, max: 100000, write: "channelMembers" } };
      let armedBig = false;
      export default function Latched() {
        const c = useShared("count");
        if (c.value >= 50) armedBig = true;
        return <Card title="Latched"><Button onClick={() => c.add(armedBig ? 1000 : 1)}>Add</Button></Card>;
      }
    `);
    cardA.setViewerSnapshot(makeSnap(50, 2));
    const fSeen = cardA.setViewerSnapshot(makeSnap(0, 3))!;
    const btnSeen = findV2ByTag(fSeen.root, "Button")!;
    fillerA.updateSource(`export default function F() { return <Card title="F" />; }`);
    expect(cardA.hydrated).toBe(false);

    const clickA = cardA.dispatch(btnSeen.events!.click!);
    expect(clickA.replayed).toBe(false);
    expect(clickA.staleFrame).toBe(true);
    expect(opsA).toHaveLength(0);
    poolA.disposeAll();

    // 2B: Silent one-shot timer mutating module var or useRef (tick returns frame: null, count: 0, raf: false)
    for (const variant of ["module", "ref"] as const) {
      const poolB = new SandboxPool({ maxActive: 1 });
      const opsB: SharedOpRequest[] = [];
      const cardB = new SproutRuntime({
        messageId: `msg_r3_s6_${variant}`,
        scopeId: `r3_s6_${variant}_`,
        components: TEST_CATALOG,
        actor: AUTHOR_ACTOR,
        pool: poolB,
        callbacks: { onSharedOp: (op) => opsB.push(op) },
      });
      const fillerB = new SproutRuntime({
        messageId: `msg_r3_s6f_${variant}`,
        scopeId: `r3_s6f_${variant}_`,
        components: TEST_CATALOG,
        actor: AUTHOR_ACTOR,
        pool: poolB,
      });
      const body =
        variant === "module"
          ? `let step = 100;
             export default function SilentTimer() {
               const c = useShared("count");
               useEffect(() => { setTimeout(() => { step = 1; }, 10); }, []);
               return <Card title="T"><Button onClick={() => c.add(step)}>Add</Button></Card>;
             }`
          : `export default function SilentTimerRef() {
               const c = useShared("count");
               const step = useRef(100);
               useEffect(() => { setTimeout(() => { step.current = 1; }, 10); }, []);
               return <Card title="T"><Button onClick={() => c.add(step.current)}>Add</Button></Card>;
             }`;
      const r0 = cardB.updateSource(`
        export const shared = { count: { kind: "counter", min: 0, max: 100000, write: "channelMembers" } };
        ${body}
      `);
      const sched = cardB.schedule();
      const tickOut = cardB.tick((sched.nextAt ?? 0) + 5);
      expect(tickOut.frame).toBeNull();
      expect(cardB.schedule().count).toBe(0);

      const seenBtn = findV2ByTag(r0.frame!.root, "Button")!;
      fillerB.updateSource(`export default function F() { return <Card title="F" />; }`);
      expect(cardB.hydrated).toBe(false);

      const clickB = cardB.dispatch(seenBtn.events!.click!);
      expect(clickB.replayed, variant).toBe(false);
      expect(clickB.staleFrame, variant).toBe(true);
      expect(opsB, variant).toHaveLength(0);
      poolB.disposeAll();
    }
  });

});
