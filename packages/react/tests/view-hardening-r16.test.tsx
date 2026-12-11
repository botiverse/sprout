// @vitest-environment jsdom
import { act, createRef } from "react";
import type { ReactNode } from "react";
import { createRoot } from "react-dom/client";
import {
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from "vitest";

import type { SharedOpRequest } from "@sprout-build/protocol";
import * as sproutCore from "@sprout-build/core";
import { SproutStaticView } from "../src/static";
import type {
  SproutComponentRegistry,
  SproutViewHandle,
  StaticRenderableFrame,
} from "../src/view";
import { SproutView } from "../src/view";
import { AUTHOR, TEST_COMPONENTS, flushMicrotasks } from "./helpers";

let mountNode: HTMLDivElement | null = null;
const originalIO = globalThis.IntersectionObserver;

beforeAll(async () => {
  await sproutCore.initEngine();
});

afterEach(() => {
  vi.useRealTimers();
  globalThis.IntersectionObserver = originalIO;
  mountNode?.remove();
  mountNode = null;
});

describe("@sprout-build/react view: PR 2a hardening & slow-card circuit breaker R16", () => {
  it("R16 (PR 2a hardening): card-wide 1,024 shape cap, out-of-box unsupported notice, empty number box != 0, and slow-card circuit breaker", async () => {
    // 1. Card-wide 1,024-char CSS shape cap in renderStaticTree on raw frames (across separate <style> & inline styles)
    const seg200 = `M0 0${" L1 1".repeat(38)}`;
    const rawShapeFrame: StaticRenderableFrame = {
      protocolVersion: 2,
      stateSeq: 0,
      root: [
        {
          id: "w",
          tag: "div",
          children: [
            { id: "st1", tag: "style", children: [`.a{clip-path:path("${seg200}")}`] },
            { id: "st2", tag: "style", children: [`.b{clip-path:path("${seg200}")}`] },
            { id: "st3", tag: "style", children: [`.c{clip-path:path("${seg200}")}`] },
            { id: "d1", tag: "div", props: { "data-testid": "sh1", style: { clipPath: `path("${seg200}")` } } },
            { id: "d2", tag: "div", props: { "data-testid": "sh2", style: { clipPath: `path("${seg200}")` } } },
            { id: "d3", tag: "div", props: { "data-testid": "sh3", style: { clipPath: `path("${seg200}")`, color: "blue" } } },
          ],
        },
      ],
    };
    const shEl = document.createElement("div");
    document.body.appendChild(shEl);
    const shRoot = createRoot(shEl);
    try {
      await act(async () => {
        shRoot.render(<SproutStaticView frame={rawShapeFrame} components={TEST_COMPONENTS} slowCardMs={0} />);
      });
      expect((shEl.querySelector('[data-testid="sh1"]') as HTMLElement).style.clipPath).toContain("path(");
      expect((shEl.querySelector('[data-testid="sh2"]') as HTMLElement).style.clipPath).toContain("path(");
      expect((shEl.querySelector('[data-testid="sh3"]') as HTMLElement).style.clipPath).toBe("");
      expect((shEl.querySelector('[data-testid="sh3"]') as HTMLElement).style.color).toBe("blue");
    } finally {
      await act(async () => {
        shRoot.unmount();
      });
      shEl.remove();
    }

    // 2. Out-of-box `data-sprout-notice` for unsupported PascalCase components (zero host notice inside [data-sprout-content])
    const unsupFrame: StaticRenderableFrame = {
      protocolVersion: 2,
      stateSeq: 0,
      root: [
        {
          id: "w",
          tag: "div",
          children: [
            { id: "p", tag: "p", children: ["Visible text"] },
            { id: "u", tag: "FutureSecretWidget", children: ["hidden"] },
          ],
        },
      ],
    };
    const uEl = document.createElement("div");
    document.body.appendChild(uEl);
    const uRoot = createRoot(uEl);
    try {
      await act(async () => {
        uRoot.render(<SproutStaticView frame={unsupFrame} components={TEST_COMPONENTS} locale="zh" slowCardMs={0} />);
      });
      const content = uEl.querySelector("[data-sprout-content]")!;
      expect(content.querySelector("[data-sprout-notice]")).toBeNull();
      expect(content.textContent).toBe("Visible text");
      const outNotice = uEl.querySelector('[data-sprout-frame-status] [data-sprout-notice][data-code="UNSUPPORTED_COMPONENT"]');
      expect(outNotice?.textContent).toBe("这张卡片有一部分在这里显示不了。");
      expect(outNotice?.textContent).not.toContain("FutureSecretWidget");

      // Unframed mode also keeps notice strictly outside `[data-sprout-root]`
      await act(async () => {
        uRoot.render(<SproutStaticView frame={unsupFrame} components={TEST_COMPONENTS} framed={false} locale="en" slowCardMs={0} />);
      });
      expect(uEl.querySelector("[data-sprout-root] [data-sprout-notice]")).toBeNull();
      expect(uEl.querySelector('[data-sprout-notice][data-code="UNSUPPORTED_COMPONENT"]')?.textContent).toBe(
        "Part of this card can't be shown here.",
      );
    } finally {
      await act(async () => {
        uRoot.unmount();
      });
      uEl.remove();
    }

    // 3. Empty number box != 0 (Kirby msg=e9a4b2db & Tenny msg=48ce3a73):
    //    - Non-nullable numeric field using `Number(v)`: clearing to `""` suppresses `0`, switches to unaccepted-draft row;
    //      typing `"0"` restores "用我的" and submits `0`.
    //    - Clearable numeric field (`v.trim() === "" ? clr.set(null) : clr.set(Number(v))`): clearing to `""` sends `null`.
    const numEl = document.createElement("div");
    document.body.appendChild(numEl);
    const numRoot = createRoot(numEl);
    const numRef = createRef<SproutViewHandle>();
    const numOps: SharedOpRequest[] = [];
    const numSrc = `
      export const shared = {
        qty: { kind: "field", value: "number", initial: 10, write: "channelMembers", conflictMode: "ifSeq" },
        opt: { kind: "field", value: "number", initial: 5, write: "channelMembers", conflictMode: "ifSeq" },
      };
      export default function NumConflictCard() {
        const qty = useShared("qty");
        const opt = useShared("opt");
        return (
          <div>
            <input data-testid="qty" type="number" value={qty.value === null ? "" : String(qty.value)} onChange={(e) => qty.set(Number(e.target.value))} />
            <input data-testid="opt" type="number" value={opt.value === null ? "" : String(opt.value)} onChange={(e) => {
              const s = e.target.value.trim();
              if (s === "") opt.set(null);
              else opt.set(Number(s));
            }} />
          </div>
        );
      }
    `;
    const setVal = (inp: HTMLInputElement, val: string) => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
      setter.call(inp, val);
      inp.dispatchEvent(new Event("input", { bubbles: true }));
    };
    try {
      await act(async () => {
        numRoot.render(
          <SproutView
            ref={numRef}
            messageId="m_r14_num"
            source={numSrc}
            components={TEST_COMPONENTS}
            actor={AUTHOR}
            pool={null}
            locale="zh"
            slowCardMs={0}
            hydrateMode="eager"
            loadCore={async () => sproutCore}
            onSharedOp={(op) => {
              numOps.push(op);
            }}
          />,
        );
      });
      await flushMicrotasks();

      const qtyIn = numEl.querySelector('[data-testid="qty"]') as HTMLInputElement;
      await act(async () => {
        setVal(qtyIn, "42");
      });
      const opQty = numOps[numOps.length - 1]!;
      await act(async () => {
        numRef.current!.rejectSharedOp(opQty.opId, "conflict", undefined, {
          currentSeq: 5,
          currentValue: 99,
          updatedBy: "Martin",
        });
      });

      // Clear the number box to `""`: MUST NOT send `0`, must hide "用我的" and show Kirby's copy
      const opsBeforeClear = numOps.length;
      await act(async () => {
        setVal(qtyIn, "");
      });
      expect(numOps.slice(opsBeforeClear)).toHaveLength(0);
      expect(qtyIn.value).toBe("");
      const qtyRow = numEl.querySelector('[data-conflict-state="qty"]')!;
      expect(qtyRow.hasAttribute("data-conflict-draft-unaccepted")).toBe(true);
      expect(qtyRow.querySelector("[data-sprout-conflict-mine]")).toBeNull();
      expect(qtyRow.querySelector("[data-sprout-conflict-value]")?.textContent).toContain("这张卡不接受你现在写的内容");
      expect(qtyRow.querySelector("[data-sprout-conflict-theirs]")?.textContent).toBe("用 Martin 的");

      // Typing literal `"0"` restores "用我的" and submits `0@5`
      await act(async () => {
        setVal(qtyIn, "0");
      });
      expect(qtyRow.hasAttribute("data-conflict-draft-unaccepted")).toBe(false);
      const qtyMine = numEl.querySelector('[data-conflict-state="qty"] [data-sprout-conflict-mine]') as HTMLButtonElement;
      expect(qtyMine).not.toBeNull();
      const opsBeforeZero = numOps.length;
      await act(async () => {
        qtyMine.click();
      });
      expect(numOps.slice(opsBeforeZero)).toHaveLength(1);
      expect(numOps[opsBeforeZero]!.op).toEqual({ type: "set", value: 0 });
      expect(numOps[opsBeforeZero]!.ifSeq).toBe(5);

      // Clearable numeric field: clearing to `""` emits `{ type: "set", value: null }` and stays accepted
      const optIn = numEl.querySelector('[data-testid="opt"]') as HTMLInputElement;
      await act(async () => {
        setVal(optIn, "7");
      });
      const opOpt = numOps[numOps.length - 1]!;
      await act(async () => {
        numRef.current!.rejectSharedOp(opOpt.opId, "conflict", undefined, {
          currentSeq: 6,
          currentValue: 12,
          updatedBy: "Martin",
        });
      });
      await act(async () => {
        setVal(optIn, "");
      });
      const optMine = numEl.querySelector('[data-conflict-state="opt"] [data-sprout-conflict-mine]') as HTMLButtonElement;
      expect(optMine).not.toBeNull();
      const opsBeforeOptClear = numOps.length;
      await act(async () => {
        optMine.click();
      });
      expect(numOps.slice(opsBeforeOptClear)).toHaveLength(1);
      expect(numOps[opsBeforeOptClear]!.op).toEqual({ type: "set", value: null });
      expect(numOps[opsBeforeOptClear]!.ifSeq).toBe(6);
    } finally {
      await act(async () => {
        numRoot.unmount();
      });
      numEl.remove();
    }

    // 4. Host slow-card circuit breaker (two-stage isolated single-card attribution, zero flash,
    //    session-scoped persistence across remount, Retry record clear, controlled slowPaused, hidden-tab guard)
    const waitMacro = (ms = 30) => new Promise((r) => setTimeout(r, ms));
    const slowEl = document.createElement("div");
    document.body.appendChild(slowEl);
    const slowRoot = createRoot(slowEl);
    let slowWidgetDelay = 2_000;
    let fakeClock = 1_000;
    const slowTestComponents: SproutComponentRegistry = {
      ...TEST_COMPONENTS,
      rules: { ...TEST_COMPONENTS.rules, SlowWidget: {} },
      components: {
        ...TEST_COMPONENTS.components,
        SlowWidget: function SlowWidget({ children }: { children?: ReactNode }) {
          fakeClock += slowWidgetDelay;
          return <div data-slow-widget="">{children ?? "heavy"}</div>;
        },
      },
    };
    const nowSpy = vi.spyOn(performance, "now").mockImplementation(() => fakeClock);
    const origVis = Object.getOwnPropertyDescriptor(Document.prototype, "visibilityState");
    let vis: DocumentVisibilityState = "visible";
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => vis });
    const origRaf = globalThis.requestAnimationFrame;
    const rafQueue: FrameRequestCallback[] = [];
    const flushRafs = async () => {
      for (let round = 0; round < 6; round++) {
        await act(async () => {
          while (rafQueue.length > 0) {
            const cb = rafQueue.shift()!;
            cb(fakeClock);
          }
          await waitMacro(20);
        });
      }
    };
    globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) => {
      rafQueue.push(cb);
      return rafQueue.length;
    }) as typeof requestAnimationFrame;

    try {
      // 4a. Host stall (2,000ms unrelated pause right after mount) -> ZERO cards paused,
      //     live `[data-sprout-root]` never unmounts/flashes, input focus preserved.
      const hostStallEvents: Array<{ durationMs: number; phase: "render" | "paint" }> = [];
      const trivialFrame: StaticRenderableFrame = {
        protocolVersion: 2,
        stateSeq: 0,
        root: [{ id: "w", tag: "div", children: [{ id: "in", tag: "input", props: { type: "text", defaultValue: "typing" } }] }],
      };
      let rootRemovals = 0;
      const obs = new MutationObserver((ms) => {
        for (const m of ms) {
          for (const n of Array.from(m.removedNodes)) {
            if (n instanceof Element && (n.hasAttribute("data-sprout-root") || n.querySelector("[data-sprout-root]"))) {
              rootRemovals++;
            }
          }
        }
      });
      obs.observe(slowEl, { childList: true, subtree: true });
      await act(async () => {
        slowRoot.render(
          <SproutStaticView
            frame={trivialFrame}
            components={slowTestComponents}
            readOnly={false}
            scopeSeed="r16_host_stall"
            slowCardMs={1_500}
            onSlowCard={(info) => hostStallEvents.push(info)}
          />,
        );
      });
      const origRootNode = slowEl.querySelector("[data-sprout-root]");
      const inp = slowEl.querySelector("input") as HTMLInputElement;
      inp.focus();
      // Simulate a 2,000ms unrelated host stall before the first paint completes;
      // Stage 2 isolated re-check runs cleanly (~0ms) in the next macrotask -> NOT paused!
      fakeClock += 2_000;
      await flushRafs();
      obs.disconnect();
      expect(hostStallEvents).toHaveLength(0);
      expect(slowEl.querySelector("[data-sprout-slow-fallback]")).toBeNull();
      expect(slowEl.querySelector("[data-sprout-root]")).toBe(origRootNode);
      expect(rootRemovals).toBe(0);
      expect(document.activeElement).toBe(inp);

      // 4b. Fast card FIRST + genuinely slow card SECOND in the same commit -> ONLY the slow card
      //     pauses; the fast sibling is untouched and never unmounted.
      const fastEvents: Array<{ durationMs: number; phase: "render" | "paint" }> = [];
      const slowEvents: Array<{ durationMs: number; phase: "render" | "paint" }> = [];
      const fastFrame: StaticRenderableFrame = {
        protocolVersion: 2,
        stateSeq: 0,
        root: [{ id: "f", tag: "p", children: ["Fast card"] }],
      };
      const heavyFrame: StaticRenderableFrame = {
        protocolVersion: 2,
        stateSeq: 0,
        root: [{ id: "sw", tag: "SlowWidget", children: ["Heavy card"] }],
      };
      await act(async () => {
        slowRoot.render(
          <div>
            <div data-slot="fast">
              <SproutStaticView
                frame={fastFrame}
                components={slowTestComponents}
                scopeSeed="r16_pair_fast"
                slowCardMs={1_500}
                onSlowCard={(info) => fastEvents.push(info)}
              />
            </div>
            <div data-slot="slow">
              <SproutStaticView
                frame={heavyFrame}
                components={slowTestComponents}
                fallbackText="Plain text summary"
                scopeSeed="r16_pair_slow"
                slowCardMs={1_500}
                onSlowCard={(info) => slowEvents.push(info)}
              />
            </div>
          </div>,
        );
      });
      const fastRootBefore = slowEl.querySelector('[data-slot="fast"] [data-sprout-root]');
      // Notice: immediately after Stage 1 (before Stage 2 runs), neither card has flashed away yet.
      expect(fastRootBefore?.textContent).toBe("Fast card");
      expect(slowEl.querySelector('[data-slot="slow"] [data-sprout-root]')).not.toBeNull();
      await flushRafs();
      expect(fastEvents).toHaveLength(0);
      expect(slowEl.querySelector('[data-slot="fast"] [data-sprout-slow-fallback]')).toBeNull();
      expect(slowEl.querySelector('[data-slot="fast"] [data-sprout-root]')).toBe(fastRootBefore);
      expect(slowEvents).toHaveLength(1);
      expect(slowEvents[0]!.phase).toBe("render");
      const slowSlot = slowEl.querySelector('[data-slot="slow"]')!;
      expect(slowSlot.querySelector("[data-sprout-root]")).toBeNull();
      expect(slowSlot.querySelector("[data-sprout-content] [data-sprout-slow-fallback]")).toBeNull();
      expect(slowSlot.querySelector("[data-sprout-fallback] p")?.textContent).toBe("Plain text summary");
      expect(slowSlot.querySelector("[data-sprout-slow-fallback]")?.textContent).toContain(
        "This card was too slow to show and has been paused.",
      );
      expect(slowSlot.querySelector("[data-sprout-slow-fallback] button")?.textContent).toBe("Retry");

      // 4c. Session persistence across unmount & remount (virtualized scroll / channel switch):
      //     remounting with the same `scopeSeed` immediately renders paused without mounting `[data-sprout-root]`.
      //     Clicking Retry clears the session record (re-pauses if still slow; restores if now fast).
      await act(async () => {
        slowRoot.render(<div />);
      });
      let remountRootAppeared = false;
      const remountObs = new MutationObserver(() => {
        if (slowEl.querySelector("[data-sprout-root]")) remountRootAppeared = true;
      });
      remountObs.observe(slowEl, { childList: true, subtree: true });
      await act(async () => {
        slowRoot.render(
          <SproutStaticView
            frame={heavyFrame}
            components={slowTestComponents}
            fallbackText="Plain text summary"
            scopeSeed="r16_pair_slow"
            slowCardMs={1_500}
            onSlowCard={(info) => slowEvents.push(info)}
          />,
        );
      });
      await flushRafs();
      remountObs.disconnect();
      expect(remountRootAppeared).toBe(false);
      expect(slowEvents).toHaveLength(1);
      expect(slowEl.querySelector("[data-sprout-slow-fallback]")).not.toBeNull();

      // Retry while still slow -> clears session record, tries once, and re-pauses (`slowEvents.length === 2`)
      await act(async () => {
        (slowEl.querySelector("[data-sprout-slow-fallback] button") as HTMLButtonElement).click();
      });
      await flushRafs();
      expect(slowEvents).toHaveLength(2);
      expect(slowEl.querySelector("[data-sprout-slow-fallback]")).not.toBeNull();

      // Retry after card becomes fast -> clears session record and restores card cleanly
      slowWidgetDelay = 0;
      await act(async () => {
        (slowEl.querySelector("[data-sprout-slow-fallback] button") as HTMLButtonElement).click();
      });
      await flushRafs();
      expect(slowEl.querySelector("[data-sprout-slow-fallback]")).toBeNull();
      expect(slowEl.querySelector("[data-sprout-root]")?.textContent).toBe("Heavy card");

      // Controlled `slowPaused` prop overrides session state
      await act(async () => {
        slowRoot.render(
          <SproutStaticView
            frame={fastFrame}
            components={slowTestComponents}
            locale="zh"
            slowPaused
            slowCardMs={1_500}
          />,
        );
      });
      expect(slowEl.querySelector("[data-sprout-root]")).toBeNull();
      expect(slowEl.querySelector("[data-sprout-slow-fallback]")?.textContent).toContain("这张卡片显示得太慢，已暂停。");

      // 4d. Paint-phase trip via two-stage visible paint; suppressed when tab becomes hidden
      const paintEvents: Array<{ durationMs: number; phase: "render" | "paint" }> = [];
      const frameHidden: StaticRenderableFrame = {
        protocolVersion: 2,
        stateSeq: 0,
        root: [{ id: "p2", tag: "p", children: ["Hidden tab paint"] }],
      };
      await act(async () => {
        slowRoot.render(
          <SproutStaticView
            frame={frameHidden}
            components={slowTestComponents}
            scopeSeed="r16_hidden"
            slowCardMs={1_500}
            onSlowCard={(info) => paintEvents.push(info)}
          />,
        );
      });
      vis = "hidden";
      document.dispatchEvent(new Event("visibilitychange"));
      fakeClock += 5_000;
      await flushRafs();
      expect(paintEvents).toHaveLength(0);
      expect(slowEl.querySelector("[data-sprout-root]")?.textContent).toBe("Hidden tab paint");

      // Visible paint exceeding threshold in both Stage 1 and isolated Stage 2 trips with phase: "paint"
      vis = "visible";
      const framePaintSlow: StaticRenderableFrame = {
        protocolVersion: 2,
        stateSeq: 0,
        root: [{ id: "p3", tag: "p", children: ["Slow visible paint"] }],
      };
      await act(async () => {
        slowRoot.render(
          <SproutStaticView
            frame={framePaintSlow}
            components={slowTestComponents}
            scopeSeed="r16_paint_slow"
            locale="zh"
            slowCardMs={1_500}
            onSlowCard={(info) => paintEvents.push(info)}
          />,
        );
      });
      // Advance clock during Stage 1 paint -> becomes suspect, then advance during Stage 2 isolated probe paint
      fakeClock += 2_200;
      await act(async () => {
        while (rafQueue.length > 0) rafQueue.shift()!(fakeClock);
        await waitMacro(30);
      });
      expect(paintEvents).toHaveLength(0); // Still visible while Stage 2 runs (no flash!)
      fakeClock += 2_200;
      await flushRafs();
      expect(paintEvents).toHaveLength(1);
      expect(paintEvents[0]!.phase).toBe("paint");
      expect(slowEl.querySelector("[data-sprout-root]")).toBeNull();
      expect(slowEl.querySelector("[data-sprout-body]")).toBeNull();
      expect(slowEl.querySelector("[data-sprout-slow-fallback]")?.textContent).toContain("这张卡片显示得太慢，已暂停。");

      // 4e. Author `id="ctl_..."` is stripped on raw frames in `<SproutStaticView>` (never collides with catalog controls)
      const ctlFrame: StaticRenderableFrame = {
        protocolVersion: 2,
        stateSeq: 0,
        root: [
          {
            id: "w",
            tag: "div",
            children: [
              { id: "decoy", tag: "div", props: { id: "ctl_r_1" }, children: ["decoy"] },
              { id: "ok", tag: "div", props: { id: "ctlbox" }, children: ["ok"] },
            ],
          },
        ],
      };
      await act(async () => {
        slowRoot.render(
          <SproutStaticView frame={ctlFrame} components={TEST_COMPONENTS} scopeSeed="r16_ctl" slowCardMs={0} />,
        );
      });
      const divs = Array.from(slowEl.querySelectorAll("[data-sprout-root] div"));
      expect(divs.find((d) => d.textContent === "decoy")?.getAttribute("id")).toBeNull();
      expect(divs.find((d) => d.textContent === "ok")?.getAttribute("id")).toMatch(/^sp_.+_ctlbox$/);
    } finally {
      globalThis.requestAnimationFrame = origRaf;
      if (origVis) Object.defineProperty(document, "visibilityState", origVis);
      else delete (document as unknown as Record<string, unknown>).visibilityState;
      nowSpy.mockRestore();
      await act(async () => {
        slowRoot.unmount();
      });
      slowEl.remove();
    }
  });

});
