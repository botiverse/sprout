// @vitest-environment jsdom
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { brotliCompressSync, gzipSync } from "node:zlib";
import { act } from "react";
import { createRoot } from "react-dom/client";
import {
  afterEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import type { SharedOpRequest, StaticTreeSnapshot, ViewerSnapshot } from "@sprout-build/protocol";
import * as sproutCore from "@sprout-build/core";
import { SproutStaticView } from "../src/static";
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

afterEach(() => {
  vi.useRealTimers();
  globalThis.IntersectionObserver = originalIO;
  mountNode?.remove();
  mountNode = null;
});

describe("@sprout-build/react view: static bundle budget, Path A warm cache & Path B cold cache", () => {
  it("keeps @sprout-build/react/static free of QuickJS/compiler refs and compact (<= 8.3 KB br, < 9.4 KB gz) and @sprout-build/react/view lazy", () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const staticSrc = readFileSync(resolve(here, "../src/static.ts"), "utf8");
    expect(staticSrc).not.toMatch(/from\s+["']@sprout\/(core|compiler)/);
    expect(staticSrc).not.toMatch(/from\s+["']quickjs/);

    const distStatic = resolve(here, "../dist/static.js");
    if (existsSync(distStatic)) {
      const buf = readFileSync(distStatic);
      const text = buf.toString("utf8");
      expect(text).not.toContain("@sprout-build/core");
      expect(text).not.toContain("@sprout-build/compiler");
      expect(text).not.toContain("quickjs");
      expect(brotliCompressSync(buf).length).toBeLessThanOrEqual(8_300);
      expect(gzipSync(buf, { level: 9 }).length).toBeLessThan(9_400);
    }

    const distView = resolve(here, "../dist/view.js");
    if (existsSync(distView)) {
      const text = readFileSync(distView, "utf8");
      // Must NEVER statically import `@sprout-build/core`; only dynamic `import("@sprout-build/core")`
      expect(text).not.toMatch(/^\s*import\s+[^;]*from\s*["']@sprout\/core["']/m);
      expect(text).toContain('import("@sprout-build/core")');
    }
  });

  it("enforces fail-closed defense-in-depth in <SproutStaticView> against tampered cached snapshots", async () => {
    const { root, el } = makeMount();

    // Tampered snapshot mixing valid host/HTML nodes, blocked HTML tags, unsafe props/URLs, unsafe SVG, and proto keys
    const tampered = {
      protocolVersion: 2 as const,
      stateSeq: 1,
      root: {
        id: "n0",
        tag: "Card",
        props: {
          title: "Safe Card",
          style: "background:red",
          dangerouslySetInnerHTML: "<b>xss</b>",
        },
        children: [
          { id: "bad_script", tag: "script", children: ["window.__pwn = 1"] },
          { id: "bad_iframe", tag: "iframe", props: { src: "https://evil.test" } },
          { id: "bad_dialog", tag: "dialog", props: { open: true }, children: ["modal spoof"] },
          { id: "bad_pw", tag: "input", props: { type: "password", placeholder: "secret" } },
          { id: "ok_div", tag: "div", props: { popover: "auto", "data-testid": "safe-div" }, children: ["allowed html"] },
          { id: "bad_link", tag: "Link", props: { href: "javascript:alert(1)", "data-testid": "lnk" }, children: ["Evil"] },
          { id: "good_link", tag: "Link", props: { href: "https://raft.build", "data-testid": "ok-lnk" }, children: ["Docs"] },
          {
            id: "good_svg",
            tag: "svg",
            props: { viewBox: "0 0 10 10", onload: "alert(1)" },
            children: [
              { id: "p1", tag: "path", props: { d: "M0 0 L10 10", fill: "var(--sprout-accent)" } },
              { id: "bad_fo", tag: "foreignObject", children: ["nope"] },
            ],
          },
          {
            id: "pop1",
            tag: "Popover",
            props: { title: "Tip", "data-testid": "pop" },
            slots: {
              trigger: [{ id: "tr1", tag: "Text", children: ["Trigger"] }],
              content: [{ id: "ct1", tag: "Text", children: ["SlotBody"] }],
            },
          },
        ],
      },
    } as unknown as StaticTreeSnapshot;

    await act(async () => {
      root.render(<SproutStaticView snapshot={tampered} components={TEST_COMPONENTS} readOnly={false} dispatch={() => true} />);
    });

    expect(el.textContent).toContain("Safe Card");
    expect(el.querySelector("script")).toBeNull();
    expect(el.querySelector("iframe")).toBeNull();
    expect(el.querySelector("dialog")).toBeNull();
    expect(el.querySelector('input[type="password"]')).toBeNull();
    expect(el.querySelector('[data-testid="safe-div"]')?.textContent).toBe("allowed html");
    expect(el.querySelector('[data-testid="safe-div"]')?.getAttribute("popover")).toBeNull();
    expect(el.querySelector('[data-testid="lnk"]')?.getAttribute("href")).toBeNull();
    expect(el.querySelector('[data-testid="ok-lnk"]')?.getAttribute("href")).toBe("https://raft.build");
    expect(el.querySelector("svg")).not.toBeNull();
    expect(el.querySelector("svg")?.getAttribute("onload")).toBeNull();
    expect(el.querySelector("foreignObject")).toBeNull();
    expect(el.querySelector('[data-testid="pop"]')?.textContent).toContain("SlotBody");

    await act(async () => {
      root.unmount();
    });
  });

  it("Path A warm cache: renders with 0 QuickJS calls and safely replays first click on hydration (and blocks stale replay)", async () => {
    const pollSource = `
      export const shared = {
        vote: { kind: "perUser", value: { enum: ["A", "B"] }, aggregate: "count", write: "channelMembers" }
      };
      export default function Poll() {
        const v = useShared("vote");
        return (
          <Card title="Poll">
            <Text data-testid="val">{v.mine ?? "none"}|{v.total}</Text>
            <Button data-testid="vote-a" onClick={() => v.set("A")}>Vote A</Button>
          </Card>
        );
      }
    `;

    // Pre-generate authentic cached StaticTreeSnapshot
    await sproutCore.initEngine();
    const prep = new sproutCore.SproutRuntime({
      messageId: "msg_path_a",
      components: TEST_RULES,
      actor: AUTHOR,
      pool: null,
    });
    prep.updateSource(pollSource);
    const cachedSnap = prep.getStaticSnapshot()!;
    prep.dispose();
    expect(cachedSnap.stateSeq).toBe(0);

    const loadCore = vi.fn(async () => sproutCore);
    const emitted: SharedOpRequest[] = [];
    const { root, el } = makeMount();

    await act(async () => {
      root.render(
        <SproutView
          messageId="msg_path_a"
          source={pollSource}
          components={TEST_COMPONENTS}
          actor={AUTHOR}
          pool={null}
          initialSnapshot={cachedSnap}
          loadCore={loadCore}
          onSharedOp={(w) => {
            emitted.push(w);
          }}
        />,
      );
    });

    // Zero QuickJS loaded on warm cache mount!
    expect(loadCore).toHaveBeenCalledTimes(0);
    expect(el.querySelector('[data-testid="val"]')?.textContent).toBe("none|0");

    // First user click triggers lazy hydration AND replays the click transparently!
    await act(async () => {
      (el.querySelector('[data-testid="vote-a"]') as HTMLButtonElement).click();
    });
    await flushMicrotasks();

    expect(loadCore).toHaveBeenCalledTimes(1);
    expect(emitted).toHaveLength(1);
    expect(emitted[0]!.op).toEqual({ type: "set", value: "A" });
    expect(el.querySelector('[data-testid="val"]')?.textContent).toBe("A|1");

    await act(async () => {
      root.unmount();
    });

    // Stale replay guard #1: SAME tree, DIFFERENT stateSeq -> must NOT replay!
    let resolveLoadSeq!: (m: typeof sproutCore) => void;
    const deferredLoadSeq = vi.fn(
      () =>
        new Promise<typeof sproutCore>((r) => {
          resolveLoadSeq = r;
        }),
    );
    const emittedSeqMismatch: SharedOpRequest[] = [];
    const { root: root2, el: el2 } = makeMount();

    // Server seq advanced to 3 while rendered counts/mine stay identical (same tree, different seq!)
    const sameTreeHigherSeq: ViewerSnapshot = {
      protocolVersion: 2,
      seq: 3,
      lockedStates: [],
      states: {
        vote: { kind: "perUser", mine: null, total: 0, counts: {}, seq: 3 },
      },
    };

    const seqOnlyCache: StaticTreeSnapshot = { ...cachedSnap, messageId: "msg_path_a_seq_only" };
    await act(async () => {
      root2.render(
        <SproutView
          messageId="msg_path_a_seq_only"
          source={pollSource}
          components={TEST_COMPONENTS}
          actor={AUTHOR}
          pool={null}
          initialSnapshot={seqOnlyCache}
          loadCore={deferredLoadSeq}
          onSharedOp={(w) => {
            emittedSeqMismatch.push(w);
          }}
        />,
      );
    });
    await act(async () => {
      (el2.querySelector('[data-testid="vote-a"]') as HTMLButtonElement).click();
    });
    await act(async () => {
      root2.render(
        <SproutView
          messageId="msg_path_a_seq_only"
          source={pollSource}
          components={TEST_COMPONENTS}
          actor={AUTHOR}
          pool={null}
          snapshot={sameTreeHigherSeq}
          initialSnapshot={seqOnlyCache}
          loadCore={deferredLoadSeq}
          onSharedOp={(w) => {
            emittedSeqMismatch.push(w);
          }}
        />,
      );
    });
    await act(async () => {
      resolveLoadSeq(sproutCore);
    });
    await flushMicrotasks();
    expect(emittedSeqMismatch).toHaveLength(0);
    await act(async () => {
      root2.unmount();
    });

    // Stale replay guard #2: SAME stateSeq (0), DIFFERENT tree -> must NOT replay!
    const forgedSameSeq: StaticTreeSnapshot = {
      ...cachedSnap,
      messageId: "msg_path_a_tree_only",
      stateSeq: 0,
      root: {
        ...cachedSnap.root,
        props: { ...cachedSnap.root.props, title: "Forged Poll Title" },
      },
    };
    const emittedTreeMismatch: SharedOpRequest[] = [];
    const { root: root3, el: el3 } = makeMount();
    await act(async () => {
      root3.render(
        <SproutView
          messageId="msg_path_a_tree_only"
          source={pollSource}
          components={TEST_COMPONENTS}
          actor={AUTHOR}
          pool={null}
          initialSnapshot={forgedSameSeq}
          loadCore={async () => sproutCore}
          onSharedOp={(w) => {
            emittedTreeMismatch.push(w);
          }}
        />,
      );
    });
    await act(async () => {
      (el3.querySelector('[data-testid="vote-a"]') as HTMLButtonElement).click();
    });
    await flushMicrotasks();
    expect(emittedTreeMismatch).toHaveLength(0);
    expect(el3.textContent).toContain("Poll");
    await act(async () => {
      root3.unmount();
    });
  });

  it("Path B cold cache: waits for viewport intersection, shows skeleton only after 1s, then emits StaticTreeSnapshot", async () => {
    vi.useFakeTimers();
    let ioCallback: IntersectionObserverCallback | null = null;
    class FakeIO {
      constructor(cb: IntersectionObserverCallback) {
        ioCallback = cb;
      }
      observe() {}
      disconnect() {}
      unobserve() {}
      takeRecords() {
        return [];
      }
      readonly root = null;
      readonly rootMargin = "";
      readonly thresholds = [];
    }
    globalThis.IntersectionObserver = FakeIO as unknown as typeof IntersectionObserver;

    let resolveLoad!: (m: typeof sproutCore) => void;
    const loadCore = vi.fn(
      () =>
        new Promise<typeof sproutCore>((r) => {
          resolveLoad = r;
        }),
    );
    const onStatic = vi.fn();

    const { root, el } = makeMount();
    await act(async () => {
      root.render(
        <SproutView
          messageId="msg_path_b"
          source={`export default function Simple() { return <Card title="Live"><Text>Ready</Text></Card>; }`}
          components={TEST_COMPONENTS}
          actor={AUTHOR}
          pool={null}
          fallbackText="Simple summary text"
          loadCore={loadCore}
          onStaticSnapshot={onStatic}
        />,
      );
    });

    // Offscreen: plain text shown, NO skeleton, NO QuickJS load
    expect(el.textContent).toContain("Simple summary text");
    expect(el.querySelector("[data-sprout-skeleton]")).toBeNull();
    expect(loadCore).toHaveBeenCalledTimes(0);

    // Enters viewport -> starts loading; still NO skeleton before 1000ms
    await act(async () => {
      ioCallback!([{ isIntersecting: true } as IntersectionObserverEntry], {} as IntersectionObserver);
    });
    expect(loadCore).toHaveBeenCalledTimes(1);
    await act(async () => {
      vi.advanceTimersByTime(800);
    });
    expect(el.querySelector("[data-sprout-skeleton]")).toBeNull();

    // Past 1000ms -> subtle skeleton appears inside frame
    await act(async () => {
      vi.advanceTimersByTime(250);
    });
    expect(el.querySelector("[data-sprout-skeleton]")).not.toBeNull();

    // Runtime finishes -> skeleton gone, live UI rendered, static snapshot cached
    await act(async () => {
      resolveLoad(sproutCore);
    });
    await flushMicrotasks();

    expect(el.querySelector("[data-sprout-skeleton]")).toBeNull();
    expect(el.textContent).toContain("Ready");
    expect(onStatic).toHaveBeenCalledTimes(1);

    await act(async () => {
      root.unmount();
    });
  });

});
