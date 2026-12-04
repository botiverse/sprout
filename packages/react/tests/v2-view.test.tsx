// @vitest-environment jsdom
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { brotliCompressSync, gzipSync } from "node:zlib";
import { act, createRef } from "react";
import type { ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  ActorIdentity,
  SharedOpRequest,
  SproutDeclaration,
  StaticTreeSnapshot,
  VNodeCatalogPolicy,
  ViewerSnapshot,
} from "@sprout/protocol";
import * as sproutCore from "@sprout/core";
import {
  SproutStaticView,
  useSproutNodeState,
  useSproutView,
  useTextInputGuard,
} from "../src/static";
import type { SproutCatalog, SproutViewHandle, SharedOpAck } from "../src/view";
import { SproutView, deriveHostTransparency } from "../src/view";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const AUTHOR: ActorIdentity = {
  actorId: "u_author",
  isAuthor: true,
  isChannelMember: true,
  isAgent: false,
};

const TEST_POLICY: VNodeCatalogPolicy = {
  Card: { title: "string", "data-testid": "string" },
  Stack: { "data-testid": "string" },
  Text: { "data-testid": "string" },
  Button: {
    disabled: "boolean",
    "data-testid": "string",
  },
  Input: {
    value: "string",
    "data-testid": "string",
  },
  Link: {
    href: "url",
    "data-testid": "string",
  },
  Popover: {
    title: "string",
    "data-testid": "string",
  },
};

const TestButton = ({
  disabled,
  onClick,
  "data-testid": testId,
  children,
}: {
  disabled?: boolean;
  onClick?: (e: unknown) => void;
  "data-testid"?: string;
  children?: ReactNode;
}) => {
  const view = useSproutView();
  const node = useSproutNodeState();
  const isDisabled = Boolean(disabled || view?.readOnly || node.stagePending);
  return (
    <button
      type="button"
      data-testid={testId}
      data-pending={node.pending ? "true" : "false"}
      data-stage-pending={node.stagePending ? "true" : "false"}
      disabled={isDisabled}
      onClick={isDisabled ? undefined : () => onClick?.({ $event: { type: "click" } })}
    >
      {children}
      {node.pending ? " (Saving…)" : ""}
    </button>
  );
};

const TestInput = ({
  value,
  onValueChange,
  "data-testid": testId,
}: {
  value?: string;
  onValueChange?: (v: string) => boolean | void;
  "data-testid"?: string;
}) => {
  const view = useSproutView();
  const readOnly = view?.readOnly === true;
  const guard = useTextInputGuard<HTMLInputElement>(value, (ev) => {
    if (readOnly) return false;
    return onValueChange?.(ev.currentTarget.value);
  });
  return (
    <input
      data-testid={testId}
      data-sprout-unsent={guard.unsent ? "" : undefined}
      value={guard.value ?? ""}
      disabled={readOnly}
      onChange={readOnly ? undefined : guard.onChange}
      onCompositionStart={readOnly ? undefined : guard.onCompositionStart}
      onCompositionEnd={readOnly ? undefined : guard.onCompositionEnd}
    />
  );
};

const TEST_CATALOG: SproutCatalog = {
  version: "raft-ui@1",
  policy: TEST_POLICY,
  componentNames: Object.keys(TEST_POLICY),
  components: {
    Card: ({ title, "data-testid": tid, children }: { title?: string; "data-testid"?: string; children?: ReactNode }) => (
      <div data-testid={tid}>
        {title ? <h3>{title}</h3> : null}
        {children}
      </div>
    ),
    Stack: ({ "data-testid": tid, children }: { "data-testid"?: string; children?: ReactNode }) => (
      <div data-testid={tid}>{children}</div>
    ),
    Text: ({ "data-testid": tid, children }: { "data-testid"?: string; children?: ReactNode }) => (
      <span data-testid={tid}>{children}</span>
    ),
    Button: TestButton,
    Input: TestInput,
    Link: ({ href, "data-testid": tid, children }: { href?: string; "data-testid"?: string; children?: ReactNode }) => (
      <a href={href} data-testid={tid}>
        {children}
      </a>
    ),
    Popover: ({
      title,
      slots,
      "data-testid": tid,
    }: {
      title?: string;
      slots?: Record<string, ReactNode>;
      "data-testid"?: string;
    }) => (
      <div data-testid={tid}>
        <div data-slot="trigger">{slots?.trigger}</div>
        <div data-slot="content">
          {title}
          {slots?.content}
        </div>
      </div>
    ),
  },
};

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

