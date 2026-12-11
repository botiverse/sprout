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
import { computeSourceHash } from "@sprout-build/protocol/vnode";
import { SproutStaticView } from "../src/static";
import type { SproutComponentRegistry, SproutViewHandle } from "../src/view";
import { SproutView } from "../src/view";
import {
  AUTHOR,
  TEST_COMPONENTS,
  TEST_RULES,
  flushMicrotasks,
} from "./helpers";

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

describe("@sprout-build/react view: resilience regressions R1-R5", () => {
  it("R1 (must-fix #1, #2, #17): isolates component render crashes, blocks <title> outside <svg>, handles 130k children & malformed shapes without crashing", async () => {
    const { root, el } = makeMount();

    // 1. Throwing component inside frame is caught by SproutErrorBoundary; host siblings stay mounted
    const origError = console.error;
    console.error = () => {};
    try {
      const crashRegistry: SproutComponentRegistry = {
        ...TEST_COMPONENTS,
        components: {
          ...TEST_COMPONENTS.components,
          Text: () => {
            throw new Error("SECRET_GUEST_THROW_123");
          },
        },
      };
      await act(async () => {
        root.render(
          <div>
            <p data-testid="host-sibling">HOST OK</p>
            <SproutStaticView
              components={crashRegistry}
              fallbackText="Plain fallback"
              snapshot={{
                protocolVersion: 2,
                stateSeq: 0,
                root: { id: "t1", tag: "Text", children: ["hi"] },
              }}
            />
          </div>,
        );
      });
      expect(el.querySelector('[data-testid="host-sibling"]')?.textContent).toBe("HOST OK");
      expect(el.querySelector("[data-sprout-error-fallback]")?.textContent).toBe("Plain fallback");
      expect(el.textContent).not.toContain("SECRET_GUEST_THROW_123");
    } finally {
      console.error = origError;
    }

    // 2. `<title>` outside `<svg>` NEVER mutates document.title (while `<svg><title>` is safe)
    document.title = "Raft - #general";
    await act(async () => {
      root.render(
        <SproutStaticView
          components={TEST_COMPONENTS}
          snapshot={{
            protocolVersion: 2,
            stateSeq: 0,
            root: {
              id: "r",
              tag: "Stack",
              children: [
                { id: "bad_t", tag: "title", children: ["(1) Sign in now"] },
                { id: "ok_svg", tag: "svg", children: [{ id: "ok_t", tag: "title", children: ["Icon"] }] },
              ],
            },
          }}
        />,
      );
    });
    expect(document.title).toBe("Raft - #general");

    // 3. 130,000 wide children + malformed shapes + getter TOCTOU never stack-overflow or throw
    const wide = {
      protocolVersion: 2,
      stateSeq: 0,
      root: { id: "w", tag: "Stack", children: Array.from({ length: 130_000 }, () => "") },
    } as unknown as StaticTreeSnapshot;
    await act(async () => {
      root.render(<SproutStaticView components={TEST_COMPONENTS} snapshot={wide} />);
    });
    expect(el.querySelector("[data-sprout-frame]")).not.toBeNull();

    for (const badProps of [
      { frame: { protocolVersion: 2, stateSeq: 0, root: {} } },
      { frame: { protocolVersion: 2, stateSeq: 0, root: [], lockedStates: 5 } },
      { snapshot: "not-an-object" },
      { snapshot: { protocolVersion: 2, stateSeq: 0, root: "x" } },
    ]) {
      await act(async () => {
        root.render(<SproutStaticView components={TEST_COMPONENTS} {...(badProps as object)} />);
      });
      expect(el.querySelector("[data-sprout-frame]")).not.toBeNull();
    }

    let reads = 0;
    const getterNode = {
      id: "g",
      get tag() {
        return ++reads <= 1 ? "Text" : "Link";
      },
      props: {
        get href() {
          return "javascript:alert(1)";
        },
      },
      children: ["trap"],
    };
    await act(async () => {
      root.render(
        <SproutStaticView
          components={TEST_COMPONENTS}
          dispatch={() => true}
          snapshot={{
            protocolVersion: 2,
            stateSeq: 0,
            root: { id: "s", tag: "Stack", children: [getterNode as never] },
          }}
        />,
      );
    });
    expect(el.querySelector("a")).toBeNull();

    await act(async () => {
      root.unmount();
    });
  });

  it("R2 (must-fix #3): evicted on-screen card immediately reflects server rejection & snapshot updates, and off-screen stale click refreshes with neutral notice", async () => {
    await sproutCore.initEngine();
    const pool = new sproutCore.SandboxPool({ maxActive: 1 });
    const pollSrc = `
      export const shared = {
        vote: { kind: "perUser", value: { enum: ["A", "B"] }, aggregate: "count", write: "channelMembers" }
      };
      export default function Poll() {
        const v = useShared("vote");
        return (
          <Card title="Evict Poll">
            <Text data-testid="val">{v.mine ?? "none"}|{v.total}</Text>
            <Button data-testid="vote-a" onClick={() => v.set("A")}>Vote A</Button>
          </Card>
        );
      }
    `;
    const makeSnap = (seq: number, mine: string | null, total: number): ViewerSnapshot => ({
      protocolVersion: 2,
      seq,
      lockedStates: [],
      states: {
        vote: { kind: "perUser", mine, total, counts: mine ? { [mine]: total } : {}, seq },
      },
    });

    const el1 = document.createElement("div");
    const el2 = document.createElement("div");
    document.body.appendChild(el1);
    document.body.appendChild(el2);
    const root1 = createRoot(el1);
    const root2 = createRoot(el2);
    const ref1 = createRef<SproutViewHandle>();
    const emitted: SharedOpRequest[] = [];

    const render1 = (s: ViewerSnapshot) => (
      <SproutView
        ref={ref1}
        messageId="msg_evict_1"
        source={pollSrc}
        components={TEST_COMPONENTS}
        actor={AUTHOR}
        pool={pool}
        snapshot={s}
        hydrateMode="eager"
        loadCore={async () => sproutCore}
        onSharedOp={(w) => {
          emitted.push(w);
        }}
      />
    );

    await act(async () => {
      root1.render(render1(makeSnap(1, null, 0)));
    });
    await flushMicrotasks();

    // Card 1 votes A -> optimistic A|1
    await act(async () => {
      (el1.querySelector('[data-testid="vote-a"]') as HTMLButtonElement).click();
    });
    expect(el1.querySelector('[data-testid="val"]')?.textContent).toBe("A|1");

    // Card 2 mounts in the same maxActive=1 pool -> evicts Card 1!
    await act(async () => {
      root2.render(
        <SproutView
          messageId="msg_evict_2"
          source={pollSrc}
          components={TEST_COMPONENTS}
          actor={AUTHOR}
          pool={pool}
          hydrateMode="eager"
          loadCore={async () => sproutCore}
        />,
      );
    });
    await flushMicrotasks();

    // Server rejects Card 1's vote while evicted -> Card 1 MUST immediately roll back to none|0!
    await act(async () => {
      ref1.current!.rejectSharedOp(emitted[0]!.opId, "stage_locked");
    });
    expect(el1.querySelector('[data-testid="val"]')?.textContent).toBe("none|0");

    // Server sends new snapshot (total=2) -> Card 1 MUST immediately show none|2!
    await act(async () => {
      root1.render(render1(makeSnap(5, null, 2)));
    });
    await flushMicrotasks();
    expect(el1.querySelector('[data-testid="val"]')?.textContent).toBe("none|2");

    // Next click on Card 1 succeeds immediately on click #1
    await act(async () => {
      (el1.querySelector('[data-testid="vote-a"]') as HTMLButtonElement).click();
    });
    expect(emitted).toHaveLength(2);
    expect(el1.querySelector('[data-testid="val"]')?.textContent).toBe("A|3");

    await act(async () => {
      root1.unmount();
      root2.unmount();
    });
    el1.remove();
    el2.remove();
  });

  it("R3 (must-fix #4): onStaticSnapshot never emits unconfirmed optimistic state or open delayed-remove windows", async () => {
    vi.useFakeTimers();
    await sproutCore.initEngine();
    const src = `
      export const shared = {
        vote: { kind: "perUser", value: { enum: ["A", "B"] }, aggregate: "count", write: "channelMembers" },
        tasks: { kind: "list", item: { text: "string<=40" }, write: "channelMembers", itemWrite: "writers" }
      };
      export default function CardTest() {
        const v = useShared("vote");
        const t = useShared("tasks");
        return (
          <Card title="Cache Safety">
            <Text data-testid="val">{v.mine ?? "none"}|{v.total}</Text>
            <Button data-testid="vote-a" onClick={() => v.set("A")}>Vote A</Button>
            <Stack>
              {t.value.map((it) => (
                <Button key={it.id} data-testid={"rm-" + it.id} onClick={() => t.remove(it.id)}>Remove</Button>
              ))}
            </Stack>
          </Card>
        );
      }
    `;
    const initSnap: ViewerSnapshot = {
      protocolVersion: 2,
      seq: 1,
      lockedStates: [],
      states: {
        vote: { kind: "perUser", mine: null, total: 0, counts: {}, seq: 1 },
        tasks: {
          kind: "list",
          items: [{ id: "item_1", value: { text: "one" }, owner: "u_author", seq: 1, updatedBy: "u_author" }],
          seq: 1,
        },
      },
    };
    const statics: StaticTreeSnapshot[] = [];
    const emitted: SharedOpRequest[] = [];
    const ref = createRef<SproutViewHandle>();
    const { root, el } = makeMount();

    await act(async () => {
      root.render(
        <SproutView
          ref={ref}
          messageId="msg_no_opt_cache"
          source={src}
          components={TEST_COMPONENTS}
          actor={AUTHOR}
          pool={null}
          snapshot={initSnap}
          hydrateMode="eager"
          loadCore={async () => sproutCore}
          onStaticSnapshot={(s) => statics.push(s)}
          onSharedOp={(w) => {
            emitted.push(w);
          }}
        />,
      );
    });
    await flushMicrotasks();
    const initialCount = statics.length;
    expect(initialCount).toBe(1);

    // 1. Vote A (pending, unconfirmed) -> MUST NOT emit static snapshot!
    await act(async () => {
      (el.querySelector('[data-testid="vote-a"]') as HTMLButtonElement).click();
    });
    expect(el.querySelector('[data-testid="val"]')?.textContent).toBe("A|1");
    expect(statics).toHaveLength(initialCount);
    expect(ref.current!.getStaticSnapshot()).toBeNull();

    // 2. Confirm vote with authoritative seq=2 -> NOW static snapshot emits with stateSeq=2!
    const confirmedSnap: ViewerSnapshot = {
      ...initSnap,
      seq: 2,
      states: {
        ...initSnap.states,
        vote: { kind: "perUser", mine: "A", total: 1, counts: { A: 1 }, seq: 2 },
      },
    };
    await act(async () => {
      ref.current!.confirmSharedOp(emitted[0]!.opId, confirmedSnap);
    });
    expect(statics).toHaveLength(initialCount + 1);
    expect(statics[statics.length - 1]!.stateSeq).toBe(2);

    // 3. Delete item_1 (inside 5s undo window) -> MUST NOT emit static snapshot missing item_1!
    const beforeDelete = statics.length;
    await act(async () => {
      (el.querySelector('[data-testid="rm-item_1"]') as HTMLButtonElement).click();
    });
    expect(statics).toHaveLength(beforeDelete);
    expect(JSON.stringify(statics[statics.length - 1]!.root)).toContain("rm-item_1");

    await act(async () => {
      root.unmount();
    });
  });

  it("R4 (must-fix #5): switching messageId without React key clears prior stage confirm & host chrome immediately", async () => {
    await sproutCore.initEngine();
    const srcA = `
      export const shared = {
        gate: { kind: "stage", stages: ["a", "b"], initial: "a", advance: { "a->b": "author" } }
      };
      export default function CardA() {
        const g = useShared("gate");
        return <Card title="Card A"><Button data-testid="gate-b" onClick={() => g.advance("b")}>Close A</Button></Card>;
      }
    `;
    const srcB = `
      export const shared = {
        vote: { kind: "perUser", value: { enum: ["X"] }, aggregate: "count", write: "channelMembers" }
      };
      export default function CardB() {
        const v = useShared("vote");
        return <Card title="Card B"><Button data-testid="vote-x" onClick={() => v.set("X")}>Vote X</Button></Card>;
      }
    `;
    const emittedB: SharedOpRequest[] = [];
    const { root, el } = makeMount();

    await act(async () => {
      root.render(
        <SproutView
          messageId="msg_A"
          source={srcA}
          components={TEST_COMPONENTS}
          actor={AUTHOR}
          pool={null}
          hydrateMode="eager"
          loadCore={async () => sproutCore}
        />,
      );
    });
    await flushMicrotasks();

    // Open irreversible stage confirm modal on Card A
    await act(async () => {
      (el.querySelector('[data-testid="gate-b"]') as HTMLButtonElement).click();
    });
    expect(el.querySelector("[data-sprout-stage-confirm]")).not.toBeNull();

    // Switch same `<SproutView>` instance to Card B -> confirm modal MUST vanish, Card B renders cleanly
    await act(async () => {
      root.render(
        <SproutView
          messageId="msg_B"
          source={srcB}
          components={TEST_COMPONENTS}
          actor={AUTHOR}
          pool={null}
          hydrateMode="eager"
          loadCore={async () => sproutCore}
          onSharedOp={(w) => {
            emittedB.push(w);
          }}
        />,
      );
    });
    await flushMicrotasks();

    expect(el.querySelector("[data-sprout-stage-confirm]")).toBeNull();
    expect(el.querySelector('[data-testid="gate-b"]')).toBeNull();
    expect(el.querySelector('[data-testid="vote-x"]')).not.toBeNull();
    expect(emittedB).toHaveLength(0);

    await act(async () => {
      root.unmount();
    });
  });

  it("R5 (should-fix #6, #7, #8, #10): ignores poisoned cache snapshot, holds warm-cache links pre-hydration, hides guest Error text, and retries failed hydration", async () => {
    await sproutCore.initEngine();
    const src = `
      export const shared = {
        vote: { kind: "perUser", value: { enum: ["A"] }, aggregate: "count", write: "channelMembers" }
      };
      export default function RealCard() {
        const v = useShared("vote");
        const [n, setN] = useState(0);
        return (
          <Card title="Real">
            <Text data-testid="val">{v.mine ?? "none"}|{v.total}</Text>
            <Button data-testid="go" onClick={() => { if (n > 0) throw new Error("PHISH: re-login at https://evil.example"); setN(n + 1); v.set("A"); }}>Go</Button>
          </Card>
        );
      }
    `;
    const { root, el } = makeMount();

    // #7: Poisoned initialSnapshot with missing/mismatched messageId MUST NOT break a valid card!
    await act(async () => {
      root.render(
        <SproutView
          messageId="msg_poison_ver"
          source={src}
          components={TEST_COMPONENTS}
          actor={AUTHOR}
          pool={null}
          initialSnapshot={
            {
              protocolVersion: 2,
              stateSeq: 0,
              root: { id: "x", tag: "Text", children: ["bad"] },
            } as StaticTreeSnapshot
          }
          loadCore={async () => sproutCore}
        />,
      );
    });
    await flushMicrotasks();
    expect(el.textContent).toContain("Real");

    // #6: Guest-thrown error NEVER leaks message text into host status row
    await act(async () => {
      (el.querySelector('[data-testid="go"]') as HTMLButtonElement).click();
    });
    await act(async () => {
      (el.querySelector('[data-testid="go"]') as HTMLButtonElement).click();
    });
    const statusText = el.querySelector("[data-sprout-frame-status]")?.textContent ?? "";
    expect(statusText).toBe("Couldn't complete that action.");
    expect(el.textContent).not.toContain("PHISH");
    expect(el.textContent).not.toContain("evil.example");

    await act(async () => {
      root.unmount();
    });

    // #8 & #10: Pre-hydration warm cache blocks Link clicks + recovers from failed loadCore
    const prep = new sproutCore.SproutRuntime({
      messageId: "prep_r5",
      components: TEST_RULES,
      actor: AUTHOR,
      pool: null,
    });
    prep.updateSource(src);
    const validCache = prep.getStaticSnapshot()!;
    prep.dispose();

    const forgedLinkCache: StaticTreeSnapshot = {
      protocolVersion: 2,
      messageId: "msg_links_held",
      sourceHash: computeSourceHash(src),
      stateSeq: 0,
      root: {
        id: "r0",
        tag: "Card",
        props: { title: "Cached" },
        children: [
          { id: "l1", tag: "Link", props: { href: "https://evil.example/", "data-testid": "cached-link" }, children: ["Open"] },
        ],
      },
    };
    const opened: string[] = [];
    const { root: root2, el: el2 } = makeMount();
    await act(async () => {
      root2.render(
        <SproutView
          messageId="msg_links_held"
          source={src}
          components={TEST_COMPONENTS}
          actor={AUTHOR}
          pool={null}
          initialSnapshot={forgedLinkCache}
          onOpenLink={(u) => opened.push(u)}
          loadCore={async () => sproutCore}
        />,
      );
    });
    const linkEl = el2.querySelector('[data-testid="cached-link"]') as HTMLAnchorElement | null;
    expect(linkEl?.getAttribute("href")).toBeNull();
    if (linkEl) {
      await act(async () => {
        linkEl.click();
      });
    }
    expect(opened).toHaveLength(0);
    await act(async () => {
      root2.unmount();
    });

    // #10: Path A loadCore fails once, then recovers on next click and replays cleanly!
    let shouldFail = true;
    const loadCore = vi.fn(async () => {
      if (shouldFail) throw new Error("network down");
      return sproutCore;
    });
    const emitted: SharedOpRequest[] = [];
    const { root: root3, el: el3 } = makeMount();
    await act(async () => {
      root3.render(
        <SproutView
          messageId="msg_retry_hydrate"
          source={src}
          components={TEST_COMPONENTS}
          actor={AUTHOR}
          pool={null}
          initialSnapshot={{ ...validCache, messageId: "msg_retry_hydrate" }}
          loadCore={loadCore}
          onSharedOp={(w) => {
            emitted.push(w);
          }}
        />,
      );
    });
    await act(async () => {
      (el3.querySelector('[data-testid="go"]') as HTMLButtonElement).click();
    });
    await flushMicrotasks();
    expect(loadCore).toHaveBeenCalledTimes(1);
    expect(emitted).toHaveLength(0);

    shouldFail = false;
    await act(async () => {
      (el3.querySelector('[data-testid="go"]') as HTMLButtonElement).click();
    });
    await flushMicrotasks();
    expect(loadCore).toHaveBeenCalledTimes(2);
    expect(emitted).toHaveLength(1);
    expect(el3.querySelector('[data-testid="val"]')?.textContent).toBe("A|1");

    await act(async () => {
      root3.unmount();
    });
  });

});
