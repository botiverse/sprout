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

describe("@sprout-build/core runtime: host callbacks, atomic rollback, ifSeq & delayed remove", () => {
  it("Finding #2 & #3: synchronous host callbacks preserve CPU budget & origin, and dispatch failure rolls back all staged ops atomically", () => {
    const emitted: SharedOpRequest[] = [];
    let serverSnap: ReturnType<typeof createInitialSnapshot> | null = null;

    // 2A: Synchronous local-echo `confirmSharedOp` inside `onSharedOp` works cleanly for multi-op clicks
    // AND never disables CPU interrupt budget or resets `origin` for subsequent ops!
    const runtime = new SproutRuntime({
      messageId: "msg_f2_f3",
      components: TEST_CATALOG,
      actor: AUTHOR_ACTOR,
      pool: null,
      budgetMs: 40,
      callbacks: {
        onSharedOp: (wire) => {
          emitted.push(wire);
          serverSnap ??= createInitialSnapshot(runtime.declaration.shared);
          const applied = applySharedOp(runtime.declaration.shared, serverSnap, wire, {
            ...AUTHOR_ACTOR,
            timestamp: 1000,
          });
          if (applied.ok) {
            serverSnap = applied.snapshot;
            runtime.confirmSharedOp(
              wire.opId,
              projectSnapshotForViewer(runtime.declaration.shared, serverSnap, {
                viewerId: AUTHOR_ACTOR.actorId,
                isAuthor: true,
                isAgent: false,
              }),
            );
          }
        },
        onLog: () => {
          // Even a synchronous host call from `onLog` during QuickJS execution must NOT clear the CPU deadline!
          runtime.setViewerSnapshot(runtime.projectedSnapshot);
        },
      },
    });

    const r0 = runtime.updateSource(`
      export const shared = {
        count: { kind: "counter", min: 0, max: 100, write: "channelMembers" },
      };
      export default function App() {
        const count = useShared("count");
        return (
          <Card title="Tx">
            <Text>Count={count.value}|Pending={count.pending ? "Y" : "N"}</Text>
            <Button onClick={() => {
              console.log("reenter");
              count.add(1);
              count.add(1);
            }}>TwoOps</Button>
            <Button onClick={() => {
              console.log("reenter");
              count.add(1);
              count.add(1);
              while (true) {}
            }}>OpsThenHang</Button>
          </Card>
        );
      }
    `);
    expect(r0.error).toBeUndefined();
    const [twoOpsBtn, hangBtn] = collectV2ByTag(r0.frame!.root, "Button");

    // Normal multi-op click with synchronous `onSharedOp -> confirmSharedOp` + `onLog -> setViewerSnapshot`:
    // BOTH ops succeed (origin never reset!), both confirmed cleanly!
    const okRes = runtime.dispatch(twoOpsBtn!.events!.click!);
    expect(okRes.error).toBeUndefined();
    expect(emitted).toHaveLength(2);
    expect(textContent(findV2ByTag(okRes.frame!.root, "Text")!)).toBe("Count=2|Pending=N");

    // Finding #2 + #3: `count.add(1); count.add(1); while (true) {}` with `onLog` re-entry MUST:
    // 1. Interrupt promptly within CPU budget (NOT run 1,287ms or hang!)
    // 2. Emit ZERO new wire ops and leave ZERO pending ops (atomic rollback!)
    const beforeHangOps = emitted.length;
    const t0 = Date.now();
    const hangRes = runtime.dispatch(hangBtn!.events!.click!);
    const elapsed = Date.now() - t0;
    expect(hangRes.error?.code).toBe("INTERRUPTED");
    expect(elapsed).toBeLessThan(300);
    expect(emitted).toHaveLength(beforeHangOps);
    expect(runtime.getPendingOps()).toHaveLength(0);
    expect((runtime.projectedSnapshot.states.count as { value: number }).value).toBe(2);

    runtime.dispose();
  });


  it("Finding #5: auto ifSeq tracks global snapshot.seq so pipelined field.set ops after another state op never false-conflict on the server", () => {
    const wireOps: SharedOpRequest[] = [];
    const runtime = new SproutRuntime({
      messageId: "msg_f5",
      components: TEST_CATALOG,
      actor: AUTHOR_ACTOR,
      pool: null,
      callbacks: { onSharedOp: (op) => wireOps.push(op) },
    });

    const src = `
      export const shared = {
        count: { kind: "counter", min: 0, max: 10, write: "channelMembers" },
        title: { kind: "field", value: "string<=80", initial: "Init", write: "author", conflictMode: "ifSeq" },
      };
      export default function Form() {
        const count = useShared("count");
        const title = useShared("title");
        return (
          <Card title={String(title.value ?? "")}>
            <Button onClick={() => count.add(1)}>Inc</Button>
            <Button onClick={() => title.set("A")}>SetA</Button>
            <Button onClick={() => title.set("AB")}>SetAB</Button>
          </Card>
        );
      }
    `;
    const r0 = runtime.updateSource(src);
    const [incBtn, setABtn, setABBtn] = collectV2ByTag(r0.frame!.root, "Button");

    // Server authoritative state
    let serverSnap = createInitialSnapshot(runtime.declaration.shared);
    const applyOnServer = (req: SharedOpRequest) => {
      const res = applySharedOp(runtime.declaration.shared, serverSnap, req, {
        ...AUTHOR_ACTOR,
        timestamp: 1000,
      });
      expect(res.ok, res.ok ? "" : `${res.code}: ${res.message}`).toBe(true);
      if (res.ok) serverSnap = res.snapshot;
    };

    // Case A: count.add(1) confirmed on server (snapshot.seq = 1, title.seq = 0),
    // then two rapid title.set ops sent before the first confirms!
    runtime.dispatch(incBtn!.events!.click!);
    applyOnServer(wireOps[0]!);
    runtime.confirmSharedOp(
      wireOps[0]!.opId,
      projectSnapshotForViewer(runtime.declaration.shared, serverSnap, {
        viewerId: AUTHOR_ACTOR.actorId,
        isAuthor: true,
        isAgent: false,
      }),
    );

    runtime.dispatch(setABtn!.events!.click!);
    runtime.dispatch(setABBtn!.events!.click!);
    expect(wireOps[1]!.ifSeq).toBe(0);
    expect(wireOps[2]!.ifSeq).toBe(2); // global seq 1 + 1 = 2 (NOT 0 + 1 = 1!)
    applyOnServer(wireOps[1]!);
    applyOnServer(wireOps[2]!);
    expect(serverSnap.seq).toBe(3);
    expect((serverSnap.states.title as { value: string }).value).toBe("AB");

    // Case B: count.add(1) STILL PENDING (unconfirmed), followed by two rapid title.set ops!
    runtime.confirmSharedOp(
      wireOps[2]!.opId,
      projectSnapshotForViewer(runtime.declaration.shared, serverSnap, {
        viewerId: AUTHOR_ACTOR.actorId,
        isAuthor: true,
        isAgent: false,
      }),
    );
    runtime.confirmSharedOp(wireOps[1]!.opId);

    runtime.dispatch(incBtn!.events!.click!); // op 3 -> predicted global seq 4
    runtime.dispatch(setABtn!.events!.click!); // op 4 -> ifSeq 3, predicted global seq 5
    runtime.dispatch(setABBtn!.events!.click!); // op 5 -> ifSeq 5, predicted global seq 6
    expect(wireOps[4]!.ifSeq).toBe(3);
    expect(wireOps[5]!.ifSeq).toBe(5);
    applyOnServer(wireOps[3]!);
    applyOnServer(wireOps[4]!);
    applyOnServer(wireOps[5]!);
    expect(serverSnap.seq).toBe(6);

    runtime.dispose();
  });

  it("Finding #6 & #7: dispose() during dispatch never crashes QuickJS, and delayed list.remove is flushed on dispose & cancelled on schema change", () => {
    const pool = new SandboxPool({ maxActive: 2 });
    const wireOps: SharedOpRequest[] = [];
    const cancelled: Array<{ opId: string; reason: string }> = [];

    // 6 + 7A: dispose() triggered inside `onOpenLink` AND inside `onLog` (pinned mid-QuickJS)
    // must never throw "Lifetime not alive", AND must flush any held delayed `list.remove`!
    const runtime = new SproutRuntime({
      messageId: "msg_f6_f7a",
      scopeId: "f6a_",
      components: TEST_CATALOG,
      actor: AUTHOR_ACTOR,
      pool,
      delayedRemoveMs: 5_000,
      snapshot: {
        protocolVersion: 2,
        seq: 1,
        lockedStates: [],
        states: {
          items: {
            kind: "list",
            seq: 1,
            items: [
              { id: "item_1", value: { text: "Keep" }, owner: "u_alice", seq: 1, updatedBy: "u_alice" },
            ],
          },
        },
      },
      callbacks: {
        onSharedOp: (op) => wireOps.push(op),
        onDelayedRemoveCancelled: (op, reason) => cancelled.push({ opId: op.opId, reason }),
        onOpenLink: () => {
          runtime.dispose();
        },
        onLog: (_lvl, msg) => {
          if (msg === "dispose-while-pinned") runtime.dispose();
        },
      },
    });

    const src = `
      export const shared = {
        items: { kind: "list", item: { text: "string<=40" }, write: "channelMembers" },
      };
      export default function App() {
        const items = useShared("items");
        return (
          <Card title="D">
            <Button onClick={() => { if (items.value[0]) items.remove(items.value[0].id); }}>Del</Button>
            <Button onClick={() => host.openLink("https://raft.build")}>OpenAndUnmount</Button>
          </Card>
        );
      }
    `;
    const r0 = runtime.updateSource(src);
    const [delBtn, openBtn] = collectV2ByTag(r0.frame!.root, "Button");

    // Queue delayed remove (held locally, 0 wire ops so far)
    runtime.dispatch(delBtn!.events!.click!);
    expect(wireOps).toHaveLength(0);

    // Click OpenAndUnmount -> `onOpenLink` calls `runtime.dispose()` -> must NOT throw AND must flush delayed remove!
    expect(() => runtime.dispatch(openBtn!.events!.click!)).not.toThrow();
    expect(wireOps).toHaveLength(1);
    expect(wireOps[0]!.op).toEqual({ type: "remove", id: "item_1" });
    expect(pool.stats().active).toBe(0);

    // 6B: `dispose()` called synchronously from `onLog` WHILE QuickJS is actively pinned!
    let pinnedRuntime!: SproutRuntime;
    pinnedRuntime = new SproutRuntime({
      messageId: "msg_f6b",
      scopeId: "f6b_",
      components: TEST_CATALOG,
      actor: AUTHOR_ACTOR,
      pool,
      callbacks: {
        onLog: () => {
          pinnedRuntime.dispose();
        },
      },
    });
    const rPin = pinnedRuntime.updateSource(`
      export default function Pinned() {
        return <Card title="P"><Button onClick={() => console.log("bye")}>LogAndDispose</Button></Card>;
      }
    `);
    const logBtn = findV2ByTag(rPin.frame!.root, "Button")!;
    expect(() => pinnedRuntime.dispatch(logBtn.events!.click!)).not.toThrow();
    expect(pool.stats().active).toBe(0);

    // 7B: Schema change while a delayed `list.remove` is pending MUST emit `onDelayedRemoveCancelled(..., "schema_changed")`!
    const schemaCancelled: Array<{ opId: string; reason: string }> = [];
    const schemaRuntime = new SproutRuntime({
      messageId: "msg_f7b",
      scopeId: "f7b_",
      components: TEST_CATALOG,
      actor: AUTHOR_ACTOR,
      pool,
      delayedRemoveMs: 5_000,
      callbacks: {
        onDelayedRemoveCancelled: (op, reason) => schemaCancelled.push({ opId: op.opId, reason }),
      },
    });
    const s0 = schemaRuntime.updateSource(`
      export const shared = {
        items: { kind: "list", item: { text: "string<=40" }, write: "channelMembers" },
      };
      export default function App() {
        const items = useShared("items");
        return (
          <Card title="S">
            <Button onClick={() => items.append({ text: "One" })}>Add</Button>
            <Button onClick={() => { if (items.value[0]) items.remove(items.value[0].id); }}>Del</Button>
          </Card>
        );
      }
    `);
    const [addBtn, delBtn2] = collectV2ByTag(s0.frame!.root, "Button");
    schemaRuntime.dispatch(addBtn!.events!.click!);
    schemaRuntime.dispatch(delBtn2!.events!.click!);
    expect(schemaCancelled).toHaveLength(0);

    schemaRuntime.updateSource(`
      export const shared = {
        count: { kind: "counter", min: 0, max: 5, write: "channelMembers" },
      };
      export default function Changed() { return <Card title="New" />; }
    `);
    expect(schemaCancelled).toHaveLength(1);
    expect(schemaCancelled[0]!.reason).toBe("schema_changed");

    pool.disposeAll();
  });


  it("Re-review #5, #6 & small items: host callback throw preserves committed ops, flushed delayed remove moves to tail for ifSeq, onLog sync never drops/regresses frames, ordinary .toJSON works, and openLink/draft floods are capped", () => {
    // #5: Host `onSharedOp` throwing on 2nd op MUST NOT roll back the 1st already-sent op!
    const sentOpIds: string[] = [];
    let callCount = 0;
    const rt5 = new SproutRuntime({
      messageId: "msg_rr5",
      components: TEST_CATALOG,
      actor: AUTHOR_ACTOR,
      pool: null,
      callbacks: {
        onSharedOp: (wire) => {
          callCount++;
          if (callCount === 2) throw new Error("host transport hiccup");
          sentOpIds.push(wire.opId);
        },
      },
    });
    const r5 = rt5.updateSource(`
      export const shared = {
        count: { kind: "counter", min: 0, max: 100, write: "channelMembers" },
      };
      export default function TwoOps() {
        const c = useShared("count");
        return <Card title="5"><Text>{c.value}</Text><Button onClick={() => { c.add(1); c.add(1); }}>Go</Button></Card>;
      }
    `);
    const goBtn = findV2ByTag(r5.frame!.root, "Button")!;
    const r5Disp = rt5.dispatch(goBtn.events!.click!);
    expect(r5Disp.replayed).toBe(true);
    expect(r5Disp.diagnostics.some((d) => d.code === "RUNTIME_ERROR" && d.message.includes("host transport hiccup"))).toBe(true);
    expect(sentOpIds).toHaveLength(1);
    expect(rt5.getPendingOps()).toHaveLength(2);
    const rejFrame = rt5.rejectSharedOp(sentOpIds[0]!, "conflict");
    expect(rejFrame).not.toBeNull();
    expect(rt5.getPendingOps()).toHaveLength(1);
    rt5.dispose();

    // #6: Flushing a delayed `list.remove` moves it to the tail of `pendingOps` so subsequent
    //     `field.set` auto-`ifSeq` matches real server `applySharedOp` with zero false conflict!
    const wireOps6: SharedOpRequest[] = [];
    const delayedIds6: string[] = [];
    const rt6 = new SproutRuntime({
      messageId: "msg_rr6",
      components: TEST_CATALOG,
      actor: AUTHOR_ACTOR,
      pool: null,
      delayedRemoveMs: 5_000,
      callbacks: {
        onSharedOp: (w) => wireOps6.push(w),
        onDelayedRemoveQueued: (op) => delayedIds6.push(op.opId),
      },
    });
    const r6 = rt6.updateSource(`
      export const shared = {
        title: { kind: "field", value: "string<=80", initial: "Init", write: "channelMembers", conflictMode: "ifSeq" },
        items: { kind: "list", item: { text: "string<=40" }, write: "channelMembers" },
      };
      export default function Reorder() {
        const t = useShared("title");
        const items = useShared("items");
        return (
          <Card title="6">
            <Button onClick={() => items.append({ text: "a" })}>Append</Button>
            <Button onClick={() => t.set("v_" + t.seq)}>Title</Button>
            <Button onClick={() => { if (items.value[0]) items.remove(items.value[0].id); }}>Rm</Button>
          </Card>
        );
      }
    `);
    let serverSnap = createInitialSnapshot(rt6.declaration.shared);
    let delivered = 0;
    const deliverAll = () => {
      while (delivered < wireOps6.length) {
        const w = wireOps6[delivered++]!;
        const applied = applySharedOp(rt6.declaration.shared, serverSnap, w, {
          ...AUTHOR_ACTOR,
          timestamp: 1,
        });
        expect(applied.ok, `wire op ${w.state}.${w.op.type} (ifSeq=${String(w.ifSeq)}) failed`).toBe(true);
        if (applied.ok) serverSnap = applied.snapshot;
      }
    };
    const [bAppend, bTitle, bRm] = collectV2ByTag(r6.frame!.root, "Button");
    rt6.dispatch(bAppend!.events!.click!);
    deliverAll();
    rt6.setViewerSnapshot(
      projectSnapshotForViewer(rt6.declaration.shared, serverSnap, {
        viewerId: AUTHOR_ACTOR.actorId,
        isAuthor: true,
        isAgent: false,
      }),
    );
    rt6.confirmSharedOp(wireOps6[0]!.opId);

    rt6.dispatch(bTitle!.events!.click!); // seq 2
    rt6.dispatch(bRm!.events!.click!); // delayed (held)
    rt6.dispatch(bTitle!.events!.click!); // seq 3 (ifSeq=2)
    rt6.flushDelayedRemove(delayedIds6[0]!); // moved to tail -> seq 4
    rt6.dispatch(bTitle!.events!.click!); // seq 5 (must carry ifSeq=3, NOT 4!)
    deliverAll();
    rt6.dispose();

    // Small item A: `onLog` re-entrant `setViewerSnapshot` neither loses nor regresses the frame!
    let rtLog!: SproutRuntime;
    const makeSnap = (v: number, seq: number): ViewerSnapshot => ({
      protocolVersion: 2,
      seq,
      lockedStates: [],
      states: { count: { kind: "counter", value: v, seq } },
    });
    rtLog = new SproutRuntime({
      messageId: "msg_rr_log",
      components: TEST_CATALOG,
      actor: AUTHOR_ACTOR,
      pool: null,
      snapshot: makeSnap(1, 1),
      callbacks: {
        onLog: (_l, m) => {
          if (m === "sync") rtLog.setViewerSnapshot(makeSnap(50, 9));
        },
      },
    });
    const rLog0 = rtLog.updateSource(`
      export const shared = { count: { kind: "counter", min: 0, max: 100, write: "channelMembers" } };
      export default function LogSync() {
        const c = useShared("count");
        const [n, setN] = useState(0);
        return (
          <Card title="Log">
            <Text>count={c.value} n={n}</Text>
            <Button onClick={() => console.log("sync")}>NoRerender</Button>
            <Button onClick={() => { setN(n + 1); console.log("sync"); }}>Rerender</Button>
          </Card>
        );
      }
    `);
    const [bNoRe, bRe] = collectV2ByTag(rLog0.frame!.root, "Button");
    const dNoRe = rtLog.dispatch(bNoRe!.events!.click!);
    expect(dNoRe.frame).not.toBeNull();
    expect(textContent(findV2ByTag(dNoRe.frame!.root, "Text")!)).toBe("count=50 n=0");

    rtLog.setViewerSnapshot(makeSnap(1, 10));
    const dRe = rtLog.dispatch(bRe!.events!.click!);
    expect(dRe.frame).not.toBeNull();
    expect(textContent(findV2ByTag(dRe.frame!.root, "Text")!)).toBe("count=50 n=1");
    expect(textContent(findV2ByTag(rtLog.frame!.root, "Text")!)).toBe("count=50 n=1");
    rtLog.dispose();

    // Small item B: Ordinary guest code defining `.toJSON()` (`money.toJSON = fn`, class, `Object.assign`) works cleanly!
    const rtToJson = new SproutRuntime({
      messageId: "msg_rr_tojson",
      components: TEST_CATALOG,
      actor: AUTHOR_ACTOR,
      pool: null,
    });
    const rTj = rtToJson.updateSource(`
      const money: any = { cents: 1250 };
      money.toJSON = function () { return (this.cents / 100).toFixed(2); };
      class Price { constructor(public c: number) {} toJSON() { return (this.c / 100).toFixed(2); } }
      const assigned = Object.assign({ cents: 5 }, { toJSON() { return "five"; } });
      export default function ToJsonOk() {
        return <Card title="TJ"><Text>{JSON.stringify([money, new Price(999), assigned])}</Text></Card>;
      }
    `);
    expect(rTj.error).toBeUndefined();
    expect(textContent(findV2ByTag(rTj.frame!.root, "Text")!)).toBe('["12.50","9.99","five"]');
    rtToJson.dispose();

    // Small item C: Single click flooding 2,000 `host.openLink` / `host.chat.draft` is capped at 1 each!
    let linkCalls = 0;
    let draftCalls = 0;
    const rtFlood = new SproutRuntime({
      messageId: "msg_rr_flood",
      components: TEST_CATALOG,
      actor: AUTHOR_ACTOR,
      pool: null,
      callbacks: {
        onOpenLink: () => {
          linkCalls++;
        },
        onDraft: () => {
          draftCalls++;
        },
      },
    });
    const rFl = rtFlood.updateSource(`
      export default function Flood() {
        return (
          <Card title="Flood">
            <Button onClick={() => { for (let i = 0; i < 2000; i++) host.openLink("https://example.com/" + i); }}>Links</Button>
            <Button onClick={() => { for (let i = 0; i < 2000; i++) host.chat.draft("spam " + i); }}>Drafts</Button>
          </Card>
        );
      }
    `);
    const [bLinks, bDrafts] = collectV2ByTag(rFl.frame!.root, "Button");
    const lRes = rtFlood.dispatch(bLinks!.events!.click!);
    const dRes = rtFlood.dispatch(bDrafts!.events!.click!);
    expect(linkCalls).toBe(1);
    expect(draftCalls).toBe(1);
    expect(lRes.diagnostics.filter((d) => d.code === "RATE_LIMITED")).toHaveLength(1);
    expect(dRes.diagnostics.filter((d) => d.code === "RATE_LIMITED")).toHaveLength(1);
    rtFlood.dispose();
  });

});
