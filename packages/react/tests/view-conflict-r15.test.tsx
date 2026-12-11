// @vitest-environment jsdom
import { act, createRef } from "react";
import { createRoot, hydrateRoot } from "react-dom/client";
import { renderToString } from "react-dom/server";
import {
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from "vitest";

import type { SharedOpRequest, StaticTreeSnapshot, ViewerSnapshot } from "@sprout-build/protocol";
import * as sproutCore from "@sprout-build/core";
import { SproutStaticView } from "../src/static";
import type { SproutComponentRegistry, SproutViewHandle } from "../src/view";
import { SproutView } from "../src/view";
import { AUTHOR, TEST_COMPONENTS, flushMicrotasks } from "./helpers";

let mountNode: HTMLDivElement | null = null;
const originalIO = globalThis.IntersectionObserver;

function makeMount(): { root: ReturnType<typeof createRoot>; el: HTMLDivElement } {
  mountNode = document.createElement("div");
  document.body.appendChild(mountNode);
  return { root: createRoot(mountNode), el: mountNode };
}

beforeAll(async () => {
  await sproutCore.initEngine();
});

afterEach(() => {
  vi.useRealTimers();
  globalThis.IntersectionObserver = originalIO;
  mountNode?.remove();
  mountNode = null;
});

describe("@sprout-build/react view: conflict probe & SSR regressions R15", () => {
  it("R15 (Round-4 review + Kirby r4 UI): Use-mine re-runs input handler (never writes unaccepted drafts, hides Use mine with Kirby copy), unseeded SSR strips id/name/for/url(#...)/use cleanly", async () => {
    await sproutCore.initEngine();

    // 1. Must-Fix #2 + Kirby msg=c930ff5b: filtered ZIP input, computed yes/no input, multi-state input, & numeric input
    const emitted: SharedOpRequest[] = [];
    const viewRef = createRef<SproutViewHandle>();
    const r4Source = `
      export const shared = {
        a: { kind: "field", value: "string<=300", initial: "A0", write: "channelMembers", conflictMode: "ifSeq" },
        pay: { kind: "field", value: "string<=300", initial: "P0", write: "channelMembers", conflictMode: "ifSeq" },
        zip: { kind: "field", value: "string<=300", initial: "", write: "channelMembers", conflictMode: "ifSeq" },
        ok: { kind: "field", value: "string<=300", initial: "no", write: "channelMembers", conflictMode: "ifSeq" },
        num: { kind: "field", value: "number", initial: 1, write: "channelMembers", conflictMode: "ifSeq" },
        short: { kind: "field", value: "string<=5", initial: "hi", write: "channelMembers", conflictMode: "ifSeq" },
      };
      export default function R4Conflict() {
        const a = useShared("a");
        const p = useShared("pay");
        const z = useShared("zip");
        const ok = useShared("ok");
        const n = useShared("num");
        const s = useShared("short");
        return (
          <Card title="R4">
            <Input data-testid="both" label="Nickname" value={String(a.value ?? "")} onValueChange={(v) => { a.set(v); p.set(v); }} />
            <Input data-testid="zip" label="ZIP" value={String(z.value ?? "")} onValueChange={(v) => { if (/^[0-9]*$/.test(v)) z.set(v); }} />
            <Input data-testid="yes" label="Confirm" value="" onValueChange={(v) => { ok.set(v === "yes" ? "yes" : "no"); }} />
            <Input data-testid="num" label="Qty" value={String(n.value ?? "")} onValueChange={(v) => { n.set(Number(v)); }} />
            <Input data-testid="short" label="Code" value={String(s.value ?? "")} onValueChange={(v) => { s.set(v); }} />
          </Card>
        );
      }
    `;
    const baseSnap: ViewerSnapshot = {
      protocolVersion: 2,
      seq: 3,
      lockedStates: [],
      states: {
        a: { kind: "field", value: "A0", seq: 1, updatedBy: "u" },
        pay: { kind: "field", value: "P0", seq: 1, updatedBy: "u" },
        zip: { kind: "field", value: "", seq: 1, updatedBy: "u" },
        ok: { kind: "field", value: "no", seq: 1, updatedBy: "u" },
        num: { kind: "field", value: 1, seq: 1, updatedBy: "u" },
        short: { kind: "field", value: "hi", seq: 1, updatedBy: "u" },
      },
    };
    const labeledComponents: SproutComponentRegistry = TEST_COMPONENTS;
    const { root, el } = makeMount();
    await act(async () => {
      root.render(
        <SproutView
          ref={viewRef}
          messageId="msg_r15_conflict"
          source={r4Source}
          components={labeledComponents}
          actor={AUTHOR}
          pool={null}
          snapshot={baseSnap}
          hydrateMode="eager"
          locale="zh"
          loadCore={async () => sproutCore}
          onSharedOp={(req) => {
            emitted.push(req);
          }}
        />,
      );
    });
    await flushMicrotasks();

    const setVal = (inp: HTMLInputElement, val: string) => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
      setter.call(inp, val);
      inp.dispatchEvent(new Event("input", { bubbles: true }));
    };

    // Case A: dual-state handler where only `pay` conflicted -> Use mine sends ONLY `pay`, never double-sends `a`
    await act(async () => {
      setVal(el.querySelector('[data-testid="both"]') as HTMLInputElement, "bob");
    });
    const opPay = emitted.find((o) => o.state === "pay")!;
    await act(async () => {
      viewRef.current!.rejectSharedOp(opPay.opId, "conflict", undefined, {
        currentSeq: 5,
        currentValue: "THEIRS-PAY",
        updatedBy: "Martin",
      });
    });
    const beforeA = emitted.length;
    await act(async () => {
      (el.querySelector('[data-conflict-state="pay"] [data-sprout-conflict-mine]') as HTMLButtonElement).click();
    });
    expect(emitted.slice(beforeA).map((o) => `${o.state}=${JSON.stringify(o.op)}@${o.ifSeq}`)).toEqual([
      'pay={"type":"set","value":"bob"}@5',
    ]);

    // Case B: filtered ZIP input + invalid draft "DROP TABLE" -> hides "用我的", shows Kirby's copy, keeps only "用 Martin 的";
    // editing back to "456" restores "用我的" and sends "456"@5
    const zipIn = el.querySelector('[data-testid="zip"]') as HTMLInputElement;
    await act(async () => {
      setVal(zipIn, "123");
    });
    const opZip = emitted[emitted.length - 1]!;
    await act(async () => {
      viewRef.current!.rejectSharedOp(opZip.opId, "conflict", undefined, {
        currentSeq: 5,
        currentValue: "999",
        updatedBy: "Martin",
      });
    });
    await act(async () => {
      setVal(zipIn, "DROP TABLE");
    });
    const zipRow = el.querySelector('[data-conflict-state="zip"]')!;
    expect(zipRow.hasAttribute("data-conflict-draft-unaccepted")).toBe(true);
    expect(zipRow.querySelector("[data-sprout-conflict-value]")?.textContent).toContain("这张卡不接受你现在写的内容");
    expect(zipRow.querySelector("[data-sprout-conflict-mine]")).toBeNull();
    expect(zipRow.querySelector("[data-sprout-conflict-theirs]")?.textContent).toBe("用 Martin 的");
    await act(async () => {
      setVal(zipIn, "456");
    });
    expect(zipRow.hasAttribute("data-conflict-draft-unaccepted")).toBe(false);
    const zipMineBtn = el.querySelector('[data-conflict-state="zip"] [data-sprout-conflict-mine]') as HTMLButtonElement;
    expect(zipMineBtn).not.toBeNull();
    const beforeZip = emitted.length;
    await act(async () => {
      zipMineBtn.click();
    });
    expect(emitted.slice(beforeZip)).toHaveLength(1);
    expect(emitted[beforeZip]!.op).toEqual({ type: "set", value: "456" });
    expect(emitted[beforeZip]!.ifSeq).toBe(5);

    // Case C: computed yes/no handler -> typing "anything else" + clicking "用我的" sends handler's `"no"`, NEVER `"anything else"`
    const yesIn = el.querySelector('[data-testid="yes"]') as HTMLInputElement;
    await act(async () => {
      setVal(yesIn, "yes");
    });
    const opOk = emitted[emitted.length - 1]!;
    await act(async () => {
      viewRef.current!.rejectSharedOp(opOk.opId, "conflict", undefined, {
        currentSeq: 5,
        currentValue: "no",
        updatedBy: "Martin",
      });
    });
    await act(async () => {
      setVal(yesIn, "anything else");
    });
    const beforeOk = emitted.length;
    await act(async () => {
      (el.querySelector('[data-conflict-state="ok"] [data-sprout-conflict-mine]') as HTMLButtonElement).click();
    });
    expect(emitted.slice(beforeOk)).toHaveLength(1);
    expect(emitted[beforeOk]!.op).toEqual({ type: "set", value: "no" });

    // Case D1: numeric input with unguarded `n.set(Number(v))`: typing `"abc"` makes handler emit `null` -> "用我的" sends `null@5` (NEVER stale `42`!)
    const numIn = el.querySelector('[data-testid="num"]') as HTMLInputElement;
    await act(async () => {
      setVal(numIn, "42");
    });
    const opNum = emitted[emitted.length - 1]!;
    await act(async () => {
      viewRef.current!.rejectSharedOp(opNum.opId, "conflict", undefined, {
        currentSeq: 5,
        currentValue: 7,
        updatedBy: "Martin",
      });
    });
    await act(async () => {
      setVal(numIn, "abc");
    });
    expect(numIn.value).toBe("abc");
    const beforeNum = emitted.length;
    await act(async () => {
      (el.querySelector('[data-conflict-state="num"] [data-sprout-conflict-mine]') as HTMLButtonElement).click();
    });
    expect(emitted.slice(beforeNum)).toHaveLength(1);
    expect(emitted[beforeNum]!.op).toEqual({ type: "set", value: null });
    expect(emitted[beforeNum]!.ifSeq).toBe(5);

    // Case D2: schema-rejected draft (`string<=5` typed `"123456"`) -> hides "用我的", shows Kirby's copy, suppresses duplicate rule rejection row, box keeps `"123456"`
    const shortIn = el.querySelector('[data-testid="short"]') as HTMLInputElement;
    await act(async () => {
      setVal(shortIn, "ok1");
    });
    const opShort = emitted[emitted.length - 1]!;
    await act(async () => {
      viewRef.current!.rejectSharedOp(opShort.opId, "conflict", undefined, {
        currentSeq: 5,
        currentValue: "them",
        updatedBy: "Martin",
      });
    });
    await act(async () => {
      setVal(shortIn, "123456");
    });
    expect(shortIn.value).toBe("123456");
    expect(el.querySelector('[data-conflict-state="short"] [data-sprout-conflict-mine]')).toBeNull();
    expect(el.querySelector('[data-conflict-state="short"] [data-sprout-conflict-value]')?.textContent).toContain("这张卡不接受你现在写的内容");
    expect(el.querySelector('[data-sprout-rejection]')).toBeNull();

    await act(async () => {
      root.unmount();
    });

    // 2. Must-Fix #3: Unseeded SSR strips `id`, `name`, `for`, local `#` refs, SVG `url(#...)`, `<use>`, and `<style>` (0 cross-card collision, 0 hydration error)
    const refSnap: StaticTreeSnapshot = {
      protocolVersion: 2,
      stateSeq: 0,
      root: {
        id: "r",
        tag: "div",
        children: [
          { id: "st", tag: "style", children: [".box{color:red}"] },
          { id: "lb", tag: "label", props: { htmlFor: "cb" }, children: ["Check"] },
          { id: "cb", tag: "input", props: { id: "cb", type: "checkbox", name: "grp" } },
          { id: "lk", tag: "a", props: { href: "#cb" }, children: ["Jump"] },
          {
            id: "sv",
            tag: "svg",
            props: { viewBox: "0 0 10 10" },
            children: [
              { id: "df", tag: "defs", children: [{ id: "g1", tag: "linearGradient", props: { id: "grad" }, children: [{ id: "s0", tag: "stop", props: { offset: "0", stopColor: "red" } }] }] },
              { id: "rc", tag: "rect", props: { fill: "url(#grad)", width: 10, height: 10 } },
              { id: "u1", tag: "use", props: { href: "#grad" } },
            ],
          },
        ],
      },
    };
    const ssrUnseededHtml = renderToString(<SproutStaticView snapshot={refSnap} components={TEST_COMPONENTS} />);
    expect(ssrUnseededHtml).not.toContain('id="');
    expect(ssrUnseededHtml).not.toContain('for="');
    expect(ssrUnseededHtml).not.toContain('name="');
    expect(ssrUnseededHtml).not.toContain("url(#");
    expect(ssrUnseededHtml).not.toContain('href="#');
    expect(ssrUnseededHtml).not.toContain("<use");
    expect(ssrUnseededHtml).not.toContain("color:red");

    const ssrSeededHtml = renderToString(<SproutStaticView scopeSeed="card_a" snapshot={refSnap} components={TEST_COMPONENTS} />);
    expect(ssrSeededHtml).toContain('for="sp_');
    expect(ssrSeededHtml).toContain('name="sp_');
    expect(ssrSeededHtml).toContain("url(#sp_");
    expect(ssrSeededHtml).toContain("color:red");

    const hEl = document.createElement("div");
    hEl.innerHTML = ssrUnseededHtml;
    document.body.appendChild(hEl);
    const hErrs: unknown[] = [];
    const origErr2 = console.error;
    console.error = (...a: unknown[]) => hErrs.push(a);
    let hr: ReturnType<typeof hydrateRoot> | null = null;
    try {
      await act(async () => {
        hr = hydrateRoot(hEl, <SproutStaticView snapshot={refSnap} components={TEST_COMPONENTS} />);
      });
      expect(hErrs).toHaveLength(0);
      // After client mount, scoped id/for/name/url(#...) are restored under a per-mount prefix
      expect(hEl.querySelector("label")?.getAttribute("for")).toMatch(/^sp_r\d+_cb$/);
      expect(hEl.querySelector("input")?.getAttribute("id")).toMatch(/^sp_r\d+_cb$/);
      expect(hEl.querySelector("input")?.getAttribute("name")).toMatch(/^sp_r\d+_grp$/);
      expect(hEl.querySelector("rect")?.getAttribute("fill")).toMatch(/^url\(#sp_r\d+_grad\)$/);
    } finally {
      console.error = origErr2;
      await act(async () => {
        hr?.unmount();
      });
      hEl.remove();
    }
  });

});
