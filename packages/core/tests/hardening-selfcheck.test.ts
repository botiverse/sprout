import { beforeAll, describe, expect, it } from "vitest";
import {
  ModuleResolver,
  SproutRuntime,
  esmBundleToCjs,
  esmShProvider,
  initEngine,
  selfCheckSprout,
} from "../src/index";
import {
  AUTHOR_ACTOR as AUTHOR,
  HARDENING_COMPONENTS as CATALOG,
  textContent as textOf,
} from "./helpers";

describe("@sprout-build/core hardening: useShared ergonomics, SES override & selfCheckSprout", () => {
  beforeAll(async () => {
    await initEngine();
  });

  it("useShared exposes .items/.increment/partial list.update and selfCheckSprout catches silent list.append drops & rejected shared ops", async () => {
    // 1. Verify .items on list/set, partial patch on list.update, and .increment() on counter
    const ergonomicCheck = await selfCheckSprout({
      source: `
        export const shared = {
          tasks: { kind: "list", item: { text: "string<=80", done: "boolean" }, write: "channelMembers" },
          tags: { kind: "set", value: "string<=32", write: "channelMembers" },
          hits: { kind: "counter", write: "channelMembers" },
        };
        export default function KanbanMini() {
          const tasks = useShared("tasks");
          const tags = useShared("tags");
          const hits = useShared("hits");
          const [draft, setDraft] = useState("");
          return (
            <div>
              <input value={draft} onChange={(e) => setDraft(e.target.value)} />
              <button
                disabled={!draft.trim()}
                onClick={() => {
                  tasks.append({ text: draft.trim(), done: false });
                  tags.add("urgent");
                  hits.increment();
                  setDraft("");
                }}
              >
                Add Task
              </button>
              <span>Hits: {hits.value} · Tags: {tags.items.join(",")}</span>
              {tasks.items.map((it) => (
                <div key={it.id}>
                  <span>{it.value.text} ({it.value.done ? "done" : "open"})</span>
                  <button onClick={() => tasks.update(it.id, { done: !it.value.done })}>Toggle</button>
                </div>
              ))}
            </div>
          );
        }
      `,
      probeInteractions: true,
    });
    expect(ergonomicCheck.ok).toBe(true);
    expect(ergonomicCheck.interaction.errors).toEqual([]);
    expect(ergonomicCheck.interaction.sharedOpsEmitted).toBeGreaterThanOrEqual(4);

    // 2. Catch exact silent list-drop bug (reading item.text instead of item.value.text)
    const brokenListRead = await selfCheckSprout({
      source: `
        export const shared = {
          options: { kind: "list", item: { text: "string<=120" }, write: "channelMembers" },
        };
        export default function BrokenPoll() {
          const options = useShared("options");
          const [draft, setDraft] = useState("");
          return (
            <div>
              {options.items.map((it) => (
                <div key={it.id}>{it.text}</div>
              ))}
              <input value={draft} onChange={(e) => setDraft(e.target.value)} />
              <button
                disabled={!draft.trim()}
                onClick={() => {
                  options.append({ text: draft.trim() });
                  setDraft("");
                }}
              >
                Add & Vote
              </button>
            </div>
          );
        }
      `,
      probeInteractions: true,
    });
    expect(brokenListRead.ok).toBe(false);
    expect(brokenListRead.needsAction).toBe(true);
    expect(brokenListRead.interaction.errors.some((e) => e.message.includes("{ id, value, owner }"))).toBe(true);

    // 3. Catch schema-rejected shared op during interaction probe
    const rejectedOp = await selfCheckSprout({
      source: `
        export const shared = {
          options: { kind: "list", item: { text: "string<=120" }, write: "channelMembers" },
        };
        export default function BadAppend() {
          const options = useShared("options");
          return <button onClick={() => options.append({ wrongKey: 123 })}>Add</button>;
        }
      `,
      probeInteractions: true,
    });
    expect(rejectedOp.ok).toBe(false);
    expect(rejectedOp.needsAction).toBe(true);
    expect(rejectedOp.interaction.errors.some((e) => e.message.includes("rejected"))).toBe(true);

    // 4. Catch silent non-rendering shared state mutation
    const silentCounter = await selfCheckSprout({
      source: `
        export const shared = {
          clicks: { kind: "counter", write: "channelMembers" },
        };
        export default function DeadCounter() {
          const clicks = useShared("clicks");
          return <button onClick={() => clicks.add(1)}>Click me</button>;
        }
      `,
      probeInteractions: true,
    });
    expect(silentCounter.ok).toBe(false);
    expect(silentCounter.needsAction).toBe(true);
    expect(silentCounter.interaction.errors.some((e) => e.message.includes("did not update"))).toBe(true);
  });

  it("SES override mitigation, esmBundleToCjs + 1-hop CDN stubs, pointerMove rect coords, and selfCheckSprout <canvas> detection", async () => {
    const rt = new SproutRuntime({
      messageId: "m_ses_override",
      components: CATALOG,
      actor: AUTHOR,
      pool: null,
    });
    try {
      const okOverride = rt.updateSource(`
        function Box(n) { this.n = n; }
        Box.prototype.valueOf = function() { return this.n * 2; };
        class MyMap extends Map {}
        MyMap.prototype.constructor = MyMap;
        export default function App() {
          const b = new Box(21);
          const m = new MyMap([["k", Number(b)]]);
          let protoBlocked = false;
          try { Object.prototype.toString = () => "pwn"; } catch { protoBlocked = true; }
          let fnCtorBlocked = false;
          try { (() => {}).constructor("return 1")(); } catch { fnCtorBlocked = true; }
          return <div>{m.get("k")}|{String(protoBlocked)}|{String(fnCtorBlocked)}</div>;
        }
      `);
      expect(okOverride.error).toBeUndefined();
      expect(textOf(okOverride.frame!.root[0]!)).toBe("42|true|true");
    } finally {
      rt.dispose();
    }

    const transformed = esmBundleToCjs(
      'import*as R from"react";function scale(x){return x*10}var d=scale;export{scale as scaleLinear,d as default};',
    );
    expect(transformed).toContain('var R=require("react");');
    expect(transformed).toContain('exports["scaleLinear"]=scale;');
    expect(transformed).toContain('exports["default"]=d;');

    const stubFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url === "https://esm.sh/mini-scale@1.0.0?bundle&target=es2020&external=react,react/jsx-runtime") {
        return new Response(
          '/* esm.sh */\nexport * from "/mini-scale@1.0.0/es2020/mini-scale.bundle.mjs";\nexport { default } from "/mini-scale@1.0.0/es2020/mini-scale.bundle.mjs";\n',
          { status: 200, headers: { "content-type": "application/javascript" } },
        );
      }
      if (url === "https://esm.sh/mini-scale@1.0.0/es2020/mini-scale.bundle.mjs") {
        return new Response(
          'function mul(x){return x*3}var def=mul;export{mul as triple,def as default};',
          { status: 200, headers: { "content-type": "application/javascript" } },
        );
      }
      return new Response("not found", { status: 404 });
    };

    const stubResolver = new ModuleResolver({
      providers: [esmShProvider()],
      fetchImpl: stubFetch,
    });
    const rtCdn = new SproutRuntime({
      messageId: "m_stub_cdn",
      components: CATALOG,
      actor: AUTHOR,
      pool: null,
    });
    try {
      const src = `
        import fn, { triple } from "mini-scale@1.0.0";
        export default function App() {
          return <div>{fn(4)}+{triple(5)}</div>;
        }
      `;
      const pre = rtCdn.updateSource(src, { streaming: true });
      const fetched = await rtCdn.prefetchModules(stubResolver, pre.imports);
      expect(fetched.diagnostics).toEqual([]);
      const res = rtCdn.updateSource(src);
      expect(res.error).toBeUndefined();
      expect(textOf(res.frame!.root[0]!)).toBe("12+15");
    } finally {
      rtCdn.dispose();
    }

    const rtPtr = new SproutRuntime({
      messageId: "m_ptr_svg",
      components: CATALOG,
      actor: AUTHOR,
      pool: null,
    });
    try {
      const ptrRes = rtPtr.updateSource(`
        export const shared = { hits: { kind: "counter", write: "channelMembers" } };
        export default function Pad() {
          const hits = useShared("hits");
          const [pt, setPt] = useState("0,0");
          return (
            <svg
              viewBox="0 0 200 100"
              onPointerMove={(e) => {
                const r = e.currentTarget.getBoundingClientRect();
                setPt(Math.round(e.clientX - r.left) + "," + Math.round(e.clientY - r.top));
                hits.add(1);
              }}
            >
              <text>{pt}</text>
            </svg>
          );
        }
      `);
      expect(ptrRes.error).toBeUndefined();
      const svgEl = ptrRes.frame!.root[0] as { events?: Record<string, string> };
      const moveId = svgEl.events?.pointerMove;
      expect(moveId).toBeTruthy();
      const disp = rtPtr.dispatch(moveId!, [
        { $event: { type: "pointermove", clientX: 145, clientY: 65, rectLeft: 100, rectTop: 20, rectWidth: 200, rectHeight: 100 } },
      ]);
      expect(textOf(disp.frame!.root[0]!)).toBe("45,45");
      expect(disp.diagnostics.some((d) => d.code === "ORIGIN_DENIED")).toBe(true);
    } finally {
      rtPtr.dispose();
    }

    const badCanvas = await selfCheckSprout({
      source: `
        export default function BadCanvas() {
          return <div><canvas width={300} height={200} /></div>;
        }
      `,
      probeInteractions: true,
    });
    expect(badCanvas.ok).toBe(false);
    expect(badCanvas.needsAction).toBe(true);
    expect(badCanvas.diagnostics.some((d) => d.code === "TAG_BLOCKED")).toBe(true);
  });
});
