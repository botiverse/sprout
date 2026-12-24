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
