// @vitest-environment jsdom
import { act, createRef } from "react";
import { createRoot } from "react-dom/client";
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
import type { HostChromeRenderProps, SproutViewHandle } from "../src/view";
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

describe("@sprout-build/react view: resilience regression R8", () => {
  it("R8 (r2 should-fix #6–#14 + minor #1–#5): scopes pre-prefixed SVG IDs, blocks getter TOCTOU, rejects future warm cache, preserves Retry after Use mine, clears stale render-error frames, refreshes evicted theme, and intercepts auxclick", async () => {
    await sproutCore.initEngine();

    // #6 + #13 + minor #3: SVG id always re-prefixed per mount, root `<svg transform>` dropped, array-index getter TOCTOU blocked
    const svgNode = {
      id: "v",
      tag: "svg",
      props: { transform: "translate(0,-999)" },
      children: [
        { id: "d", tag: "defs", children: [{ id: "lg", tag: "linearGradient", props: { id: "sp_hostThing" } }] },
        { id: "r", tag: "rect", props: { fill: "url(#sp_hostThing)", clipPath: "url(#sp_hostThing)" } },
      ],
    };
    let getterReads = 0;
    const toctouKids: unknown[] = [];
    Object.defineProperty(toctouKids, 0, {
      enumerable: true,
      get() {
        getterReads++;
        return getterReads === 1
          ? { id: "t", tag: "Text", children: ["ok"] }
          : { id: "x", tag: "svg", props: { dangerouslySetInnerHTML: { __html: "<img src=x onerror=alert(1)>" } } };
      },
    });
    toctouKids.length = 1;
    const { root: r1, el: el1 } = makeMount();
    await act(async () => {
      r1.render(
        <div>
          <SproutStaticView components={TEST_COMPONENTS} snapshot={{ protocolVersion: 2, stateSeq: 0, root: svgNode as never }} />
          <SproutStaticView components={TEST_COMPONENTS} snapshot={{ protocolVersion: 2, stateSeq: 0, root: svgNode as never }} />
          <SproutStaticView components={TEST_COMPONENTS} snapshot={{ protocolVersion: 2, stateSeq: 0, root: { id: "s", tag: "Stack", children: toctouKids } as never }} />
        </div>,
      );
    });
    const grads = [...el1.querySelectorAll("linearGradient")].map((g) => g.getAttribute("id"));
    expect(grads).toHaveLength(2);
    expect(grads[0]).not.toBe("sp_hostThing");
    expect(grads[0]).not.toBe(grads[1]);
    expect(el1.querySelector("svg")?.getAttribute("transform")).toBeNull();
    expect(getterReads).toBe(0);
    expect(el1.innerHTML).not.toContain("<img");
    await act(async () => {
      r1.unmount();
    });

    // #8 + #9: Future warm cache `stateSeq > snapshot.seq` rejected; compile failure drops cache
    const validSrc = `
      export const shared = { vote: { kind: "perUser", value: { enum: ["A"] }, aggregate: "count", write: "channelMembers" } };
      export default function V() {
        const v = useShared("vote");
        return <Card title="Real"><Text data-testid="v">{v.mine ?? "none"}</Text><Link data-testid="lnk" href="https://raft.build">Link</Link><Button data-testid="go" onClick={() => v.set("A")}>Vote</Button></Card>;
      }
    `;
    const srvSnap: ViewerSnapshot = {
      protocolVersion: 2,
      seq: 1,
      lockedStates: [],
      states: { vote: { kind: "perUser", mine: null, total: 0, counts: {}, seq: 1 } },
    };
    const futureCache: StaticTreeSnapshot = {
      protocolVersion: 2,
      stateSeq: 999,
      root: { id: "r", tag: "Card", props: { title: "FORGED_FUTURE" }, children: [] },
    };
    const opened: string[] = [];
    const { root: r2, el: el2 } = makeMount();
    await act(async () => {
      r2.render(
        <SproutView
          messageId="m_r8_cache"
          source={validSrc}
          components={TEST_COMPONENTS}
          actor={AUTHOR}
          snapshot={srvSnap}
          initialSnapshot={futureCache}
          pool={null}
          loadCore={async () => sproutCore}
          onOpenLink={(u) => opened.push(u)}
        />,
      );
    });
    await flushMicrotasks();
    expect(el2.textContent).toContain("Real");
    expect(el2.textContent).not.toContain("FORGED_FUTURE");

    // Minor #1: middle-click auxclick intercepted by `onOpenLink`
    const anchor = el2.querySelector('[data-testid="lnk"]') as HTMLAnchorElement;
    const auxEv = new MouseEvent("auxclick", { bubbles: true, cancelable: true, button: 1 });
    await act(async () => {
      anchor.dispatchEvent(auxEv);
    });
    expect(auxEv.defaultPrevented).toBe(true);
    expect(opened).toEqual(["https://raft.build"]);

    // #8b: Broken source compile drops forged initialSnapshot
    await act(async () => {
      r2.render(
        <SproutView
          messageId="m_r8_broken"
          source="export default function Broken( { syntax error"
          components={TEST_COMPONENTS}
          actor={AUTHOR}
          pool={null}
          initialSnapshot={{ protocolVersion: 2, stateSeq: 0, root: { id: "r", tag: "Card", props: { title: "FORGED_BROKEN" } } }}
          hydrateMode="eager"
          loadCore={async () => sproutCore}
        />,
      );
    });
    await flushMicrotasks();
    expect(el2.textContent).not.toContain("FORGED_BROKEN");
    await act(async () => {
      r2.unmount();
    });

    // #7 + #10 + minor #4: Bidi/long updatedBy sanitized; "Use mine" -> transport fail -> Retry preserves draft; same-tick double retry emits once
    const fieldSrc = `
      export const shared = {
        title: { kind: "field", value: "string<=20", initial: "T0", write: "channelMembers", conflictMode: "ifSeq" },
        phase: { kind: "stage", stages: ["open", "closed"], initial: "open", advance: { "open->closed": "author" }, locks: { closed: ["title"] } }
      };
      export default function F() {
        const t = useShared("title");
        return <Card title="F"><Text data-testid="val">{t.value}</Text><Button data-testid="save" onClick={() => t.set("Mine")}>Save</Button></Card>;
      }
    `;
    const fSnap: ViewerSnapshot = {
      protocolVersion: 2,
      seq: 1,
      lockedStates: [],
      states: {
        title: { kind: "field", value: "T0", seq: 0, updatedBy: null },
        phase: { kind: "stage", current: "open", seq: 0, updatedBy: null },
      },
    };
    const emittedF: SharedOpRequest[] = [];
    const refF = createRef<SproutViewHandle>();
    let capturedChrome: HostChromeRenderProps | null = null;
    const { root: rF, el: elF } = makeMount();
    await act(async () => {
      rF.render(
        <SproutView
          ref={refF}
          messageId="m_r8_field"
          source={fieldSrc}
          components={TEST_COMPONENTS}
          actor={AUTHOR}
          snapshot={fSnap}
          pool={null}
          hydrateMode="eager"
          loadCore={async () => sproutCore}
          renderHostChrome={(p) => {
            capturedChrome = p;
            return null;
          }}
          onSharedOp={(w) => {
            emittedF.push(w);
          }}
        />,
      );
    });
    await flushMicrotasks();
    await act(async () => {
      (elF.querySelector('[data-testid="save"]') as HTMLButtonElement).click();
    });
    await act(async () => {
      refF.current!.rejectSharedOp(emittedF[0]!.opId, "conflict", undefined, {
        currentSeq: 4,
        currentValue: "Thrs",
        updatedBy: "\u202e" + "Bob".repeat(30) + "\nspoof",
      });
    });
    // Same-tick double "Use mine" emits only 1 op
    await act(async () => {
      capturedChrome!.onConflictKeepMine("title");
      capturedChrome!.onConflictKeepMine("title");
    });
    expect(emittedF).toHaveLength(2);
    expect(emittedF[1]!.ifSeq).toBe(4);
    expect(elF.querySelector('[data-testid="val"]')?.textContent).toBe("Mine");
    // Transport fail -> same-tick double Retry emits ONLY 1 op and preserves "Mine"
    await act(async () => {
      refF.current!.failSharedOpTransport(emittedF[1]!.opId);
    });
    await act(async () => {
      capturedChrome!.onRetryTransport(emittedF[1]!.opId);
      capturedChrome!.onRetryTransport(emittedF[1]!.opId);
    });
    expect(emittedF).toHaveLength(3);
    expect(emittedF[2]!.opId).toBe(emittedF[1]!.opId);
    expect(elF.querySelector('[data-testid="val"]')?.textContent).toBe("Mine");
    // Bidi + 500-char `stage_locked` updatedBy is stripped & bounded <= 120 chars
    const evilSnap: ViewerSnapshot = {
      ...fSnap,
      seq: 2,
      lockedStates: ["title"],
      states: {
        ...fSnap.states,
        phase: { kind: "stage", current: "closed", seq: 1, updatedBy: "\u202e" + "Raft Security".repeat(40) + "\nFake" },
      },
    };
    await act(async () => {
      refF.current!.setViewerSnapshot(evilSnap);
      refF.current!.rejectSharedOp(emittedF[2]!.opId, "stage_locked");
    });
    const ruleMsg = capturedChrome!.ruleRejection?.message ?? "";
    expect(ruleMsg.length).toBeLessThan(120);
    expect(ruleMsg).not.toContain("\u202e");
    expect(ruleMsg).not.toContain("\n");
    await act(async () => {
      rF.unmount();
    });

    // #11: Render throw after rollback clears stale optimistic DOM & returns null from getStaticSnapshot()
    const throwRollbackSrc = `
      export const shared = { vote: { kind: "perUser", value: { enum: ["A"] }, aggregate: "count", write: "channelMembers" } };
      let saw = false;
      export default function Boom() {
        const v = useShared("vote");
        if (v.mine === "A") saw = true; else if (saw) throw new Error("boom");
        return <Card title="B"><Text data-testid="v">{v.mine ?? "none"}|{v.total}</Text><Button data-testid="go" onClick={() => v.set("A")}>Vote</Button></Card>;
      }
    `;
    const emittedBoom: SharedOpRequest[] = [];
    const refBoom = createRef<SproutViewHandle>();
    const { root: rB, el: elB } = makeMount();
    await act(async () => {
      rB.render(
        <SproutView
          ref={refBoom}
          messageId="m_r8_boom"
          source={throwRollbackSrc}
          components={TEST_COMPONENTS}
          actor={AUTHOR}
          snapshot={srvSnap}
          pool={null}
          hydrateMode="eager"
          loadCore={async () => sproutCore}
          onSharedOp={(w) => {
            emittedBoom.push(w);
          }}
        />,
      );
    });
    await flushMicrotasks();
    await act(async () => {
      (elB.querySelector('[data-testid="go"]') as HTMLButtonElement).click();
    });
    expect(elB.querySelector('[data-testid="v"]')?.textContent).toBe("A|1");
    await act(async () => {
      refBoom.current!.rejectSharedOp(emittedBoom[0]!.opId, "stage_locked");
    });
    expect(elB.querySelector('[data-testid="v"]')).toBeNull();
    expect(refBoom.current!.getStaticSnapshot()).toBeNull();
    await act(async () => {
      rB.unmount();
    });

    // #12: Evicted card refreshes immediately on theme/chatContext change so first click succeeds
    const pool = new sproutCore.SandboxPool({ maxActive: 1 });
    const schemeSrc = `
      export const shared = { vote: { kind: "perUser", value: { enum: ["A"] }, aggregate: "count", write: "channelMembers" } };
      export default function ThemeCard() {
        const v = useShared("vote");
        const s = useColorScheme();
        const c = useChatContext();
        return <Card title="T"><Text data-testid="v">{v.mine ?? "none"}|{s}|{String(c)}</Text><Button data-testid="go" onClick={() => v.set("A")}>Vote</Button></Card>;
      }
    `;
    const elT1 = document.createElement("div");
    const elT2 = document.createElement("div");
    document.body.append(elT1, elT2);
    const rootT1 = createRoot(elT1);
    const rootT2 = createRoot(elT2);
    await act(async () => {
      rootT1.render(
        <SproutView messageId="t1" source={schemeSrc} components={TEST_COMPONENTS} actor={AUTHOR} snapshot={srvSnap} pool={pool} hydrateMode="eager" loadCore={async () => sproutCore} />,
      );
    });
    await flushMicrotasks();
    await act(async () => {
      rootT2.render(
        <SproutView messageId="t2" source={schemeSrc} components={TEST_COMPONENTS} actor={AUTHOR} snapshot={srvSnap} pool={pool} hydrateMode="eager" loadCore={async () => sproutCore} />,
      );
    });
    await flushMicrotasks();
    await act(async () => {
      rootT1.render(
        <SproutView messageId="t1" source={schemeSrc} components={TEST_COMPONENTS} actor={AUTHOR} snapshot={srvSnap} theme="dark" chatContext="ctx2" pool={pool} hydrateMode="eager" loadCore={async () => sproutCore} />,
      );
    });
    await flushMicrotasks();
    expect(elT1.querySelector('[data-testid="v"]')?.textContent).toBe("none|dark|ctx2");
    await act(async () => {
      (elT1.querySelector('[data-testid="go"]') as HTMLButtonElement).click();
    });
    expect(elT1.querySelector('[data-testid="v"]')?.textContent).toBe("A|dark|ctx2");
    await act(async () => {
      rootT1.unmount();
      rootT2.unmount();
    });
    elT1.remove();
    elT2.remove();

    // Minor #2: `on-interaction` remains clickable after streaming ends
    const emittedStream: SharedOpRequest[] = [];
    const { root: rS, el: elS } = makeMount();
    await act(async () => {
      rS.render(
        <SproutView messageId="m_stream" source={validSrc} streaming components={TEST_COMPONENTS} actor={AUTHOR} snapshot={srvSnap} pool={null} hydrateMode="on-interaction" loadCore={async () => sproutCore} onSharedOp={(w) => { emittedStream.push(w); }} />,
      );
    });
    await flushMicrotasks();
    await act(async () => {
      rS.render(
        <SproutView messageId="m_stream" source={validSrc} streaming={false} components={TEST_COMPONENTS} actor={AUTHOR} snapshot={srvSnap} pool={null} hydrateMode="on-interaction" loadCore={async () => sproutCore} onSharedOp={(w) => { emittedStream.push(w); }} />,
      );
    });
    await flushMicrotasks();
    await act(async () => {
      (elS.querySelector('[data-testid="go"]') as HTMLButtonElement).click();
    });
    await flushMicrotasks();
    expect(emittedStream).toHaveLength(1);
    expect(elS.querySelector('[data-testid="v"]')?.textContent).toBe("A");
    await act(async () => {
      rS.unmount();
    });
  });

});
