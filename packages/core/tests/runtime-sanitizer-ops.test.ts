import { beforeAll, describe, expect, it } from "vitest";
import { validateVNodeTree } from "@sprout-build/protocol";
import type { SharedOpRequest, VElement as ProtocolVElement } from "@sprout-build/protocol";
import { SproutRuntime, initEngine, sanitizeV2Frame } from "../src/index";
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

describe("@sprout-build/core runtime: cancel/host ops & HTML/CSS/SVG sanitizer regressions", () => {
  it("supports cancelPendingOp, clearStateFeedback, and host-only submitHostOp for retries and conflicts", () => {
    const emitted: SharedOpRequest[] = [];
    const rt = new SproutRuntime({
      messageId: "msg_host_helpers",
      scopeId: "host_helpers_",
      components: TEST_CATALOG,
      actor: AUTHOR_ACTOR,
      pool: null,
      callbacks: {
        onSharedOp: (wire) => emitted.push(wire),
      },
    });
    const init = rt.updateSource(`
      export const shared = {
        title: { kind: "field", value: "string<=80", initial: "Draft", write: "channelMembers", conflictMode: "ifSeq" },
        phase: { kind: "stage", stages: ["open", "closed"], initial: "open", advance: { "open->closed": "author" }, locks: { closed: ["title"] } }
      };
      export default function App() {
        const t = useShared("title");
        const p = useShared("phase");
        return (
          <Card title="H">
            <Text>{t.value}|{t.pending ? "P" : "S"}|{t.lastError ?? "none"}|{t.conflict ? "C" : "ok"}|{p.pending ? "SP" : "SS"}</Text>
            <Button onClick={() => t.set("Updated")}>Edit</Button>
            <Button onClick={() => p.advance("closed")}>Close</Button>
          </Card>
        );
      }
    `);

    const btns = (init.frame!.root[0] as { children?: unknown[] }).children!.filter(
      (n): n is { tag: string; events?: Record<string, string> } =>
        typeof n === "object" && n !== null && (n as { tag?: string }).tag === "Button",
    );
    const editBtn = btns[0]!;
    const closeBtn = btns[1]!;

    // 1. Cancel irreversible stage op cleanly with zero lastError
    const closeDisp = rt.dispatch(closeBtn.events!.click!);
    expect(textContent(findV2ByTag(closeDisp.frame!.root, "Text")!)).toBe("Draft|S|none|ok|SP");
    const cancelledFrame = rt.cancelPendingOp(emitted[0]!.opId);
    expect(cancelledFrame).not.toBeNull();
    expect(textContent(findV2ByTag(cancelledFrame!.root, "Text")!)).toBe("Draft|S|none|ok|SS");
    expect(rt.getPendingOps()).toHaveLength(0);

    // 2. Field conflict -> clearStateFeedback ("Use theirs") and submitHostOp ("Keep mine")
    const editDisp = rt.dispatch(editBtn.events!.click!);
    expect(textContent(findV2ByTag(editDisp.frame!.root, "Text")!)).toBe("Updated|P|none|ok|SS");
    const editOp = emitted[1]!;

    const rejected = rt.rejectSharedOp(editOp.opId, "conflict", undefined, {
      currentSeq: 2,
      currentValue: "Alice Edit",
      updatedBy: "alice",
    });
    expect(textContent(findV2ByTag(rejected!.root, "Text")!)).toBe("Draft|S|conflict|C|SS");

    const cleared = rt.clearStateFeedback("title");
    expect(textContent(findV2ByTag(cleared!.root, "Text")!)).toBe("Draft|S|none|ok|SS");

    // Advance confirmed snapshot to seq 2, then resubmit "Keep mine" via submitHostOp with ifSeq=2
    rt.setViewerSnapshot({
      protocolVersion: 2,
      seq: 2,
      lockedStates: [],
      states: {
        title: { kind: "field", value: "Alice Edit", seq: 2, updatedBy: "alice" },
        phase: { kind: "stage", current: "open", seq: 0, updatedBy: null },
      },
    });
    const retryRes = rt.submitHostOp({ ...editOp, opId: "retry_keep_mine", ifSeq: 2 });
    expect(retryRes.ok).toBe(true);
    if (retryRes.ok) {
      expect(retryRes.wireOp.opId).toBe("retry_keep_mine");
      expect(retryRes.wireOp.ifSeq).toBe(2);
      expect(textContent(findV2ByTag(retryRes.frame!.root, "Text")!)).toBe("Updated|P|none|ok|SS");
    }

    // Locking the stage rejects any subsequent host retry via protocol validation
    rt.cancelPendingOp("retry_keep_mine");
    rt.setViewerSnapshot({
      protocolVersion: 2,
      seq: 3,
      lockedStates: ["title"],
      states: {
        title: { kind: "field", value: "Alice Edit", seq: 2, updatedBy: "alice" },
        phase: { kind: "stage", current: "closed", seq: 3, updatedBy: "author" },
      },
    });
    const lockedRetry = rt.submitHostOp({ ...editOp, opId: "retry_after_lock", ifSeq: 2 });
    expect(lockedRetry.ok).toBe(false);
    if (!lockedRetry.ok) {
      expect(lockedRetry.rejection.code).toBe("stage_locked");
    }
    rt.dispose();
  });

  it("rejects >256-key maps with TREE_LIMIT diagnostics consistently with protocol validator and survives revoked/sparse proxies", () => {
    const mkMap = (n: number, val: unknown = "v") => {
      const o: Record<string, unknown> = {};
      for (let i = 0; i < n; i++) o[`k${i}`] = val;
      return o;
    };
    const opts = {
      components: TEST_CATALOG,
      stateSeq: 0,
      scopeId: "s_k256_",
      pendingStates: [] as const,
      pendingNodeIds: [] as const,
      lockedStates: [] as const,
    };

    const propsOver = sanitizeV2Frame(
      { revision: 1, root: [{ id: "p1", tag: "Text", props: mkMap(300), children: ["hi"] }] },
      opts,
    );
    expect(propsOver.root).toEqual([]);
    expect(propsOver.diagnostics?.some((d) => d.code === "TREE_LIMIT" && d.message.includes("256"))).toBe(true);

    const eventsOver = sanitizeV2Frame(
      { revision: 1, root: [{ id: "e1", tag: "Button", events: mkMap(300, "h1"), children: ["go"] }] },
      opts,
    );
    expect(eventsOver.root).toEqual([]);
    expect(eventsOver.diagnostics?.some((d) => d.code === "TREE_LIMIT" && d.message.includes("256"))).toBe(true);

    const slotsOver = sanitizeV2Frame(
      { revision: 1, root: [{ id: "s1", tag: "Card", slots: mkMap(300, []), children: ["body"] }] },
      opts,
    );
    expect(slotsOver.root).toEqual([]);
    expect(slotsOver.diagnostics?.some((d) => d.code === "TREE_LIMIT" && d.message.includes("256"))).toBe(true);

    // Revoked proxies and 4B sparse arrays never throw or hang
    const rev = Proxy.revocable({ id: "r", tag: "Card" }, {});
    rev.revoke();
    const revArr = Proxy.revocable([] as unknown[], {});
    revArr.revoke();
    const sparse: unknown[] = [];
    sparse.length = 4_294_967_295;
    expect(sanitizeV2Frame({ revision: 1, root: [rev.proxy] }, opts).root).toEqual([]);
    expect(sanitizeV2Frame({ revision: 1, root: [{ id: "a", tag: "Card", children: revArr.proxy }] }, opts).root).toHaveLength(1);
    const t0 = performance.now();
    sanitizeV2Frame({ revision: 1, root: [{ id: "a", tag: "Card", children: sparse }] }, opts);
    expect(performance.now() - t0).toBeLessThan(1000);
  });

  it("supports Phase 1D HTML/CSS/SVG + inline PNG + catalog style/className while blocking unsafe tags/CSS/resources", () => {
    const TINY_PNG =
      "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

    const src = `
      export default function HtmlCssCard() {
        const [val, setVal] = useState("hello");
        return (
          <Card title="Styled" className="outer" style={{ borderRadius: 14, viewTransitionName: "root" }}>
            <style>{\`
              :root { --chip: #2563eb; }
              .hero { color: var(--chip); animation: pop 1s ease; }
              #target { padding: 8px; anchor-name: --bad; }
              @keyframes pop { from { opacity: 0; } to { opacity: 1; } }
              @import url("https://evil.test/a.css");
            \`}</style>
            <div id="target" className="hero" popover="auto" style={{ display: "grid", gap: 6, backgroundImage: "url(https://evil.test/x.png)" }}>
              <label htmlFor="target">Field</label>
              <a href="#target">Jump</a>
              <input type="text" value={val} onChange={(e) => setVal(e.value ?? "")} />
              <input type="password" placeholder="blocked" />
              <dialog open>Modal spoof</dialog>
              <title>Document title hijack</title>
              <img src="${TINY_PNG}" alt="inline ok" width={1} height={1} />
              <img src="https://evil.test/blocked.png" alt="Blocked photo" />
              <svg viewBox="0 0 24 24">
                <defs><g id="ic"><circle cx={12} cy={12} r={8} /></g></defs>
                <title>SVG accessible title</title>
                <use href="#ic" fill="currentColor" />
              </svg>
            </div>
          </Card>
        );
      }
    `;

    const rt = new SproutRuntime({
      messageId: "msg_html_css_1d",
      scopeId: "s1d_",
      components: TEST_CATALOG,
      actor: AUTHOR_ACTOR,
      pool: null,
    });
    const res = rt.updateSource(src);
    expect(res.error).toBeUndefined();
    expect(res.frame).not.toBeNull();

    // Emitted VNode tree MUST pass protocol `validateVNodeTree` cleanly
    for (const node of res.frame!.root) {
      const check = validateVNodeTree(node, TEST_CATALOG);
      expect(check, JSON.stringify(check.diagnostics)).toEqual({ ok: true, diagnostics: [] });
    }

    // Diagnostics record blocked password input, dialog, stray title, popover, forbidden CSS, and blocked image
    expect(res.diagnostics.some((d) => d.code === "TAG_BLOCKED" && d.message.includes("password"))).toBe(true);
    expect(res.diagnostics.some((d) => d.code === "TAG_BLOCKED" && d.message.includes("dialog"))).toBe(true);
    expect(res.diagnostics.some((d) => d.code === "TAG_BLOCKED" && d.message.includes("title"))).toBe(true);
    expect(res.diagnostics.some((d) => d.code === "PROP_DROPPED" && d.message.includes("popover"))).toBe(true);
    expect(res.diagnostics.some((d) => d.code === "STYLE_DROPPED")).toBe(true);
    expect(res.diagnostics.some((d) => d.code === "RESOURCE_BLOCKED")).toBe(true);

    // Card custom className + sanitized style (viewTransitionName dropped, borderRadius kept)
    const card = findV2ByTag(res.frame!.root, "Card")!;
    expect(card.props?.className).toBe("outer");
    expect(card.props?.style).toEqual({ borderRadius: 14 });

    // `<style>` sanitized (no @import / anchor-name), `#target` consistently scoped with HTML id/htmlFor/href
    const styleEl = findV2ByTag(res.frame!.root, "style")!;
    const cssText = textContent(styleEl);
    expect(cssText).toContain("#s1d_target{padding:8px}");
    expect(cssText).not.toContain("@import");
    expect(cssText).not.toContain("anchor-name");

    const divEl = findV2ByTag(res.frame!.root, "div")!;
    expect(divEl.props?.id).toBe("s1d_target");
    expect(divEl.props?.popover).toBeUndefined();
    expect(divEl.props?.style).toEqual({ display: "grid", gap: 6 });
    expect(findV2ByTag(res.frame!.root, "label")!.props?.htmlFor).toBe("s1d_target");
    expect(findV2ByTag(res.frame!.root, "a")!.props?.href).toBe("#s1d_target");

    // Inline PNG survived; blocked external image degraded to accessible `<span role="img" aria-label="...">`
    const imgs = collectV2ByTag(res.frame!.root, "img");
    expect(imgs).toHaveLength(1);
    expect(imgs[0]!.props?.src).toBe(TINY_PNG);
    const spans = collectV2ByTag(res.frame!.root, "span");
    expect(spans.some((s) => s.props?.role === "img" && s.props?.["aria-label"] === "Blocked photo")).toBe(true);

    // `<dialog>` and `<input type="password">` dropped; `<title>` inside `<svg>` + `<use href="#s1d_ic">` kept
    expect(findV2ByTag(res.frame!.root, "dialog")).toBeNull();
    const inputs = collectV2ByTag(res.frame!.root, "input");
    expect(inputs).toHaveLength(1);
    expect(inputs[0]!.props?.type).toBe("text");
    expect(findV2ByTag(res.frame!.root, "title")).toBeDefined();
    expect(findV2ByTag(res.frame!.root, "use")!.props?.href).toBe("#s1d_ic");

    rt.dispose();

    // Host-configured `resolveResource` + `resourcePolicy` allows approved external image origin
    const rtWithResolver = new SproutRuntime({
      messageId: "msg_html_img_resolver",
      scopeId: "s1r_",
      components: TEST_CATALOG,
      actor: AUTHOR_ACTOR,
      pool: null,
      resolveResource: (url) => (url.startsWith("https://cdn.raft.build/") ? url : null),
      resourcePolicy: { origins: ["https://cdn.raft.build"] },
    });
    const imgRes = rtWithResolver.updateSource(`
      export default function ImgCard() {
        return (
          <div>
            <img src="https://cdn.raft.build/ok.png" alt="ok" />
            <img src="https://evil.test/no.png" alt="no" />
          </div>
        );
      }
    `);
    expect(imgRes.error).toBeUndefined();
    const allowedImgs = collectV2ByTag(imgRes.frame!.root, "img");
    expect(allowedImgs).toHaveLength(1);
    expect(allowedImgs[0]!.props?.src).toBe("https://cdn.raft.build/ok.png");
    rtWithResolver.dispose();

    // Round-2 security regressions in QuickJS end-to-end:
    // - `<form name="getElementById">` / `<img name="createElement">` dropped; radio `name` scoped
    // - `View-Transition-Name`, `WebkitTextSecurity`, `appearance: base-select`, `::picker(select)`, `"/*" url(...)` blocked
    // - 7-layer SVG `<use>` billion-laughs bomb pruned with `TREE_LIMIT` and passes `validateVNodeTree`
    // - Throwing `resolveResource` caught cleanly without crashing `sanitizeV2Frame`
    const rtSec = new SproutRuntime({
      messageId: "msg_r2_sec",
      scopeId: "sr2_",
      components: TEST_CATALOG,
      actor: AUTHOR_ACTOR,
      pool: null,
      resolveResource: () => {
        throw new Error("boom-resolver");
      },
    });
    const secRes = rtSec.updateSource(`
      export default function SecProbe() {
        const defs = [<g key="l0" id="l0"><rect width={1} height={1} /></g>];
        for (let d = 1; d <= 5; d++) {
          const uses = [];
          for (let k = 0; k < 5; k++) uses.push(<use key={k} href={"#l" + (d - 1)} />);
          defs.push(<g key={"l" + d} id={"l" + d}>{uses}</g>);
        }
        return (
          <div>
            <style>{\`
              select, ::picker(select) { appearance: base-select; }
              li::before { content: "\\\\2f*" url(http://127.0.0.1:9/x.png); }
              a { View-Transition-Name: pwn; -webkit-line-clamp: 2; color: red; }
            \`}</style>
            <form name="getElementById">
              <img name="createElement" src="${TINY_PNG}" alt="ok" />
              <img src="https://cdn.raft.build/boom.png" alt="fallback" />
              <input type="radio" name="plan" />
              <input type="text" style={{ WebkitTextSecurity: "disc", listStyle: '"/*" url(http://127.0.0.1:9/z.png)' }} />
            </form>
            <svg viewBox="0 0 10 10">
              <defs>{defs}</defs>
              <use href="#l5" />
            </svg>
          </div>
        );
      }
    `);
    expect(secRes.error).toBeUndefined();
    expect(validateVNodeTree(secRes.frame!.root[0]!, TEST_CATALOG)).toEqual({ ok: true, diagnostics: [] });
    const secStyle = textContent(findV2ByTag(secRes.frame!.root, "style")!);
    expect(secStyle).toContain("-webkit-line-clamp:2");
    expect(secStyle).not.toContain("base-select");
    expect(secStyle).not.toContain("picker");
    expect(secStyle).not.toContain("127.0.0.1");
    expect(secStyle.toLowerCase()).not.toContain("view-transition");
    expect(findV2ByTag(secRes.frame!.root, "form")!.props?.name).toBeUndefined();
    expect(findV2ByTag(secRes.frame!.root, "img")!.props?.name).toBeUndefined();
    expect(collectV2ByTag(secRes.frame!.root, "input")[0]!.props?.name).toBe("sr2_plan");
    expect(collectV2ByTag(secRes.frame!.root, "input")[1]!.props?.style).toBeUndefined();
    // All nested `<use>` bombs pruned, keeping only safe leaf `<use href="#sr2_l0">`
    const survivingUses = collectV2ByTag(secRes.frame!.root, "use");
    expect(survivingUses.every((u) => u.props?.href === "#sr2_l0")).toBe(true);
    expect(secRes.diagnostics.some((d) => d.code === "TREE_LIMIT" && d.message.includes("<use>"))).toBe(true);
    rtSec.dispose();

    // Round-2 review regressions:
    // - `<div cite="https://...">` dropped to maintain sanitizer/validator parity
    // - Nested `<form>` inside `<form>` dropped
    // - Decoy duplicate IDs, forged `h_<16-hex>` IDs, and depth>1 marker/mask/pattern chains cleaned
    // - `<style>` `[name=]`/`#id`/`[for=]`/`[href="#q"]` scoped identically to sanitized HTML attrs
    const rtR2 = new SproutRuntime({
      messageId: "r2_sec",
      components: TEST_CATALOG,
      actor: AUTHOR_ACTOR,
      pool: null,
      scopeId: "k_",
    });
    const r2Res = rtR2.updateSource(`
      export default function R2Sec() {
        return (
          <div cite="https://example.com">
            <style>{\`input[name="plan"]{color:red} #q{color:blue} label[for=q]{color:green} a[href="#q"]{color:teal}\`}</style>
            <input type="radio" name="plan" id="q" />
            <label htmlFor="q">Q</label>
            <a href="#q">Jump</a>
            <form>
              <p><form><input type="text" name="nested" /></form></p>
            </form>
            <Card title="decoy"><svg><g id="dup" /></svg></Card>
            <svg viewBox="0 0 10 10">
              <defs>
                <g id="dup"><circle r="1" /></g>
                <marker id="m1"><path d="M0 0" markerMid="url(#m2)" /></marker>
                <marker id="m2"><path d="M0 0" /></marker>
              </defs>
              <use href="#dup" />
              <path d="M0 0" markerMid="url(#m1)" />
            </svg>
          </div>
        );
      }
    `);
    expect(r2Res.error).toBeUndefined();
    expect(validateVNodeTree(r2Res.frame!.root[0]!, TEST_CATALOG)).toEqual({ ok: true, diagnostics: [] });
    expect((r2Res.frame!.root[0] as ProtocolVElement).props?.cite).toBeUndefined();
    expect(collectV2ByTag(r2Res.frame!.root, "form")).toHaveLength(1);
    // Keep-first duplicate `id`: first `<g id="k_dup">` stays, second `<g>` has its `id` stripped so decoy bomb cannot resolve to it; `<marker>` removed
    expect(collectV2ByTag(r2Res.frame!.root, "marker")).toHaveLength(0);
    const gs = collectV2ByTag(r2Res.frame!.root, "g");
    expect(gs.filter((g) => g.props?.id === "k_dup")).toHaveLength(1);
    expect(gs[1]?.props?.id).toBeUndefined();
    const r2Style = textContent(findV2ByTag(r2Res.frame!.root, "style")!);
    expect(r2Style).toContain('input[name="k_plan"]');
    expect(r2Style).toContain("#k_q");
    expect(r2Style).toContain("label[for=k_q]");
    expect(r2Style).toContain('a[href="#k_q"]');
    rtR2.dispose();
  });

  it("Round-3 sanitizer regressions: rejects FNV-colliding overlong IDs without hashing, keeps first duplicate Figma gradient, drops pattern/mask/marker & inline trim bypasses, caps path/fan-out", async () => {
    await initEngine();
    const fnvA = `${"a".repeat(52)}XF_QJqIVclK`;
    const fnvB = `${"a".repeat(52)}pFkD2alFtyM`;
    const rtR3 = new SproutRuntime({
      messageId: "r3_sec",
      components: TEST_CATALOG,
      actor: AUTHOR_ACTOR,
      pool: null,
      scopeId: "spv2_1_",
    });
    const r3Res = rtR3.updateSource(`
      export default function R3Sec() {
        const chartPath = "M0 0 " + "L1 1 ".repeat(1100);
        const hugePath = "M0 0 " + "L1 1 ".repeat(3500);
        return (
          <div style={{ backgroundImage: "\\u00A0url(\\"http://evil.test/x\\")", ["view-transitionName"]: "hero", ["webkit-text-security"]: "disc", ["--tw-ring-inset"]: " ", color: "red" }}>
            <svg viewBox="0 0 24 24">
              <defs>
                <linearGradient id="paint0"><stop offset="0" stopColor="red" /></linearGradient>
                <g id="${fnvA}"><circle r="1" /></g>
                <g id="${fnvB}"><circle r="2" /></g>
                <pattern id="pat"><rect width="2" height="2" /></pattern>
                <mask id="msk"><rect width="2" height="2" /></mask>
                <clipPath id="badTextClip"><text>boom</text></clipPath>
              </defs>
              <rect fill="url(#paint0)" clipPath="url(#badTextClip)" />
              <use href="#${fnvB}" />
              <path d={hugePath} strokeDasharray="0.001" strokeDashoffset="2" />
              <path d={chartPath} strokeDasharray="4 2" />
            </svg>
            <svg viewBox="0 0 24 24">
              <defs>
                <linearGradient id="paint0"><stop offset="0" stopColor="blue" /></linearGradient>
              </defs>
              <rect fill="url(#paint0)" />
            </svg>
          </div>
        );
      }
    `);
    expect(r3Res.error).toBeUndefined();
    expect(validateVNodeTree(r3Res.frame!.root[0]!, TEST_CATALOG)).toEqual({ ok: true, diagnostics: [] });
    const rootStyle = (r3Res.frame!.root[0] as ProtocolVElement).props?.style as Record<string, unknown>;
    expect(rootStyle.backgroundImage).toBeUndefined();
    expect(rootStyle["view-transitionName"]).toBeUndefined();
    expect(rootStyle["webkit-text-security"]).toBeUndefined();
    expect(rootStyle.WebkitTextSecurity).toBeUndefined();
    expect(rootStyle["--tw-ring-inset"]).toBe(" ");
    expect(rootStyle.color).toBe("red");
    // Overlong IDs (`spv2_1_` + 63 > 64) dropped with zero hashing; `<use>` referencing them dropped
    expect(collectV2ByTag(r3Res.frame!.root, "use")).toHaveLength(0);
    expect(collectV2ByTag(r3Res.frame!.root, "pattern")).toHaveLength(0);
    expect(collectV2ByTag(r3Res.frame!.root, "mask")).toHaveLength(0);
    // Overlong `<path d>` (>16 KB) & SVG `strokeDasharray`/`strokeDashoffset` dropped; 5.5 KB chart path preserved
    const paths = collectV2ByTag(r3Res.frame!.root, "path");
    expect(paths[0]?.props?.d).toBeUndefined();
    expect(paths[0]?.props?.strokeDasharray).toBeUndefined();
    expect(paths[0]?.props?.strokeDashoffset).toBeUndefined();
    expect(typeof paths[1]?.props?.d).toBe("string");
    expect(paths[1]?.props?.strokeDasharray).toBeUndefined();
    // `<clipPath>` containing `<text>` is rejected so `clipPath="url(#badTextClip)"` is stripped
    expect(collectV2ByTag(r3Res.frame!.root, "rect")[0]?.props?.clipPath).toBeUndefined();
    // Dual Figma icons: first `<linearGradient id="spv2_1_paint0">` kept, second stripped; both `<rect fill="url(#spv2_1_paint0)">` kept
    const grads = collectV2ByTag(r3Res.frame!.root, "linearGradient");
    expect(grads).toHaveLength(2);
    expect(grads[0]?.props?.id).toBe("spv2_1_paint0");
    expect(grads[1]?.props?.id).toBeUndefined();
    expect(collectV2ByTag(r3Res.frame!.root, "rect").filter((r) => r.props?.fill === "url(#spv2_1_paint0)")).toHaveLength(2);
    rtR3.dispose();

    // PR 2a: card-wide 1,024-char CSS shape budget enforced across separate `<style>` blocks & inline `style` objects
    const rtShape = new SproutRuntime({
      messageId: "m_shape_cardwide",
      components: TEST_CATALOG,
      actor: AUTHOR_ACTOR,
      pool: null,
    });
    const seg200 = `M0 0${" L1 1".repeat(38)}`;
    const shapeRes = rtShape.updateSource(`
      export default function CardWideShapeCap() {
        const p = 'path("${seg200}")';
        return (
          <div>
            <style>{'.a{clip-path:' + p + '}'}</style>
            <style>{'.b{clip-path:' + p + '}'}</style>
            <style>{'.c{clip-path:' + p + '}'}</style>
            <div style={{ clipPath: p, color: "red" }} />
            <div style={{ clipPath: p, color: "green" }} />
            <div style={{ clipPath: p, color: "blue" }} />
          </div>
        );
      }
    `);
    expect(shapeRes.error).toBeUndefined();
    expect(validateVNodeTree(shapeRes.frame!.root[0]!, TEST_CATALOG)).toEqual({ ok: true, diagnostics: [] });
    // First 5 shapes fit (5 * ~197 = 985 <= 1,024); 6th exceeds card-wide budget and is dropped while `color: "blue"` survives
    const innerDivs = (shapeRes.frame!.root[0] as ProtocolVElement).children!.filter(
      (c): c is ProtocolVElement => typeof c !== "string" && c.tag === "div",
    );
    expect((innerDivs[0]?.props?.style as Record<string, unknown>)?.clipPath).toBeDefined();
    expect((innerDivs[1]?.props?.style as Record<string, unknown>)?.clipPath).toBeDefined();
    expect((innerDivs[2]?.props?.style as Record<string, unknown>)?.clipPath).toBeUndefined();
    expect((innerDivs[2]?.props?.style as Record<string, unknown>)?.color).toBe("blue");
    expect(shapeRes.diagnostics.some((d) => d.code === "STYLE_DROPPED")).toBe(true);
    rtShape.dispose();

    // PR 2a R2: reserved `ctl_` ID prefix stripped from author DOM & CSS while non-reserved `ctlbox` survives
    const rtCtl = new SproutRuntime({
      messageId: "m_ctl_reserved",
      components: TEST_CATALOG,
      actor: AUTHOR_ACTOR,
      pool: null,
    });
    const ctlRes = rtCtl.updateSource(`
      export default function CtlIdCard() {
        return (
          <div>
            <style>{"#ctl_R_p{color:red} #ctlbox{color:green}"}</style>
            <div id="ctl_R_p">decoy</div>
            <label htmlFor="ctl_R_p">lbl</label>
            <div id="ctlbox">ok</div>
          </div>
        );
      }
    `);
    expect(ctlRes.error).toBeUndefined();
    expect(validateVNodeTree(ctlRes.frame!.root[0]!, TEST_CATALOG)).toEqual({ ok: true, diagnostics: [] });
    const ctlDivs = collectV2ByTag(ctlRes.frame!.root, "div").filter((n) => n.children?.[0] === "decoy" || n.children?.[0] === "ok");
    expect(ctlDivs[0]?.props?.id).toBeUndefined();
    expect(ctlDivs[1]?.props?.id).toMatch(/^spv2_\d+_ctlbox$/);
    expect(collectV2ByTag(ctlRes.frame!.root, "label")[0]?.props?.htmlFor).toBeUndefined();
    const ctlStyle = collectV2ByTag(ctlRes.frame!.root, "style")[0]?.children?.[0] as string;
    expect(ctlStyle).not.toContain("ctl_R_p");
    expect(ctlStyle).toContain("ctlbox");
    rtCtl.dispose();

    // Mixed-case tag and attribute bypass attempts are strictly blocked/dropped under V2 allowlists
    const rtCase = new SproutRuntime({
      messageId: "m_mixed_case",
      components: TEST_CATALOG,
      actor: AUTHOR_ACTOR,
      pool: null,
    });
    const caseRes = rtCase.updateSource(`
      export default function MixedCaseBypass() {
        return (
          <div id="hero">
            {React.createElement("sTyle", null, "body { display: none; }")}
            {React.createElement("iMg", { SRC: "https://evil.test/leak.png", ALT: "blocked-mixed" })}
            {React.createElement("a", { HREF: "javascript:alert(1)" }, "bad")}
            {React.createElement("button", { FormAction: "https://evil.test/steal" }, "btn")}
            {React.createElement("aNimate", { attributeName: "HREF", to: "https://evil.test" })}
          </div>
        );
      }
    `);
    expect(caseRes.error).toBeUndefined();
    expect(validateVNodeTree(caseRes.frame!.root[0]!, TEST_CATALOG)).toEqual({ ok: true, diagnostics: [] });
    expect(collectV2ByTag(caseRes.frame!.root, "style")).toHaveLength(0);
    expect(collectV2ByTag(caseRes.frame!.root, "sTyle")).toHaveLength(0);
    expect(collectV2ByTag(caseRes.frame!.root, "iMg")).toHaveLength(0);
    expect(collectV2ByTag(caseRes.frame!.root, "img")).toHaveLength(0);
    expect(collectV2ByTag(caseRes.frame!.root, "aNimate")).toHaveLength(0);
    const caseLink = collectV2ByTag(caseRes.frame!.root, "a")[0]!;
    expect(caseLink.props?.HREF).toBeUndefined();
    expect(caseLink.props?.href).toBeUndefined();
    const caseBtn = collectV2ByTag(caseRes.frame!.root, "button")[0]!;
    expect(caseBtn.props?.FormAction).toBeUndefined();
    expect(caseBtn.props?.formAction).toBeUndefined();
    expect(caseRes.diagnostics.some((d) => d.code === "TAG_BLOCKED")).toBe(true);
    expect(caseRes.diagnostics.some((d) => d.code === "PROP_DROPPED")).toBe(true);
    rtCase.dispose();
  });
});