async function flushMicrotasks(rounds = 6): Promise<void> {
  for (let i = 0; i < rounds; i++) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

describe("@sprout/react/static & @sprout/react/view V2", () => {
  it("keeps @sprout/react/static free of QuickJS/compiler refs and compact (<= 4 KB br, < 4.8 KB gz) and @sprout/react/view lazy", () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const staticSrc = readFileSync(resolve(here, "../src/static.ts"), "utf8");
    expect(staticSrc).not.toMatch(/from\s+["']@sprout\/(core|compiler)/);
    expect(staticSrc).not.toMatch(/from\s+["']quickjs/);

    const distStatic = resolve(here, "../dist/static.js");
    if (existsSync(distStatic)) {
      const buf = readFileSync(distStatic);
      const text = buf.toString("utf8");
      expect(text).not.toContain("@sprout/core");
      expect(text).not.toContain("@sprout/compiler");
      expect(text).not.toContain("quickjs");
      expect(brotliCompressSync(buf).length).toBeLessThanOrEqual(4_096);
      expect(gzipSync(buf, { level: 9 }).length).toBeLessThan(4_800);
    }

    const distView = resolve(here, "../dist/view.js");
    if (existsSync(distView)) {
      const text = readFileSync(distView, "utf8");
      // Must NEVER statically import `@sprout/core`; only dynamic `import("@sprout/core")`
      expect(text).not.toMatch(/^\s*import\s+[^;]*from\s*["']@sprout\/core["']/m);
      expect(text).toContain('import("@sprout/core")');
    }
  });

  it("enforces fail-closed defense-in-depth in <SproutStaticView> against tampered cached snapshots & unknown catalogVersion", async () => {
    const { root, el } = makeMount();

    // Tampered snapshot mixing valid nodes, raw HTML, unsafe props/URLs, unsafe SVG, and proto keys
    const tampered = {
      protocolVersion: 2 as const,
      catalogVersion: "raft-ui@1",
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
          { id: "bad_div", tag: "div", children: ["raw html"] },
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
      root.render(<SproutStaticView snapshot={tampered} catalog={TEST_CATALOG} readOnly={false} dispatch={() => true} />);
    });

    expect(el.textContent).toContain("Safe Card");
    expect(el.querySelector("script")).toBeNull();
    expect(el.textContent).not.toContain("raw html");
    expect(el.querySelector('[data-testid="lnk"]')?.getAttribute("href")).toBeNull();
    expect(el.querySelector('[data-testid="ok-lnk"]')?.getAttribute("href")).toBe("https://raft.build");
    expect(el.querySelector("svg")).not.toBeNull();
    expect(el.querySelector("svg")?.getAttribute("onload")).toBeNull();
    expect(el.querySelector("foreignObject")).toBeNull();
    expect(el.querySelector('[data-testid="pop"]')?.textContent).toContain("SlotBody");

    // Unknown catalogVersion -> clean downgrade fallback with Update App CTA
    const onUpdate = vi.fn();
    await act(async () => {
      root.render(
        <SproutStaticView
          snapshot={{ ...tampered, catalogVersion: "raft-ui@99" }}
          catalog={TEST_CATALOG}
          fallbackText="vote: 3 responses"
          onUpdateApp={onUpdate}
        />,
      );
    });
    expect(el.querySelector("[data-sprout-unknown-catalog]")).not.toBeNull();
    expect(el.textContent).toContain("vote: 3 responses");
    expect(el.textContent).toContain("raft-ui@99");
    await act(async () => {
      (el.querySelector("[data-sprout-unknown-catalog] button") as HTMLButtonElement).click();
    });
    expect(onUpdate).toHaveBeenCalledTimes(1);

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
      catalog: TEST_POLICY,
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
          catalog={TEST_CATALOG}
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

    // Stale replay protection: if server snapshot advances before loadCore finishes, click is NOT replayed!
    let resolveLoad!: (m: typeof sproutCore) => void;
    const deferredLoad = vi.fn(
      () =>
        new Promise<typeof sproutCore>((r) => {
          resolveLoad = r;
        }),
    );
    const emittedStale: SharedOpRequest[] = [];
    const { root: root2, el: el2 } = makeMount();

    const newerSnap: ViewerSnapshot = {
      protocolVersion: 2,
      seq: 3,
      lockedStates: [],
      states: {
        vote: { kind: "perUser", mine: "B", total: 2, counts: { B: 2 }, seq: 3 },
      },
    };

    await act(async () => {
      root2.render(
        <SproutView
          messageId="msg_path_a_stale"
          source={pollSource}
          catalog={TEST_CATALOG}
          actor={AUTHOR}
          pool={null}
          initialSnapshot={cachedSnap}
          loadCore={deferredLoad}
          onSharedOp={(w) => {
            emittedStale.push(w);
          }}
        />,
      );
    });

    await act(async () => {
      (el2.querySelector('[data-testid="vote-a"]') as HTMLButtonElement).click();
    });
    // Server advances while WASM chunk is still downloading
    await act(async () => {
      root2.render(
        <SproutView
          messageId="msg_path_a_stale"
          source={pollSource}
          catalog={TEST_CATALOG}
          actor={AUTHOR}
          pool={null}
          snapshot={newerSnap}
          initialSnapshot={cachedSnap}
          loadCore={deferredLoad}
          onSharedOp={(w) => {
            emittedStale.push(w);
          }}
        />,
      );
    });
    await act(async () => {
      resolveLoad(sproutCore);
    });
    await flushMicrotasks();

    expect(emittedStale).toHaveLength(0);
    expect(el2.querySelector('[data-testid="val"]')?.textContent).toBe("B|2");

    await act(async () => {
      root2.unmount();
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
          catalog={TEST_CATALOG}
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

  it("enforces 1s pending threshold (with counter exemption), 5s delayed remove undo/flush/lock, and irreversible stage confirm", async () => {
    vi.useFakeTimers();
    await sproutCore.initEngine();

    const src = `
      export const shared = {
        vote: { kind: "perUser", value: { enum: ["yes", "no"] }, aggregate: "count", write: "channelMembers" },
        hits: { kind: "counter", min: 0, max: 100, write: "channelMembers" },
        tasks: { kind: "list", item: { text: "string<=80" }, write: "channelMembers", itemWrite: "writers" },
        phase: {
          kind: "stage",
          stages: ["open", "closed"],
          initial: "open",
          advance: { "open->closed": "author" },
          locks: { closed: ["vote", "tasks"] },
          successStages: ["closed"]
        }
      };
      export default function Board() {
        const vote = useShared("vote");
        const hits = useShared("hits");
        const tasks = useShared("tasks");
        const phase = useShared("phase");
        return (
          <Card title="Board">
            <Button data-testid="vote-yes" onClick={() => vote.set("yes")}>Vote Yes ({vote.total})</Button>
            <Button data-testid="hit-btn" onClick={() => hits.add(1)}>Hits: {hits.value}</Button>
            <Stack data-testid="list-wrap">
              {tasks.value.map((it) => (
                <Button key={it.id} data-testid={"rm-" + it.id} onClick={() => tasks.remove(it.id)}>
                  Remove {it.value.text}
                </Button>
              ))}
            </Stack>
            <Button data-testid="close-btn" onClick={() => phase.advance("closed")}>Close</Button>
          </Card>
        );
      }
    `;

    const initSnap: ViewerSnapshot = {
      protocolVersion: 2,
      seq: 1,
      lockedStates: [],
      states: {
        vote: { kind: "perUser", mine: null, total: 0, counts: {}, seq: 0 },
        hits: { kind: "counter", value: 0, seq: 0 },
        tasks: {
          kind: "list",
          items: [{ id: "item_1", value: { text: "Buy milk" }, owner: "u_author", seq: 1, updatedBy: "u_author" }],
          seq: 1,
        },
        phase: { kind: "stage", current: "open", seq: 0, updatedBy: null },
      },
    };

    const emitted: SharedOpRequest[] = [];
    const viewRef = createRef<SproutViewHandle>();
    const { root, el } = makeMount();

    await act(async () => {
      root.render(
        <SproutView
          ref={viewRef}
          messageId="msg_ux"
          source={src}
          catalog={TEST_CATALOG}
          actor={AUTHOR}
          snapshot={initSnap}
          pool={null}
          hydrateMode="eager"
          loadCore={async () => sproutCore}
          onSharedOp={(w) => {
            emitted.push(w);
          }}
        />,
      );
    });
    await flushMicrotasks();

    // 1. 1s Pending threshold on perUser vote
    await act(async () => {
      (el.querySelector('[data-testid="vote-yes"]') as HTMLButtonElement).click();
    });
    expect(emitted).toHaveLength(1);
    expect(el.querySelector('[data-testid="vote-yes"]')?.getAttribute("data-pending")).toBe("false");
    await act(async () => {
      vi.advanceTimersByTime(900);
    });
    expect(el.querySelector('[data-testid="vote-yes"]')?.getAttribute("data-pending")).toBe("false");
    await act(async () => {
      vi.advanceTimersByTime(150);
    });
    expect(el.querySelector('[data-testid="vote-yes"]')?.getAttribute("data-pending")).toBe("true");
    await act(async () => {
      viewRef.current!.confirmSharedOp(emitted[0]!.opId);
    });
    expect(el.querySelector('[data-testid="vote-yes"]')?.getAttribute("data-pending")).toBe("false");

    // 2. Counter exemption: never shows pending even past 1s
    await act(async () => {
      (el.querySelector('[data-testid="hit-btn"]') as HTMLButtonElement).click();
    });
    await act(async () => {
      vi.advanceTimersByTime(2000);
    });
    expect(el.querySelector('[data-testid="hit-btn"]')?.getAttribute("data-pending")).toBe("false");
    await act(async () => {
      viewRef.current!.confirmSharedOp(emitted[1]!.opId);
    });

    // 3. 5s Delayed list.remove -> Undo restores item with 0 wire sends
    const beforeRemoveCount = emitted.length;
    await act(async () => {
      (el.querySelector('[data-testid="rm-item_1"]') as HTMLButtonElement).click();
    });
    expect(el.querySelector('[data-testid="rm-item_1"]')).toBeNull();
    expect(el.querySelector("[data-sprout-delayed-remove]")).not.toBeNull();
    expect(emitted).toHaveLength(beforeRemoveCount);

    await act(async () => {
      (el.querySelector("[data-sprout-undo-remove]") as HTMLButtonElement).click();
    });
    expect(el.querySelector('[data-testid="rm-item_1"]')).not.toBeNull();
    expect(el.querySelector("[data-sprout-delayed-remove]")).toBeNull();
    await act(async () => {
      vi.advanceTimersByTime(6000);
    });
    expect(emitted).toHaveLength(beforeRemoveCount);

    // 4. 5s Delayed list.remove -> letting 5s elapse flushes wire op
    await act(async () => {
      (el.querySelector('[data-testid="rm-item_1"]') as HTMLButtonElement).click();
    });
    await act(async () => {
      vi.advanceTimersByTime(5100);
    });
    expect(emitted).toHaveLength(beforeRemoveCount + 1);
    expect(emitted[emitted.length - 1]!.op).toEqual({ type: "remove", id: "item_1" });

    // 5. Irreversible stage.advance: confirmation bar outside sandbox -> Cancel -> Confirm -> loading -> success badge
    const beforeStageCount = emitted.length;
    await act(async () => {
      (el.querySelector('[data-testid="close-btn"]') as HTMLButtonElement).click();
    });
    expect(emitted).toHaveLength(beforeStageCount);
    const confirmBar = el.querySelector("[data-sprout-stage-confirm]")!;
    expect(confirmBar).not.toBeNull();
    expect(el.querySelector("[data-sprout-content]")!.contains(confirmBar)).toBe(false);
    expect(confirmBar.textContent).toContain("vote, tasks");

    // Cancel clears cleanly
    const cancelBtn = Array.from(confirmBar.querySelectorAll("button")).find((b) => b.textContent === "Cancel")!;
    await act(async () => {
      cancelBtn.click();
    });
    expect(el.querySelector("[data-sprout-stage-confirm]")).toBeNull();
    expect(emitted).toHaveLength(beforeStageCount);

    // Trigger again and Confirm -> emits wire op and immediately marks button stagePending
    await act(async () => {
      (el.querySelector('[data-testid="close-btn"]') as HTMLButtonElement).click();
    });
    await act(async () => {
      (el.querySelector("[data-sprout-stage-confirm-btn]") as HTMLButtonElement).click();
    });
    expect(emitted).toHaveLength(beforeStageCount + 1);
    expect(el.querySelector('[data-testid="close-btn"]')?.getAttribute("data-stage-pending")).toBe("true");

    // Server confirms stage transition -> success header badge renders
    const closedSnap: ViewerSnapshot = {
      ...initSnap,
      seq: 5,
      lockedStates: ["vote", "tasks"],
      states: {
        ...initSnap.states,
        phase: { kind: "stage", current: "closed", seq: 5, updatedBy: "u_author" },
      },
    };
    await act(async () => {
      viewRef.current!.confirmSharedOp(emitted[emitted.length - 1]!.opId, closedSnap);
    });
    const badge = el.querySelector("[data-sprout-stage-badge]")!;
    expect(badge.textContent).toBe("closed");
    expect(badge.getAttribute("data-tone")).toBe("success");

    await act(async () => {
      root.unmount();
    });
  });

  it("handles rule rejection, transport idempotent retry, ifSeq conflict resolution, offline >5s read-only, zero-rerun themes, and honest transparency", async () => {
    vi.useFakeTimers();
    await sproutCore.initEngine();

    const src = `
      export const shared = {
        title: { kind: "field", value: "string<=200", initial: "Start", write: "channelMembers", conflictMode: "ifSeq" },
        secret: { kind: "perUser", value: { enum: ["x", "y"] }, write: "channelMembers", read: "afterClose", anonymous: true }
      };
      export const wake = [{ on: "op", state: "title" }];
      export default function Editor() {
        const title = useShared("title");
        return (
          <Card title="Editor">
            <Text data-testid="tval">{title.value}|{title.lastError ?? "ok"}</Text>
            <Button data-testid="save-btn" onClick={() => title.set("Mine")}>Save</Button>
          </Card>
        );
      }
    `;

    const emitted: SharedOpRequest[] = [];
    let nextAck: SharedOpAck = { ok: false, kind: "transport" };
    const onFrame = vi.fn();
    const { root, el } = makeMount();

    const renderView = (opts: { online?: boolean; theme?: "light" | "dark"; anonymityMode?: "hmac_until_lock" | "hmac_persistent" | "one_way" } = {}) => (
      <SproutView
        messageId="msg_states"
        source={src}
        catalog={TEST_CATALOG}
        actor={AUTHOR}
        pool={null}
        hydrateMode="eager"
        online={opts.online ?? true}
        theme={opts.theme ?? "light"}
        anonymityMode={opts.anonymityMode ?? "hmac_persistent"}
        agentName="Kate"
        loadCore={async () => sproutCore}
        onFrame={onFrame}
        onSharedOp={async (w) => {
          emitted.push(w);
          return nextAck;
        }}
      />
    );

    await act(async () => {
      root.render(renderView());
    });
    await flushMicrotasks();

    // Honest transparency check: Tier A (`hmac_persistent`) MUST NEVER say "Anonymous"!
    const anonText = el.querySelector("[data-sprout-anonymity-line]")?.textContent ?? "";
    expect(anonText).toBe("Voters are not shown publicly");
    expect(anonText.toLowerCase()).not.toContain("anonymous");
    expect(el.textContent).toContain("Results revealed after closing");
    expect(el.textContent).toContain("Notifies Kate on updates");

    // Zero-rerun theme switch: light -> dark triggers 0 extra QuickJS renders!
    const framesBeforeTheme = onFrame.mock.calls.length;
    await act(async () => {
      root.render(renderView({ theme: "dark", anonymityMode: "hmac_until_lock" }));
    });
    expect(onFrame.mock.calls.length).toBe(framesBeforeTheme);
    expect((el.querySelector("[data-sprout-frame]") as HTMLElement).style.getPropertyValue("--sprout-bg")).toBe("#0f172a");
    expect(el.querySelector("[data-sprout-anonymity-line]")?.textContent).toContain("Anonymous: identities cannot be traced after closing");

    // 1. Transport failure -> amber row + Retry preserves EXACT same opId + zero rule lastError
    nextAck = { ok: false, kind: "transport" };
    await act(async () => {
      (el.querySelector('[data-testid="save-btn"]') as HTMLButtonElement).click();
    });
    await flushMicrotasks();

    const transportRow = el.querySelector('[data-sprout-rejection][data-rejection-kind="transport"]')!;
    expect(transportRow).not.toBeNull();
    expect(transportRow.textContent).toContain("Couldn't save");
    expect(el.querySelector('[data-testid="tval"]')?.textContent).toBe("Start|ok");

    // Retry with same opId -> now simulate server ifSeq CONFLICT with long remote value (>80 chars)
    const firstOpId = emitted[0]!.opId;
    const longRemote = "Alice updated this title with a very detailed note that exceeds eighty characters for testing expansion";
    nextAck = {
      ok: false,
      kind: "rule",
      code: "conflict",
      conflict: { currentSeq: 4, currentValue: longRemote, updatedBy: "Alice" },
    };
    await act(async () => {
      (el.querySelector("[data-sprout-retry]") as HTMLButtonElement).click();
    });
    await flushMicrotasks();

    expect(emitted).toHaveLength(2);
    expect(emitted[1]!.opId).toBe(firstOpId);

    const conflictRow = el.querySelector("[data-sprout-conflict]")!;
    expect(conflictRow).not.toBeNull();
    expect(conflictRow.textContent).toContain("Alice just changed this to");
    expect(conflictRow.textContent).toContain("Expand");

    // Click "Keep mine" -> emits fresh opId with updated ifSeq: 4
    nextAck = {
      ok: true,
      snapshot: {
        protocolVersion: 2,
        seq: 5,
        lockedStates: [],
        states: {
          title: { kind: "field", value: "Mine", seq: 5, updatedBy: "u_author" },
          secret: { kind: "perUser", mine: null, total: 0, seq: 0 },
        },
      },
    };
    await act(async () => {
      (el.querySelector("[data-sprout-conflict-mine]") as HTMLButtonElement).click();
    });
    await flushMicrotasks();

    expect(emitted).toHaveLength(3);
    expect(emitted[2]!.opId).not.toBe(firstOpId);
    expect(emitted[2]!.ifSeq).toBe(4);
    expect(el.querySelector("[data-sprout-conflict]")).toBeNull();
    expect(el.querySelector('[data-testid="tval"]')?.textContent).toBe("Mine|ok");

    // 2. Rule rejection (neutral gray, fixed host copy, no retry button)
    nextAck = { ok: false, kind: "rule", code: "stage_locked" };
    await act(async () => {
      (el.querySelector('[data-testid="save-btn"]') as HTMLButtonElement).click();
    });
    await flushMicrotasks();
    const ruleRow = el.querySelector('[data-sprout-rejection][data-rejection-kind="rule"]')!;
    expect(ruleRow).not.toBeNull();
    expect(ruleRow.getAttribute("data-reject-code")).toBe("stage_locked");
    expect(ruleRow.textContent).toContain("This card is closed");
    expect(ruleRow.querySelector("[data-sprout-retry]")).toBeNull();

    // 3. Offline > 5s -> stays interactive for first 5s, turns read-only after 5s, recovers on online
    await act(async () => {
      root.render(renderView({ online: false }));
    });
    await act(async () => {
      vi.advanceTimersByTime(4000);
    });
    expect((el.querySelector('[data-testid="save-btn"]') as HTMLButtonElement).disabled).toBe(false);
    await act(async () => {
      vi.advanceTimersByTime(1100);
    });
    expect((el.querySelector('[data-testid="save-btn"]') as HTMLButtonElement).disabled).toBe(true);

    await act(async () => {
      root.render(renderView({ online: true }));
    });
    expect((el.querySelector('[data-testid="save-btn"]') as HTMLButtonElement).disabled).toBe(false);

    await act(async () => {
      root.unmount();
    });
  });

  it("retains user-typed text in guarded inputs when local shared validation rejects an over-limit value", async () => {
    await sproutCore.initEngine();
    const src = `
      export const shared = {
        code: { kind: "field", value: "string<=4", initial: "AB", write: "channelMembers" }
      };
      export default function CodeCard() {
        const c = useShared("code");
        return <Card title="Code"><Input data-testid="code-in" value={c.value ?? ""} onValueChange={(v) => c.set(v)} /></Card>;
      }
    `;
    const { root, el } = makeMount();
    await act(async () => {
      root.render(
        <SproutView
          messageId="msg_ime_retain"
          source={src}
          catalog={TEST_CATALOG}
          actor={AUTHOR}
          pool={null}
          hydrateMode="eager"
          loadCore={async () => sproutCore}
        />,
      );
    });
    await flushMicrotasks();

    const input = el.querySelector('[data-testid="code-in"]') as HTMLInputElement;
    expect(input.value).toBe("AB");

    // Simulate typing a 7-char string exceeding string<=4: host rejects locally, input MUST keep draft!
    const nativeSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    await act(async () => {
      nativeSetter.call(input, "TOO_LONG");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });

    expect(input.value).toBe("TOO_LONG");
    expect(input.hasAttribute("data-sprout-unsent")).toBe(true);
    expect(el.querySelector('[data-sprout-rejection][data-reject-code="validation_failed"]')).not.toBeNull();

    await act(async () => {
      root.unmount();
    });
  });

  it("derives honest zh-CN transparency lines across all three anonymity tiers", () => {
    const decl: SproutDeclaration = {
      shared: {
        v: { kind: "perUser", value: "string<=20", write: "channelMembers", read: "author", anonymous: true },
      },
      wake: [{ on: "advance", to: "closed" }],
    };
    const tierA = deriveHostTransparency(decl, { locale: "zh", anonymityMode: "hmac_persistent", authorName: "Artea", agentName: "Kate" });
    expect(tierA.anonymityLine).toBe("投票人不公开");
    expect(tierA.anonymityLine).not.toContain("匿名");
    expect(tierA.visibilityLines).toContain("只有 Artea 看得到每个人的选择");
    expect(tierA.wakeLines).toContain("截止时会通知 Kate");

    const tierMixed = deriveHostTransparency(decl, { locale: "zh", anonymityMode: "hmac_until_lock" });
    expect(tierMixed.anonymityLine).toContain("匿名：截止后谁也查不出谁投了什么");

    const tierB = deriveHostTransparency(decl, { locale: "zh", anonymityMode: "one_way" });
    expect(tierB.anonymityLine).toContain("匿名：不记录谁投了什么，投了不能改");
  });
});
