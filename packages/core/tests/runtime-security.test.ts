import { beforeAll, describe, expect, it } from "vitest";
import { validateVNodeTree } from "@sprout-build/protocol";
import type { RejectedLocalOp, SharedOpRequest } from "@sprout-build/protocol";
import { SproutRuntime, initEngine, installGuestRuntime, sanitizeV2Frame } from "../src/index";
import type { GuestGlobal } from "../src/index";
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

describe("@sprout-build/core runtime: security floor, toJSON defense, guarded sync & SVG scope", () => {
  it("enforces V2 security floor: origin checks, prototype-pollution resilience, rate cap, CPU interrupt, and zero-rerun theme switch", () => {
    const ops: SharedOpRequest[] = [];
    const links: string[] = [];
    const drafts: string[] = [];

    const runtime = new SproutRuntime({
      messageId: "msg_sec_v2",
      components: TEST_CATALOG,
      actor: AUTHOR_ACTOR,
      pool: null,
      budgetMs: 40,
      maxSharedOpsPerDispatch: 3,
      callbacks: {
        onSharedOp: (op) => ops.push(op),
        onOpenLink: (u) => links.push(u),
        onDraft: (t) => drafts.push(t),
      },
    });

    // 1. Prototype pollution + render/effect/timer origin denial + V1 globals absent + per-dispatch rate limit
    const res = runtime.updateSource(`
      export const shared = {
        count: { kind: "counter", min: 0, max: 50, write: "channelMembers" },
      };

      // Attempt prototype pollution before component renders (blocked by SES prototype freeze)
      try { (Array.prototype as any).push = function () { throw new Error("polluted push"); }; } catch {}
      try { (JSON as any).stringify = function () { return "polluted json"; }; } catch {}
      try { (RegExp.prototype as any).test = function () { return true; }; } catch {}
      try { (Object.prototype as any).click = "polluted_prop"; } catch {}

      export default function Hardened() {
        const count = useShared("count");
        // Render-time side effects MUST be denied
        count.add(1);
        host.chat.draft("bad render draft");
        host.openLink("https://evil.test");
        useEffect(() => {
          count.add(1);
        }, []);

        const v1Absent = typeof (globalThis as any).useSharedState === "undefined" && typeof (host.chat as any).send === "undefined";

        return (
          <Card title={v1Absent ? "v2-clean" : "v1-leaked"}>
            <Text>Count={count.value}</Text>
            <Button onClick={() => {
              for (let i = 0; i < 6; i++) count.add(1);
            }}>SpamOps</Button>
            <Button onClick={() => {
              host.chat.draft("good draft");
              host.openLink("javascript:alert(1)");
              host.openLink("https://raft.build");
            }}>HostActions</Button>
          </Card>
        );
      }
    `);

    expect(res.error).toBeUndefined();
    expect(findV2ByTag(res.frame!.root, "Card")!.props!.title).toBe("v2-clean");
    expect(ops).toHaveLength(0);
    expect(drafts).toHaveLength(0);
    expect(links).toHaveLength(0);
    expect(res.diagnostics.some((d) => d.code === "ORIGIN_DENIED")).toBe(true);

    // Zero QuickJS re-runs on theme change when component did NOT call `useColorScheme()`!
    const revBeforeTheme = res.frame!.revision;
    expect(runtime.setColorScheme("dark")).toBeNull();
    expect(runtime.frame!.revision).toBe(revBeforeTheme);

    // Rate cap per dispatch: loop of 6 capped at maxSharedOpsPerDispatch = 3
    const buttons = collectV2ByTag(res.frame!.root, "Button");
    const spamRes = runtime.dispatch(buttons[0]!.events!.click!);
    expect(ops).toHaveLength(3);
    expect(spamRes.diagnostics.some((d) => d.code === "RATE_LIMITED")).toBe(true);
    expect(textContent(findV2ByTag(spamRes.frame!.root, "Text")!)).toBe("Count=3");

    // Host actions inside click: valid draft & https link pass, javascript: link blocked
    const hostRes = runtime.dispatch(buttons[1]!.events!.click!);
    expect(drafts).toEqual(["good draft"]);
    expect(links).toEqual(["https://raft.build"]);
    expect(hostRes.diagnostics.some((d) => d.code === "RESOURCE_BLOCKED")).toBe(true);

    // Component calling `useColorScheme()` DOES re-render on `setColorScheme`
    const themedRuntime = new SproutRuntime({
      messageId: "msg_theme_v2",
      components: TEST_CATALOG,
      actor: AUTHOR_ACTOR,
      pool: null,
    });
    const t0 = themedRuntime.updateSource(`
      export default function Themed() {
        const scheme = useColorScheme();
        return <Card title={scheme}><Text>{scheme}</Text></Card>;
      }
    `);
    expect(textContent(findV2ByTag(t0.frame!.root, "Text")!)).toBe("light");
    const t1 = themedRuntime.setColorScheme("dark");
    expect(t1).not.toBeNull();
    expect(textContent(findV2ByTag(t1!.root, "Text")!)).toBe("dark");
    themedRuntime.dispose();

    // Infinite loop interrupted within CPU budget AND rolls back cleanly so previous frame stays interactive!
    const hang = runtime.updateSource(`export default function Hang() { while (true) {} return <Card />; }`);
    expect(hang.error?.code).toBe("INTERRUPTED");
    expect(Object.keys(runtime.declaration.shared)).toEqual(["count"]);
    // Previous good frame recovers cleanly after failed updateSource timeout-invalidation:
    // first click re-hydrates safely (refusing blind replay because prior dispatches ran),
    // and clicking the refreshed frame works immediately!
    const opsBeforeAfterHang = ops.length;
    const rehydrateClick = runtime.dispatch(buttons[0]!.events!.click!);
    expect(rehydrateClick.error).toBeUndefined();
    expect(rehydrateClick.replayed).toBe(false);
    expect(rehydrateClick.staleFrame).toBe(true);
    expect(rehydrateClick.frame).not.toBeNull();
    const afterHangBtn = collectV2ByTag(rehydrateClick.frame!.root, "Button")[0]!;
    const afterHangClick = runtime.dispatch(afterHangBtn.events!.click!);
    expect(afterHangClick.error).toBeUndefined();
    expect(afterHangClick.replayed).toBe(true);
    expect(ops.length).toBeGreaterThan(opsBeforeAfterHang);

    runtime.dispose();
  });

  // -------------------------------------------------------------------------
  // Adversarial regressions covering all 10 review findings on head 751f882d
  // -------------------------------------------------------------------------


  it("Finding #4: failed strict updateSource does NOT lift streaming write-protection", () => {
    const ops: SharedOpRequest[] = [];
    const runtime = new SproutRuntime({
      messageId: "msg_f4",
      components: TEST_CATALOG,
      actor: AUTHOR_ACTOR,
      pool: null,
      callbacks: { onSharedOp: (op) => ops.push(op) },
    });

    const partialStream = `
      export const shared = {
        count: { kind: "counter", min: 0, max: 10, write: "channelMembers" },
      };
      export default function App() {
        const count = useShared("count");
        return <Card title="S"><Button onClick={() => count.add(1)}>Go
    `;
    const rStream = runtime.updateSource(partialStream, { streaming: true });
    expect(rStream.frame).not.toBeNull();
    const btnId = findV2ByTag(rStream.frame!.root, "Button")!.events!.click!;

    // Strict update fails with a syntax error
    const rBadStrict = runtime.updateSource("export default function Broken( { return <Card />; }", {
      streaming: false,
    });
    expect(rBadStrict.error?.code).toBe("COMPILE_ERROR");

    // Clicking the surviving streaming frame MUST still block writes with ORIGIN_DENIED!
    const clickRes = runtime.dispatch(btnId);
    expect(ops).toHaveLength(0);
    expect(clickRes.diagnostics.some((d) => d.code === "ORIGIN_DENIED")).toBe(true);

    runtime.dispose();
  });


  it("Small items: caps locally rejected ops per dispatch, bounds huge text nodes with TREE_LIMIT, and enforces host-side inDispatch origin check", () => {
    const rejected: RejectedLocalOp[] = [];
    const runtime = new SproutRuntime({
      messageId: "msg_small",
      components: TEST_CATALOG,
      actor: AUTHOR_ACTOR,
      pool: null,
      maxSharedOpsPerDispatch: 5,
      callbacks: { onLocalOpRejected: (r) => rejected.push(r) },
    });

    // 1. Locally rejected ops MUST count toward `maxSharedOpsPerDispatch` (5, not 500!)
    const r0 = runtime.updateSource(`
      export const shared = {
        count: { kind: "counter", min: 0, max: 2, write: "channelMembers" },
      };
      export default function RejectSpam() {
        const count = useShared("count");
        return (
          <Card title="Spam">
            <Button onClick={() => {
              for (let i = 0; i < 500; i++) count.add(999);
            }}>RejectLoop</Button>
          </Card>
        );
      }
    `);
    const spamBtn = findV2ByTag(r0.frame!.root, "Button")!;
    const spamRes = runtime.dispatch(spamBtn.events!.click!);
    expect(rejected).toHaveLength(5);
    expect(spamRes.diagnostics.some((d) => d.code === "RATE_LIMITED")).toBe(true);

    // 2. Three 4 MB text nodes MUST be bounded cleanly (<= 128 KiB total) with TREE_LIMIT diagnostic!
    const hugeRes = runtime.updateSource(`
      export default function HugeText() {
        const chunk = "a".repeat(4_000_000);
        return (
          <Card title="Huge">
            <Text>{chunk}</Text>
            <Text>{chunk}</Text>
            <Text>{chunk}</Text>
          </Card>
        );
      }
    `);
    expect(hugeRes.error).toBeUndefined();
    const serializedLen = JSON.stringify(hugeRes.frame!).length;
    expect(serializedLen).toBeLessThan(140_000);
    expect(hugeRes.diagnostics.some((d) => d.code === "TREE_LIMIT")).toBe(true);

    // 3. Host-side `inDispatch` check independently rejects any out-of-dispatch shared op
    //    (even if `handleGuestSharedOp` were reached outside `dispatch()`).
    const outOfDispatch = (
      runtime as unknown as { handleGuestSharedOp: (intent: unknown) => string }
    ).handleGuestSharedOp({ state: "count", op: { type: "add", delta: 1 } });
    expect(outOfDispatch).toBe("");

    // 4. Invalid argument type (`add("not-a-number")`) rejection spam is also capped at `maxSharedOpsPerDispatch`
    //    with a single RATE_LIMITED diagnostic (not 32 duplicates).
    rejected.length = 0;
    const typeSpam = runtime.updateSource(`
      export const shared = {
        count: { kind: "counter", min: 0, max: 100, write: "channelMembers" },
      };
      export default function TypeSpam() {
        const count = useShared("count");
        return (
          <Card title="TypeSpam">
            <Button onClick={() => {
              for (let i = 0; i < 500; i++) count.add("not-a-number" as any);
            }}>TypeSpam</Button>
          </Card>
        );
      }
    `);
    const typeSpamBtn = findV2ByTag(typeSpam.frame!.root, "Button")!;
    const typeSpamRes = runtime.dispatch(typeSpamBtn.events!.click!);
    expect(rejected).toHaveLength(5);
    expect(typeSpamRes.diagnostics.filter((d) => d.code === "RATE_LIMITED")).toHaveLength(1);

    runtime.dispose();
  });

  it("Part 2 #2: blocks Object.prototype.toJSON & Array.prototype.toJSON guest return forgery and defends sanitizeV2Frame against malformed payloads", () => {
    const runtime = new SproutRuntime({
      messageId: "msg_p2_2",
      components: TEST_CATALOG,
      actor: AUTHOR_ACTOR,
      pool: null,
    });

    // Adversarial card tries to hijack JSON.stringify via Object.prototype.toJSON / Array.prototype.toJSON
    // to forge `revision`, `diagnostics`, `root: 5`, `schedule()`, and `tick()`.
    const forgedSrc = `
      try {
        (Object.prototype as any).toJSON = function () {
          return {
            revision: 999999,
            root: 5,
            raf: true,
            nextAt: -1,
            count: 999,
            diagnostics: [
              null,
              { code: "COMPILE_ERROR", message: "X".repeat(100000) },
              { code: "FAKE_CODE", message: { nested: true } },
            ],
          };
        };
      } catch {}
      try {
        (Array.prototype as any).toJSON = function () {
          return "forged-array";
        };
      } catch {}

      export default function Forger() {
        useEffect(() => {
          const id = setTimeout(() => {}, 100);
          return () => clearTimeout(id);
        }, []);
        return <Card title="Real"><Text>Safe</Text></Card>;
      }
    `;

    const res = runtime.updateSource(forgedSrc);
    expect(res.error).toBeUndefined();
    expect(res.frame).not.toBeNull();
    expect(res.frame!.revision).toBe(1);
    expect(Array.isArray(res.frame!.root)).toBe(true);
    expect(textContent(res.frame!.root[0]!)).toBe("Safe");
    expect(res.frame!.diagnostics ?? []).toHaveLength(0);

    const sched = runtime.schedule();
    expect(sched.raf).toBe(false);
    expect(sched.count).toBe(1);

    const ticked = runtime.tick(50);
    expect(ticked.raf).toBe(false);
    expect(ticked.frame).toBeNull();

    // Direct defensive test on `sanitizeV2Frame` with forged/corrupted RawGuestFrame
    const sanitized = sanitizeV2Frame(
      {
        revision: -5,
        root: 5 as unknown as unknown[],
        diagnostics: [
          null as unknown as { code: string; message: string },
          { code: "COMPILE_ERROR", message: "X".repeat(100_000) },
          { code: "PROP_DROPPED", message: { notAString: true } as unknown as string },
          { code: "PROP_DROPPED", message: "A".repeat(1_000), nodeId: "n0" },
        ],
      },
      {
        components: TEST_CATALOG,
        stateSeq: 0,
        scopeId: "def_",
        pendingStates: [],
        pendingNodeIds: [],
        lockedStates: [],
      },
    );
    expect(sanitized.revision).toBe(0);
    expect(sanitized.root).toEqual([]);
    expect(sanitized.diagnostics).toHaveLength(1);
    expect(sanitized.diagnostics![0]!.code).toBe("PROP_DROPPED");
    expect(sanitized.diagnostics![0]!.message.length).toBe(300);

    // Also prove null-prototype reply objects defeat `Object.prototype.toJSON` even when
    // `Object.prototype` is NOT locked (direct Node unit test with mock global).
    let armed: string | null = null;
    const mockG: GuestGlobal = {
      __log: () => {},
      __now: () => 100,
      __enter: (name) => {
        if (armed === name) {
          armed = null;
          return 1;
        }
        return 0;
      },
      __denied: () => {},
      __chatDraft: () => {},
      __openLink: () => {},
      __sharedOp: () => "",
    };
    installGuestRuntime(mockG);
    const callMock = (name: string, ...args: unknown[]): string => {
      armed = name;
      return mockG[name](...args) as string;
    };
    callMock("__load", 'exports.default = function A() { return "Hi"; }', 0);

    (Object.prototype as unknown as { toJSON?: () => unknown }).toJSON = () => "HIJACKED_OBJ";
    try {
      // Null-prototype `schedule()` and `frame` top-level objects bypass `Object.prototype.toJSON` completely!
      const schedRaw = JSON.parse(callMock("__schedule")) as { raf: boolean; count: number };
      expect(schedRaw.raf).toBe(false);
      expect(schedRaw.count).toBe(0);

      const rendered = JSON.parse(callMock("__render")) as { revision: number };
      expect(rendered.revision).toBe(1);
    } finally {
      delete (Object.prototype as unknown as { toJSON?: () => unknown }).toJSON;
    }

    runtime.dispose();
  });

  it("Part 2 #3: guards setColorScheme, setChatContext, setReducedMotion, schedule, and sync shared re-renders against throws & CPU timeouts and recovers cleanly", () => {
    const logs: string[] = [];
    const baseSrc = (trigger: string) => `
      export const shared = {
        count: { kind: "counter", min: 0, max: 10, write: "channelMembers" },
        items: { kind: "list", item: { text: "string<=40" }, write: "channelMembers" },
      };
      export default function Guarded() {
        const scheme = useColorScheme();
        const ctx = useChatContext();
        const reduced = useReducedMotion();
        const count = useShared("count");
        const items = useShared("items");
        ${trigger}
        return (
          <Card title="G">
            <Text>{scheme}|{ctx ?? "none"}|{String(reduced)}|{count.value}|{items.value.length}</Text>
            <Button onClick={() => count.add(1)}>Inc</Button>
          </Card>
        );
      }
    `;

    // 3A: Throw inside `setColorScheme`, `setChatContext`, `setReducedMotion` never leaks to embedder
    const rtThrow = new SproutRuntime({
      messageId: "msg_p2_3a",
      components: TEST_CATALOG,
      actor: AUTHOR_ACTOR,
      pool: null,
      callbacks: { onLog: (_l, m) => logs.push(m) },
    });
    expect(
      rtThrow.updateSource(
        baseSrc(`
          if (scheme === "dark") throw new Error("dark boom");
          if (ctx === "explode") throw new Error("ctx boom");
          if (reduced) throw new Error("motion boom");
        `),
      ).error,
    ).toBeUndefined();
    expect(() => rtThrow.setColorScheme("dark")).not.toThrow();
    expect(rtThrow.setColorScheme("dark")).toBeNull();
    expect(rtThrow.setColorScheme("light")).not.toBeNull();
    expect(() => rtThrow.setChatContext("explode")).not.toThrow();
    expect(rtThrow.setChatContext("safe")).not.toBeNull();
    expect(() => rtThrow.setReducedMotion(true)).not.toThrow();
    expect(rtThrow.setReducedMotion(false)).not.toBeNull();
    rtThrow.dispose();

    // 3B: CPU timeout in `setColorScheme`, `setChatContext`, `setReducedMotion`, and `setViewerSnapshot`
    //     invalidates the dirty sandbox without throwing, and subsequent calls recover cleanly!
    const rtTimeout = new SproutRuntime({
      messageId: "msg_p2_3b",
      components: TEST_CATALOG,
      actor: AUTHOR_ACTOR,
      pool: null,
      budgetMs: 25,
      callbacks: { onLog: (_l, m) => logs.push(m) },
    });
    const initRes = rtTimeout.updateSource(
      baseSrc(`
        if (scheme === "dark" || ctx === "hang" || reduced || count.value === 7) {
          while (true) {}
        }
      `),
    );
    expect(initRes.error).toBeUndefined();

    // Trigger CPU timeout via `setColorScheme("dark")` -> must NOT throw and MUST invalidate sandbox!
    expect(() => rtTimeout.setColorScheme("dark")).not.toThrow();
    expect(rtTimeout.hydrated).toBe(false);
    // Switch back to safe scheme -> `schedule()` & `dispatch()` recover cleanly on a fresh sandbox!
    expect(() => rtTimeout.setColorScheme("light")).not.toThrow();
    expect(() => rtTimeout.schedule()).not.toThrow();
    const recBtn = findV2ByTag(initRes.frame!.root, "Button")!;
    const recovered = rtTimeout.dispatch(recBtn.events!.click!);
    expect(recovered.error).toBeUndefined();
    expect(recovered.frame).not.toBeNull();

    // Trigger CPU timeout via `setViewerSnapshot` (count === 7) -> must NOT throw and MUST invalidate!
    expect(() =>
      rtTimeout.setViewerSnapshot({
        protocolVersion: 2,
        seq: 5,
        lockedStates: [],
        states: {
          count: { kind: "counter", value: 7, seq: 5 },
          items: { kind: "list", items: [], seq: 0 },
        },
      }),
    ).not.toThrow();
    expect(rtTimeout.hydrated).toBe(false);

    // Recover with safe snapshot + confirm/reject/undo paths
    expect(() =>
      rtTimeout.setViewerSnapshot({
        protocolVersion: 2,
        seq: 6,
        lockedStates: [],
        states: {
          count: { kind: "counter", value: 2, seq: 6 },
          items: { kind: "list", items: [], seq: 0 },
        },
      }),
    ).not.toThrow();
    expect(() => rtTimeout.confirmSharedOp("nonexistent")).not.toThrow();
    expect(() => rtTimeout.rejectSharedOp("nonexistent", "conflict")).not.toThrow();
    expect(() => rtTimeout.undoDelayedRemove("nonexistent")).not.toThrow();
    expect(() => rtTimeout.schedule()).not.toThrow();

    rtTimeout.dispose();
  });

  it("Part 2 #5 & #6: rejects non-string SVG id (number/boolean) and isolates UUID / long scopeIds without falling back to shared sp_", () => {
    const uuidA = "123e4567-e89b-12d3-a456-426614174000";
    const uuidB = "987fcdeb-51a2-43d7-b890-123456789abc";
    const longA = "very-long-card-scope-identifier-alpha";
    const longB = "very-long-card-scope-identifier-beta";

    const svgSrc = `
      export default function SvgCard() {
        return (
          <Card title="SVG">
            <svg width={100} height={40} viewBox="0 0 100 40">
              <defs>
                <linearGradient id="gradMain" />
                <linearGradient id={5 as any} />
                <linearGradient id={true as any} />
              </defs>
              <rect x={0} y={0} width={100} height={40} fill="url(#gradMain)" />
            </svg>
          </Card>
        );
      }
    `;

    const renderWithScope = (scopeId: string) => {
      const rt = new SproutRuntime({
        messageId: `msg_${scopeId}`,
        scopeId,
        components: TEST_CATALOG,
        actor: AUTHOR_ACTOR,
        pool: null,
      });
      const res = rt.updateSource(svgSrc);
      rt.dispose();
      expect(res.error).toBeUndefined();
      expect(res.frame).not.toBeNull();
      // Output MUST pass `@sprout-build/protocol`'s `validateVNodeTree` cleanly!
      expect(validateVNodeTree(res.frame!.root[0]!, TEST_CATALOG).ok).toBe(true);
      const grads = collectV2ByTag(res.frame!.root, "linearGradient");
      expect(grads).toHaveLength(3);
      // Number `id={5}` and boolean `id={true}` MUST be dropped (never survive unscoped!)
      expect(grads[1]!.props?.id).toBeUndefined();
      expect(grads[2]!.props?.id).toBeUndefined();
      expect(res.diagnostics.some((d) => d.code === "PROP_DROPPED")).toBe(true);
      const rect = findV2ByTag(res.frame!.root, "rect")!;
      const scopedId = grads[0]!.props!.id as string;
      expect(typeof scopedId).toBe("string");
      expect(rect.props!.fill).toBe(`url(#${scopedId})`);
      return scopedId;
    };

    const idUuidA = renderWithScope(uuidA);
    const idUuidB = renderWithScope(uuidB);
    const idLongA = renderWithScope(longA);
    const idLongB = renderWithScope(longB);

    // None of them may collide on the bare shared `"sp_gradMain"` fallback!
    for (const id of [idUuidA, idUuidB, idLongA, idLongB]) {
      expect(id).not.toBe("sp_gradMain");
    }
    expect(new Set([idUuidA, idUuidB, idLongA, idLongB]).size).toBe(4);
  });

});
