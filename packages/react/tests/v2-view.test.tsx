// @vitest-environment jsdom
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { brotliCompressSync, gzipSync } from "node:zlib";
import { Suspense, act, createRef, startTransition, use } from "react";
import type { ReactNode } from "react";
import { createRoot, hydrateRoot } from "react-dom/client";
import { renderToString } from "react-dom/server";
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
import { computeSourceHash } from "@sprout/protocol/vnode";
import { formatHostToken, formatStageConfirmTitle, quoteHostToken, sanitizeHostDisplayText } from "../src/hostText";
import {
  DARK_THEME,
  LIGHT_THEME,
  SproutStaticView,
  useSproutNodeState,
  useSproutView,
  useTextInputGuard,
} from "../src/static";
import type {
  HostChromeRenderProps,
  SharedOpAck,
  SproutCatalog,
  SproutViewHandle,
  StaticRenderableFrame,
} from "../src/view";
import { SproutView, deriveHostTransparency, deriveStageBadge } from "../src/view";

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
  const node = useSproutNodeState();
  const readOnly = view?.readOnly === true;
  const effectiveValue =
    node.conflict && node.conflictDraft !== undefined ? node.conflictDraft : value;
  const guard = useTextInputGuard<HTMLInputElement>(effectiveValue, (ev) => {
    if (readOnly) return false;
    const next = ev.currentTarget.value;
    if (node.conflict && node.nodeId) view?.onConflictDraftChange?.(node.nodeId, next);
    return onValueChange?.(next);
  });
  return (
    <input
      data-testid={testId}
      data-sprout-unsent={guard.unsent ? "" : undefined}
      data-sprout-pending={node.pending ? "" : undefined}
      data-sprout-conflict-field={node.conflict ? "" : undefined}
      aria-describedby={node.conflictDescribedBy || undefined}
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
  it("keeps @sprout/react/static free of QuickJS/compiler refs and compact (<= 8.3 KB br, < 9.4 KB gz) and @sprout/react/view lazy", () => {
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
      expect(brotliCompressSync(buf).length).toBeLessThanOrEqual(8_300);
      expect(gzipSync(buf, { level: 9 }).length).toBeLessThan(9_400);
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

    // Tampered snapshot mixing valid catalog/HTML nodes, blocked HTML tags, unsafe props/URLs, unsafe SVG, and proto keys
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
      root.render(<SproutStaticView snapshot={tampered} catalog={TEST_CATALOG} readOnly={false} dispatch={() => true} />);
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

    // Newer catalogVersion -> clean downgrade fallback with Update App CTA (NEVER echoes raw version string)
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
    expect(el.querySelector('[data-sprout-unknown-catalog="newer"]')).not.toBeNull();
    expect(el.textContent).toContain("vote: 3 responses");
    expect(el.textContent).not.toContain("raft-ui@99");
    await act(async () => {
      (el.querySelector("[data-sprout-unknown-catalog] button") as HTMLButtonElement).click();
    });
    expect(onUpdate).toHaveBeenCalledTimes(1);

    // Older or unparseable catalogVersion -> neutral unsupported notice WITHOUT "Update App" CTA
    await act(async () => {
      root.render(
        <SproutStaticView
          snapshot={{ ...tampered, catalogVersion: "raft-ui@0" }}
          catalog={TEST_CATALOG}
          fallbackText="vote: 3 responses"
          onUpdateApp={onUpdate}
        />,
      );
    });
    expect(el.querySelector('[data-sprout-unknown-catalog="older"]')).not.toBeNull();
    expect(el.querySelector("[data-sprout-unknown-catalog] button")).toBeNull();

    await act(async () => {
      root.render(
        <SproutStaticView
          snapshot={{ ...tampered, catalogVersion: "raft-ui@99 - fake spoof message" }}
          catalog={TEST_CATALOG}
          fallbackText="vote: 3 responses"
          onUpdateApp={onUpdate}
        />,
      );
    });
    expect(el.querySelector('[data-sprout-unknown-catalog="incompatible"]')).not.toBeNull();
    expect(el.textContent).not.toContain("fake spoof message");
    expect(el.querySelector("[data-sprout-unknown-catalog] button")).toBeNull();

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
      catalogVersion: TEST_CATALOG.version,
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
          catalog={TEST_CATALOG}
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
          catalog={TEST_CATALOG}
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
          catalog={TEST_CATALOG}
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

    // 3. 5s Delayed list.remove -> item disappears in-card, "Removed … · Undo" renders OUTSIDE [data-sprout-content] in footer; Undo restores with 0 wire sends
    const beforeRemoveCount = emitted.length;
    await act(async () => {
      (el.querySelector('[data-testid="rm-item_1"]') as HTMLButtonElement).click();
    });
    expect(el.querySelector('[data-testid="rm-item_1"]')).toBeNull();
    const contentWallRm = el.querySelector("[data-sprout-content]")!;
    expect(contentWallRm.querySelector("[data-sprout-delayed-remove]")).toBeNull();
    expect(contentWallRm.querySelector("[data-sprout-undo-remove]")).toBeNull();
    const footerRm = el.querySelector("[data-sprout-frame-footer] [data-sprout-delayed-remove]")!;
    expect(footerRm).not.toBeNull();
    expect(footerRm.textContent).toContain("Removed Buy milk");
    expect(footerRm.querySelector("[data-sprout-host-token]")?.tagName).toBe("BDI");
    expect(footerRm.querySelector("[data-sprout-host-token]")?.textContent).toBe("Buy milk");
    expect(footerRm.textContent).toContain("Undo");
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

    // 5. Irreversible stage.advance: modal alertdialog (not footer bar), plain consequence (no raw keys), action-named confirm button
    const beforeStageCount = emitted.length;
    await act(async () => {
      (el.querySelector('[data-testid="close-btn"]') as HTMLButtonElement).click();
    });
    expect(emitted).toHaveLength(beforeStageCount);
    const confirmDialog = el.querySelector('[data-sprout-stage-confirm][role="alertdialog"]')!;
    expect(confirmDialog).not.toBeNull();
    expect(el.querySelector("[data-sprout-content]")!.contains(confirmDialog)).toBe(false);
    expect(confirmDialog.textContent).toContain("no longer be able to vote");
    expect(confirmDialog.textContent).not.toContain("vote, tasks");
    const confirmBtn = el.querySelector("[data-sprout-stage-confirm-btn]") as HTMLButtonElement;
    expect(confirmBtn.textContent).toBe("Move to closed");
    expect(confirmBtn.querySelector("bdi")?.textContent).toBe("closed");
    expect(confirmBtn.querySelector("[data-sprout-host-token]")).toBeNull();

    // Cancel clears cleanly
    const cancelBtn = Array.from(confirmDialog.querySelectorAll("button")).find((b) => b.textContent === "Cancel")!;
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
            <Input data-testid="title-in" value={title.value ?? ""} onValueChange={() => {}} />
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
        wakeLogs={[{ agentName: "Kate", time: "10:42" }]}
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
    expect(el.textContent).toContain("Results are shown after the poll closes");
    expect(el.textContent).toContain("Kate continues once you submit");
    expect(el.textContent).toContain("Told Kate · 10:42");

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

    const conflictRow = el.querySelector("[data-sprout-frame-footer] [data-sprout-conflict]")!;
    expect(conflictRow).not.toBeNull();
    // Per raft-design#1616: conflict action row MUST live strictly outside [data-sprout-content] (zero host buttons inside card content)
    expect(el.querySelector("[data-sprout-content]")!.contains(conflictRow)).toBe(false);
    expect(el.querySelector("[data-sprout-content] [data-sprout-conflict]")).toBeNull();
    expect(el.querySelector('[data-sprout-rejection][data-reject-code="conflict"]')).toBeNull();
    // Button-triggered conflict MUST NOT misattribute passive conflict mark to an unrelated `<Input>`
    expect(el.querySelector('[data-testid="title-in"]')?.hasAttribute("data-sprout-conflict-field")).toBe(false);
    const valToggle = conflictRow.querySelector("[data-sprout-conflict-value]") as HTMLButtonElement;
    const valChips = Array.from(valToggle.querySelectorAll("[data-sprout-host-token]")).map((n) => n.textContent);
    expect(valChips).toEqual(["title", "Alice", longRemote]);
    expect(valToggle.getAttribute("aria-expanded")).toBe("false");
    await act(async () => {
      valToggle.click();
    });
    expect(valToggle.getAttribute("aria-expanded")).toBe("true");
    expect(conflictRow.querySelector("[data-sprout-conflict-mine]")?.textContent).toBe("Use mine");
    const theirsBtnEl = conflictRow.querySelector("[data-sprout-conflict-theirs]")!;
    expect(theirsBtnEl.textContent).toBe("Use Alice's");
    expect(theirsBtnEl.querySelector("bdi")?.textContent).toBe("Alice");
    expect(theirsBtnEl.querySelector("[data-sprout-host-token]")).toBeNull();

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

  it("derives honest zh-CN/en transparency lines across all anonymity tiers and omits unnamed fallbacks", () => {
    const decl: SproutDeclaration = {
      shared: {
        v: { kind: "perUser", value: "string<=20", write: "channelMembers", read: "author", anonymous: true },
      },
      wake: [
        { on: "advance", to: "closed" },
        { on: "op", state: "v" },
      ],
    };
    const tierA = deriveHostTransparency(decl, { locale: "zh", anonymityMode: "hmac_persistent", authorName: "Artea", agentName: "Kate" });
    expect(tierA.anonymityLine).toBe("投票人不公开");
    expect(tierA.anonymityLine).not.toContain("匿名");
    expect(tierA.visibilityLines).toContain("只有 Artea 看得到每个人的选择");
    expect(tierA.wakeLines).toContain("截止时会通知 Kate");
    expect(tierA.wakeLines).toContain("你提交后 Kate 会接着处理");

    // When neither authorName/agentName nor sourceName is supplied, show generic human-readable fallback lines (Kirby msg=483b3d9a)
    // and default anonymityMode to the weakest tier (`hmac_persistent`) when omitted.
    const defaultTier = deriveHostTransparency(decl, { locale: "zh" });
    expect(defaultTier.anonymityLine).toBe("投票人不公开");
    expect(defaultTier.visibilityLines).toContain("发这张卡片的人能看到每个人的选择");
    expect(defaultTier.wakeLines).toContain("截止时会通知发这张卡片的 agent");
    expect(defaultTier.wakeLines).toContain("你提交后，发这张卡片的 agent 会接着处理");

    const unnamed = deriveHostTransparency(decl, { locale: "en", anonymityMode: "hmac_until_lock" });
    expect(unnamed.anonymityLine).toContain("Anonymous: identities cannot be traced after closing");
    expect(unnamed.visibilityLines).toContain("Whoever sent this card sees each person's choice");
    expect(unnamed.wakeLines).toContain("The agent that sent this card continues once you submit");

    // sourceName serves as clean fallback when provided
    const fromSource = deriveHostTransparency(decl, { locale: "en", anonymityMode: "one_way", sourceName: "Martin" });
    expect(fromSource.anonymityLine).toContain("Anonymous: identities are not recorded; choices cannot be changed");
    expect(fromSource.visibilityLines).toContain("Only Martin can see individual choices");
    expect(fromSource.wakeLines).toContain("Martin continues once you submit");
  });

  it("R1 (must-fix #1, #2, #17): isolates component render crashes, blocks <title> outside <svg>, handles 130k children & malformed shapes without crashing", async () => {
    const { root, el } = makeMount();

    // 1. Throwing component inside frame is caught by SproutErrorBoundary; host siblings stay mounted
    const origError = console.error;
    console.error = () => {};
    try {
      const crashCatalog: SproutCatalog = {
        ...TEST_CATALOG,
        components: {
          ...TEST_CATALOG.components,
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
              catalog={crashCatalog}
              fallbackText="Plain fallback"
              snapshot={{
                protocolVersion: 2,
                catalogVersion: "raft-ui@1",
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
          catalog={TEST_CATALOG}
          snapshot={{
            protocolVersion: 2,
            catalogVersion: "raft-ui@1",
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
      catalogVersion: "raft-ui@1",
      stateSeq: 0,
      root: { id: "w", tag: "Stack", children: Array.from({ length: 130_000 }, () => "") },
    } as unknown as StaticTreeSnapshot;
    await act(async () => {
      root.render(<SproutStaticView catalog={TEST_CATALOG} snapshot={wide} />);
    });
    expect(el.querySelector("[data-sprout-frame]")).not.toBeNull();

    for (const badProps of [
      { frame: { protocolVersion: 2, catalogVersion: "raft-ui@1", stateSeq: 0, root: {} } },
      { frame: { protocolVersion: 2, catalogVersion: "raft-ui@1", stateSeq: 0, root: [], lockedStates: 5 } },
      { snapshot: "not-an-object" },
      { snapshot: { protocolVersion: 2, catalogVersion: { toString: 1 }, stateSeq: 0, root: "x" } },
    ]) {
      await act(async () => {
        root.render(<SproutStaticView catalog={TEST_CATALOG} {...(badProps as object)} />);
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
          catalog={TEST_CATALOG}
          dispatch={() => true}
          snapshot={{
            protocolVersion: 2,
            catalogVersion: "raft-ui@1",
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
        catalog={TEST_CATALOG}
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
          catalog={TEST_CATALOG}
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
          catalog={TEST_CATALOG}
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
          catalog={TEST_CATALOG}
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
          catalog={TEST_CATALOG}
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

  it("R5 (should-fix #6, #7, #8, #10): ignores poisoned cache catalogVersion, holds warm-cache links pre-hydration, hides guest Error text, and retries failed hydration", async () => {
    await sproutCore.initEngine();
    const src = `
      export const catalogVersion = "raft-ui@1";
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

    // #7: Poisoned initialSnapshot.catalogVersion MUST NOT lock valid card in Update App!
    await act(async () => {
      root.render(
        <SproutView
          messageId="msg_poison_ver"
          source={src}
          catalog={TEST_CATALOG}
          actor={AUTHOR}
          pool={null}
          initialSnapshot={
            {
              protocolVersion: 2,
              catalogVersion: "raft-ui@999 - fake update prompt",
              stateSeq: 0,
              root: { id: "x", tag: "Text", children: ["bad"] },
            } as StaticTreeSnapshot
          }
          loadCore={async () => sproutCore}
        />,
      );
    });
    await flushMicrotasks();
    expect(el.querySelector("[data-sprout-unknown-catalog]")).toBeNull();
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
      catalog: TEST_POLICY,
      actor: AUTHOR,
      pool: null,
    });
    prep.updateSource(src);
    const validCache = prep.getStaticSnapshot()!;
    prep.dispose();

    const forgedLinkCache: StaticTreeSnapshot = {
      protocolVersion: 2,
      catalogVersion: "raft-ui@1",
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
          catalog={TEST_CATALOG}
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
          catalog={TEST_CATALOG}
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

  it("R6 (should-fix #11–#16 + Kirby copy): preserves multi-conflicts/ahead-Use-mine, cancels superseded/stale stage confirms, blocks offline chrome & 5s deletes, handles multi-transport & late ack", async () => {
    vi.useFakeTimers();
    await sproutCore.initEngine();
    const boardSrc = `
      export const shared = {
        vote: { kind: "perUser", value: { enum: ["A"] }, aggregate: "count", write: "channelMembers" },
        hits: { kind: "counter", min: 0, max: 50, write: "channelMembers" },
        title: { kind: "field", value: "string<=80", initial: "T0", write: "channelMembers", conflictMode: "ifSeq" },
        note: { kind: "field", value: "string<=80", initial: "N0", write: "channelMembers", conflictMode: "ifSeq" },
        tasks: { kind: "list", item: { text: "string<=40" }, write: "channelMembers", itemWrite: "writers" },
        gate: { kind: "stage", stages: ["open", "closed"], initial: "open", advance: { "open->closed": "author" }, locks: { closed: ["vote"] } },
        phase: { kind: "stage", stages: ["draft", "final"], initial: "draft", advance: { "draft->final": "author" } }
      };
      export default function Board() {
        const v = useShared("vote");
        const h = useShared("hits");
        const t = useShared("title");
        const n = useShared("note");
        const l = useShared("tasks");
        const g = useShared("gate");
        const p = useShared("phase");
        return (
          <Card title="Board">
            <Text data-testid="state">{t.value}|{n.value}|{h.value}|g={String(g.pending)}|p={String(p.pending)}</Text>
            <Button data-testid="vote-a" onClick={() => v.set("A")}>Vote</Button>
            <Button data-testid="hit" onClick={() => h.add(1)}>Hit</Button>
            <Button data-testid="save-t" onClick={() => t.set("MyT")}>Save T</Button>
            <Button data-testid="save-n" onClick={() => n.set("MyN")}>Save N</Button>
            <Button data-testid="rm-1" onClick={() => l.remove("item_1")}>Remove</Button>
            <Button data-testid="gate-close" onClick={() => g.advance("closed")}>Close Poll</Button>
            <Button data-testid="phase-final" onClick={() => p.advance("final")}>Finalize</Button>
          </Card>
        );
      }
    `;
    const baseSnap = (): ViewerSnapshot => ({
      protocolVersion: 2,
      seq: 1,
      lockedStates: [],
      states: {
        vote: { kind: "perUser", mine: null, total: 0, counts: {}, seq: 0 },
        hits: { kind: "counter", value: 0, seq: 0 },
        title: { kind: "field", value: "T0", seq: 0, updatedBy: null },
        note: { kind: "field", value: "N0", seq: 0, updatedBy: null },
        tasks: {
          kind: "list",
          items: [{ id: "item_1", value: { text: "one" }, owner: "u_author", seq: 1, updatedBy: "u_author" }],
          seq: 1,
        },
        gate: { kind: "stage", current: "open", seq: 0, updatedBy: null },
        phase: { kind: "stage", current: "draft", seq: 0, updatedBy: null },
      },
    });

    const ref = createRef<SproutViewHandle>();
    const emitted: SharedOpRequest[] = [];
    const { root, el } = makeMount();

    const renderBoard = (over: Record<string, unknown> = {}) => (
      <SproutView
        ref={ref}
        messageId="msg_r6"
        source={boardSrc}
        sourceName="Team Board"
        catalog={TEST_CATALOG}
        actor={AUTHOR}
        pool={null}
        snapshot={baseSnap()}
        hydrateMode="eager"
        loadCore={async () => sproutCore}
        onSharedOp={(w) => {
          emitted.push(w);
        }}
        {...over}
      />
    );

    await act(async () => {
      root.render(renderBoard());
    });
    await flushMicrotasks();

    // #11: Two simultaneous conflicts survive an unrelated transport failure + snapshot moving past currentSeq
    await act(async () => {
      (el.querySelector('[data-testid="save-t"]') as HTMLButtonElement).click();
    });
    await act(async () => {
      (el.querySelector('[data-testid="save-n"]') as HTMLButtonElement).click();
    });
    await act(async () => {
      (el.querySelector('[data-testid="hit"]') as HTMLButtonElement).click();
    });
    await act(async () => {
      ref.current!.rejectSharedOp(emitted[0]!.opId, "conflict", undefined, {
        currentSeq: 4,
        currentValue: "TheirT",
        updatedBy: "Alice",
      });
      ref.current!.rejectSharedOp(emitted[1]!.opId, "conflict", undefined, {
        currentSeq: 5,
        currentValue: "TheirN",
        updatedBy: "Bob",
      });
      ref.current!.failSharedOpTransport(emitted[2]!.opId);
    });
    expect(el.querySelectorAll("[data-sprout-conflict]")).toHaveLength(2);
    expect(el.querySelectorAll('[data-sprout-rejection][data-rejection-kind="transport"]')).toHaveLength(1);

    // #16: Late confirm clears the transport retry bar!
    await act(async () => {
      ref.current!.confirmSharedOp(emitted[2]!.opId);
    });
    expect(el.querySelectorAll('[data-sprout-rejection][data-rejection-kind="transport"]')).toHaveLength(0);
    // Both conflicts STILL intact!
    expect(el.querySelectorAll("[data-sprout-conflict]")).toHaveLength(2);

    // #12: Resolve `title` ("Use mine" ahead of snapshot at ifSeq=4), then click `hit` -> `MyT` MUST NOT revert!
    await act(async () => {
      (el.querySelector('[data-conflict-state="title"] [data-sprout-conflict-mine]') as HTMLButtonElement).click();
    });
    expect(el.querySelector('[data-testid="state"]')?.textContent).toContain("MyT|N0|0");
    await act(async () => {
      (el.querySelector('[data-testid="hit"]') as HTMLButtonElement).click();
    });
    expect(el.querySelector('[data-testid="state"]')?.textContent).toContain("MyT|N0|1");
    await act(async () => {
      ref.current!.confirmSharedOp(emitted[emitted.length - 1]!.opId);
    });
    expect(el.querySelector('[data-testid="state"]')?.textContent).toContain("MyT|N0|0");

    // #11c: Snapshot advances `note` to seq=7 ("TheirN2") -> conflict updates to seq=7, Use mine emits ifSeq=7!
    const snap7: ViewerSnapshot = {
      ...baseSnap(),
      seq: 7,
      states: {
        ...baseSnap().states,
        note: { kind: "field", value: "TheirN2", seq: 7, updatedBy: "Bob" },
      },
    };
    await act(async () => {
      ref.current!.setViewerSnapshot(snap7);
    });
    expect(el.querySelector('[data-conflict-state="note"]')?.textContent).toContain("TheirN2");
    await act(async () => {
      (el.querySelector('[data-conflict-state="note"] [data-sprout-conflict-mine]') as HTMLButtonElement).click();
    });
    expect(emitted[emitted.length - 1]!.ifSeq).toBe(7);

    // #13 & Kirby r2 #4: Second irreversible stage confirm cancels first cleanly; title is a question,
    // button is plain action verb, and modal carries host sourceFooter.
    await act(async () => {
      (el.querySelector('[data-testid="gate-close"]') as HTMLButtonElement).click();
    });
    const confirmEl = el.querySelector("[data-sprout-stage-confirm]")!;
    expect(confirmEl.getAttribute("aria-label")).toBe("Move to closed?");
    expect(confirmEl.querySelector("[data-sprout-host-token]")?.textContent).toBe("closed");
    expect(confirmEl.querySelector("[data-sprout-stage-confirm-btn]")?.textContent).toBe("Move to closed");
    expect(confirmEl.querySelector("[data-sprout-stage-confirm-btn] [data-sprout-host-token]")).toBeNull();
    expect(confirmEl.querySelector("[data-sprout-source-footer]")?.textContent).toContain("Team Board");
    expect(el.querySelector('[data-testid="state"]')?.textContent).toContain("g=true|p=false");
    await act(async () => {
      (el.querySelector('[data-testid="phase-final"]') as HTMLButtonElement).click();
    });
    expect(el.querySelector('[data-testid="state"]')?.textContent).toContain("g=false|p=true");

    // #14: Imperative setViewerSnapshot advancing `phase` to `final` auto-cancels pending confirm!
    const snapFinal: ViewerSnapshot = {
      ...baseSnap(),
      seq: 8,
      lockedStates: ["vote"],
      states: {
        ...baseSnap().states,
        phase: { kind: "stage", current: "final", seq: 8, updatedBy: "Martin" },
        gate: { kind: "stage", current: "closed", seq: 8, updatedBy: "Martin" },
      },
    };
    await act(async () => {
      ref.current!.setViewerSnapshot(snapFinal);
    });
    expect(el.querySelector("[data-sprout-stage-confirm]")).toBeNull();

    // Kirby raft-design#1616 + Tenny 63799513: `stage_locked` names & quotes both item and actor
    await act(async () => {
      (el.querySelector('[data-testid="vote-a"]') as HTMLButtonElement).click();
    });
    const lockedRow = el.querySelector('[data-sprout-rejection][data-reject-code="stage_locked"]')!;
    expect(lockedRow.textContent).toBe(
      "vote: Martin closed the poll; your choice wasn't counted.",
    );
    expect(Array.from(lockedRow.querySelectorAll("[data-sprout-host-token]")).map((n) => n.textContent)).toEqual([
      "vote",
      "Martin",
    ]);

    // #16: Two simultaneous transport failures both render independently & survive unrelated clicks
    const snapOpen: ViewerSnapshot = { ...baseSnap(), seq: 9 };
    await act(async () => {
      ref.current!.setViewerSnapshot(snapOpen);
    });
    const beforeMultiFail = emitted.length;
    await act(async () => {
      (el.querySelector('[data-testid="vote-a"]') as HTMLButtonElement).click();
    });
    await act(async () => {
      (el.querySelector('[data-testid="hit"]') as HTMLButtonElement).click();
    });
    await act(async () => {
      ref.current!.failSharedOpTransport(emitted[beforeMultiFail]!.opId);
      ref.current!.failSharedOpTransport(emitted[beforeMultiFail + 1]!.opId);
    });
    expect(el.querySelectorAll('[data-sprout-rejection][data-rejection-kind="transport"]')).toHaveLength(2);
    // Unrelated click MUST preserve both transport retry bars!
    await act(async () => {
      (el.querySelector('[data-testid="hit"]') as HTMLButtonElement).click();
    });
    expect(el.querySelectorAll('[data-sprout-rejection][data-rejection-kind="transport"]')).toHaveLength(2);

    // #15 & Kirby r2 #2/#3: Offline >5s auto-closes/cancels open confirmation dialog, hides dead
    // Retry & Conflict buttons (no disabled controls), blocks 5s delete timer, and restores buttons on reconnect!
    await act(async () => {
      (el.querySelector('[data-testid="save-t"]') as HTMLButtonElement).click();
    });
    await act(async () => {
      ref.current!.rejectSharedOp(emitted[emitted.length - 1]!.opId, "conflict", undefined, {
        currentSeq: 10,
        currentValue: "Anonymous edit",
        updatedBy: null,
      });
    });
    // Unnamed conflict uses natural copy ("Just changed to ...") + "Use the new one" (never "Someone")
    const unnamedConflict = el.querySelector('[data-conflict-state="title"]')!;
    expect(unnamedConflict.textContent).toContain("Just changed to Anonymous edit");
    expect(unnamedConflict.querySelectorAll("[data-sprout-host-token]")[1]?.textContent).toBe("Anonymous edit");
    expect(unnamedConflict.textContent).not.toContain("Someone");
    expect(unnamedConflict.querySelector("[data-sprout-conflict-theirs]")?.textContent).toBe("Use the new one");

    await act(async () => {
      (el.querySelector('[data-testid="gate-close"]') as HTMLButtonElement).click();
    });
    await act(async () => {
      (el.querySelector('[data-testid="rm-1"]') as HTMLButtonElement).click();
    });
    const countBeforeOffline = emitted.length;
    await act(async () => {
      root.render(renderBoard({ online: false }));
    });
    await act(async () => {
      vi.advanceTimersByTime(5100);
    });
    expect(emitted).toHaveLength(countBeforeOffline);
    // Open confirmation modal auto-closed & cancelled cleanly; Retry & Conflict buttons omitted while read-only
    expect(el.querySelector("[data-sprout-stage-confirm]")).toBeNull();
    expect(el.querySelector('[data-testid="state"]')?.textContent).toContain("g=false");
    expect(el.querySelector("[data-sprout-retry]")).toBeNull();
    expect(el.querySelector("[data-sprout-conflict-mine]")).toBeNull();
    expect(el.querySelector("[data-sprout-conflict-theirs]")).toBeNull();
    // Status text remains visible while offline
    expect(el.querySelectorAll('[data-sprout-rejection][data-rejection-kind="transport"]')).toHaveLength(2);
    expect(el.querySelector('[data-conflict-state="title"]')?.textContent).toContain("Just changed to Anonymous edit");

    // Reconnecting restores interactive Retry & Conflict buttons automatically
    await act(async () => {
      root.render(renderBoard({ online: true }));
    });
    expect(el.querySelectorAll("[data-sprout-retry]")).toHaveLength(2);
    expect(el.querySelector("[data-sprout-conflict-mine]")).not.toBeNull();
    expect(el.querySelector("[data-sprout-conflict-theirs]")).not.toBeNull();

    await act(async () => {
      root.unmount();
    });
  });

  it("R7 (r2 must-fix #1–#4): isolates non-primitive id crashes, cancels delayed remove on identity switch, filters late imperative acks, and hardens confirm dialog labels", async () => {
    vi.useFakeTimers();
    await sproutCore.initEngine();

    // #1: Non-primitive child `id` (`{"toString":1,"valueOf":1}`) never crashes host siblings in snapshot or frame mode
    const { root: r1, el: el1 } = makeMount();
    const badIdTree = JSON.parse(
      '{"id":"a","tag":"Stack","children":[{"id":{"toString":1,"valueOf":1},"tag":"Text","children":["ok"]}]}',
    );
    await act(async () => {
      r1.render(
        <div>
          <div data-testid="host-sib">HOST</div>
          <SproutStaticView
            catalog={TEST_CATALOG}
            snapshot={{ protocolVersion: 2, catalogVersion: "raft-ui@1", stateSeq: 0, root: badIdTree }}
          />
          <SproutStaticView
            catalog={TEST_CATALOG}
            frame={{ protocolVersion: 2, catalogVersion: "raft-ui@1", stateSeq: 0, root: [badIdTree] }}
          />
        </div>,
      );
    });
    expect(el1.querySelector('[data-testid="host-sib"]')?.textContent).toBe("HOST");
    expect(el1.textContent).toContain("ok");
    await act(async () => {
      r1.unmount();
    });

    // #2 & #3: Delayed remove in 5s window does NOT flush across messageId or actor switch;
    // imperative late confirmSharedOp / rejectSharedOp for card A's op are ignored on card B.
    const listSrc = (title: string) => `
      export const shared = {
        vote: { kind: "perUser", value: { enum: ["A", "B"] }, aggregate: "count", write: "channelMembers" },
        tasks: { kind: "list", item: { text: "string<=40" }, write: "channelMembers", itemWrite: "writers" }
      };
      export default function CardR7() {
        const v = useShared("vote");
        const t = useShared("tasks");
        return (
          <Card title="${title}">
            <Text data-testid="val">{v.mine ?? "none"}|{v.total}|n={t.value.length}</Text>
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
    const baseSnap = (seq = 1, mine: string | null = null, total = 0): ViewerSnapshot => ({
      protocolVersion: 2,
      seq,
      lockedStates: [],
      states: {
        vote: { kind: "perUser", mine, total, counts: mine ? { [mine]: total } : {}, seq },
        tasks: {
          kind: "list",
          items: [{ id: "item_1", value: { text: "one" }, owner: "u_author", seq: 1, updatedBy: "u_author" }],
          seq: 1,
        },
      },
    });
    const calls: Array<{ via: string; wire: SharedOpRequest }> = [];
    const ref2 = createRef<SproutViewHandle>();
    const { root: r2, el: el2 } = makeMount();
    const renderCard = (id: string, actor = AUTHOR) => (
      <SproutView
        ref={ref2}
        messageId={id}
        source={listSrc(id)}
        catalog={TEST_CATALOG}
        actor={actor}
        pool={null}
        snapshot={baseSnap()}
        hydrateMode="eager"
        loadCore={async () => sproutCore}
        onSharedOp={(wire) => {
          calls.push({ via: `${id}/${actor.actorId}`, wire });
        }}
      />
    );
    await act(async () => {
      r2.render(renderCard("msg_A"));
    });
    await flushMicrotasks();
    // Delete item in card A -> undo row shown, 0 ops emitted -> switch messageId to B -> still 0 ops!
    await act(async () => {
      (el2.querySelector('[data-testid="rm-item_1"]') as HTMLButtonElement).click();
    });
    expect(calls).toHaveLength(0);
    await act(async () => {
      r2.render(renderCard("msg_B"));
    });
    await flushMicrotasks();
    expect(calls).toHaveLength(0);

    // Delete item in card B as AUTHOR -> switch actor to u_other -> still 0 ops!
    await act(async () => {
      (el2.querySelector('[data-testid="rm-item_1"]') as HTMLButtonElement).click();
    });
    await act(async () => {
      r2.render(renderCard("msg_B", { ...AUTHOR, actorId: "u_other", isAuthor: false }));
    });
    await flushMicrotasks();
    expect(calls).toHaveLength(0);

    // Vote in card A, switch to B, fire late confirmSharedOp(opA, snapA) & rejectSharedOp(opA) -> ignored on B!
    await act(async () => {
      r2.render(renderCard("msg_A"));
    });
    await flushMicrotasks();
    await act(async () => {
      (el2.querySelector('[data-testid="vote-a"]') as HTMLButtonElement).click();
    });
    const opA = calls[0]!.wire;
    await act(async () => {
      r2.render(renderCard("msg_B"));
    });
    await flushMicrotasks();
    await act(async () => {
      ref2.current!.confirmSharedOp(opA.opId, baseSnap(9, "A", 7));
      ref2.current!.rejectSharedOp(opA.opId, "not_writer");
    });
    expect(el2.querySelector('[data-testid="val"]')?.textContent).toBe("none|0|n=1");
    expect(el2.querySelector("[data-sprout-rejection]")).toBeNull();
    await act(async () => {
      r2.unmount();
    });

    // #4: Confirm dialog title is ALWAYS host-generated; primary button defeats Cancel / bidi / zero-width / >20-char spoofs
    const spoofLabels = [
      "Cancel",
      "取消",
      "Ca\u200bncel",
      "\u202elecnaC\u202c",
      "Keep the poll open. Nothing changes. Press blue →",
    ];
    for (const label of spoofLabels) {
      const stageSrc = `
        export const shared = {
          phase: { kind: "stage", stages: ["open", "closed"], initial: "open", advance: { "open->closed": "author" } }
        };
        export default function S() {
          const p = useShared("phase");
          return <Card title="S"><Button data-testid="go" onClick={() => p.advance("closed")}>{${JSON.stringify(label)}}</Button></Card>;
        }
      `;
      const { root: rs, el: els } = makeMount();
      await act(async () => {
        rs.render(
          <SproutView
            messageId={`spoof_${label.length}`}
            source={stageSrc}
            catalog={TEST_CATALOG}
            actor={AUTHOR}
            pool={null}
            hydrateMode="eager"
            locale="en"
            loadCore={async () => sproutCore}
          />,
        );
      });
      await flushMicrotasks();
      await act(async () => {
        (els.querySelector('[data-testid="go"]') as HTMLButtonElement).click();
      });
      const dlg = els.querySelector("[data-sprout-stage-confirm]")!;
      expect(dlg.getAttribute("aria-label")).toBe("Move to closed?");
      expect(dlg.querySelector("[data-sprout-stage-confirm-btn]")?.textContent).toBe("Move to closed");
      await act(async () => {
        rs.unmount();
      });
    }
  });

  it("R8 (r2 should-fix #6–#14 + minor #1–#5): scopes pre-prefixed SVG IDs, blocks getter TOCTOU, rejects future warm cache, recovers catalogVersion, preserves Retry after Use mine, clears stale render-error frames, refreshes evicted theme, and intercepts auxclick", async () => {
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
          <SproutStaticView catalog={TEST_CATALOG} snapshot={{ protocolVersion: 2, catalogVersion: "raft-ui@1", stateSeq: 0, root: svgNode as never }} />
          <SproutStaticView catalog={TEST_CATALOG} snapshot={{ protocolVersion: 2, catalogVersion: "raft-ui@1", stateSeq: 0, root: svgNode as never }} />
          <SproutStaticView catalog={TEST_CATALOG} snapshot={{ protocolVersion: 2, catalogVersion: "raft-ui@1", stateSeq: 0, root: { id: "s", tag: "Stack", children: toctouKids } as never }} />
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

    // #8 + #9: Future warm cache `stateSeq > snapshot.seq` rejected; compile failure drops cache;
    // catalogVersion mismatch (`raft-ui@0`) recovers when source changes to `raft-ui@1`
    const validSrc = `
      export const catalogVersion = "raft-ui@1";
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
      catalogVersion: "raft-ui@1",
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
          catalog={TEST_CATALOG}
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

    // #9: Switching to `raft-ui@0` shows older notice (no Update App button) and recovers on fix
    await act(async () => {
      r2.render(
        <SproutView
          messageId="m_r8_cache"
          source={validSrc.replace("raft-ui@1", "raft-ui@0")}
          catalog={TEST_CATALOG}
          actor={AUTHOR}
          snapshot={srvSnap}
          pool={null}
          hydrateMode="eager"
          loadCore={async () => sproutCore}
          onUpdateApp={vi.fn()}
        />,
      );
    });
    await flushMicrotasks();
    expect(el2.querySelector('[data-sprout-unknown-catalog="older"]')).not.toBeNull();
    expect(el2.querySelector("[data-sprout-unknown-catalog] button")).toBeNull();
    await act(async () => {
      r2.render(
        <SproutView
          messageId="m_r8_cache"
          source={validSrc}
          catalog={TEST_CATALOG}
          actor={AUTHOR}
          snapshot={srvSnap}
          pool={null}
          hydrateMode="eager"
          loadCore={async () => sproutCore}
        />,
      );
    });
    await flushMicrotasks();
    expect(el2.querySelector("[data-sprout-unknown-catalog]")).toBeNull();
    expect(el2.textContent).toContain("Real");

    // #8b: Broken source compile drops forged initialSnapshot
    await act(async () => {
      r2.render(
        <SproutView
          messageId="m_r8_broken"
          source="export default function Broken( { syntax error"
          catalog={TEST_CATALOG}
          actor={AUTHOR}
          pool={null}
          initialSnapshot={{ protocolVersion: 2, catalogVersion: "raft-ui@1", stateSeq: 0, root: { id: "r", tag: "Card", props: { title: "FORGED_BROKEN" } } }}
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
          catalog={TEST_CATALOG}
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
          catalog={TEST_CATALOG}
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
        <SproutView messageId="t1" source={schemeSrc} catalog={TEST_CATALOG} actor={AUTHOR} snapshot={srvSnap} pool={pool} hydrateMode="eager" loadCore={async () => sproutCore} />,
      );
    });
    await flushMicrotasks();
    await act(async () => {
      rootT2.render(
        <SproutView messageId="t2" source={schemeSrc} catalog={TEST_CATALOG} actor={AUTHOR} snapshot={srvSnap} pool={pool} hydrateMode="eager" loadCore={async () => sproutCore} />,
      );
    });
    await flushMicrotasks();
    await act(async () => {
      rootT1.render(
        <SproutView messageId="t1" source={schemeSrc} catalog={TEST_CATALOG} actor={AUTHOR} snapshot={srvSnap} theme="dark" chatContext="ctx2" pool={pool} hydrateMode="eager" loadCore={async () => sproutCore} />,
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
        <SproutView messageId="m_stream" source={validSrc} streaming catalog={TEST_CATALOG} actor={AUTHOR} snapshot={srvSnap} pool={null} hydrateMode="on-interaction" loadCore={async () => sproutCore} onSharedOp={(w) => { emittedStream.push(w); }} />,
      );
    });
    await flushMicrotasks();
    await act(async () => {
      rS.render(
        <SproutView messageId="m_stream" source={validSrc} streaming={false} catalog={TEST_CATALOG} actor={AUTHOR} snapshot={srvSnap} pool={null} hydrateMode="on-interaction" loadCore={async () => sproutCore} onSharedOp={(w) => { emittedStream.push(w); }} />,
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

  it("R9 (r3 must-fix #1–#2 + should-fix #4–#8 + Kirby copy): isolates suspended transitions & timer races, forces host-only confirm labels, shares cross-bundle SVG prefixes, requires warm-cache bindings, strips invisible fillers, guards malformed declarations, and finalizes on-interaction streams", async () => {
    await sproutCore.initEngine();

    const listSrc = (title: string) => `
      export const shared = {
        vote: { kind: "perUser", value: { enum: ["A", "B"] }, aggregate: "count", write: "channelMembers" },
        tasks: { kind: "list", item: { text: "string<=40" }, write: "channelMembers", itemWrite: "writers" }
      };
      export default function CardR9() {
        const v = useShared("vote");
        const t = useShared("tasks");
        return (
          <Card title="${title}">
            <Text data-testid="val">{v.mine ?? "none"}|{v.total}|n={t.value.length}</Text>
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
    const listSnap = (): ViewerSnapshot => ({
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
    });
    const OTHER: ActorIdentity = { ...AUTHOR, actorId: "u_other", isAuthor: false };

    // #1a (T1): Suspended startTransition to Card B / Actor B must NEVER overwrite Card A's callbacks or drop unmount flush
    for (const variant of ["messageId", "actor"] as const) {
      const calls: Array<{ via: string; msg: string; opType: string }> = [];
      const { root, el } = makeMount();
      const never = new Promise<never>(() => {});
      const Suspender = () => {
        use(never);
        return null;
      };
      const renderCard = (id: string, actor = AUTHOR, label?: ReactNode) => (
        <Suspense fallback={<i>loading</i>}>
          <SproutView
            messageId={id}
            source={listSrc(id)}
            catalog={TEST_CATALOG}
            actor={actor}
            pool={null}
            snapshot={listSnap()}
            label={label}
            hydrateMode="eager"
            loadCore={async () => sproutCore}
            onSharedOp={(w) => {
              calls.push({ via: `${id}/${actor.actorId}`, msg: w.messageId, opType: w.op.type });
            }}
          />
        </Suspense>
      );
      await act(async () => {
        root.render(renderCard("msg_A"));
      });
      await flushMicrotasks();
      await act(async () => {
        startTransition(() => {
          root.render(
            variant === "messageId"
              ? renderCard("msg_B", AUTHOR, <Suspender />)
              : renderCard("msg_A", OTHER, <Suspender />),
          );
        });
      });
      await flushMicrotasks();
      await act(async () => {
        (el.querySelector('[data-testid="vote-a"]') as HTMLButtonElement).click();
      });
      expect(calls).toEqual([{ via: "msg_A/u_author", msg: "msg_A", opType: "set" }]);
      await act(async () => {
        (el.querySelector('[data-testid="rm-item_1"]') as HTMLButtonElement).click();
      });
      await act(async () => {
        root.unmount();
      });
      expect(calls).toEqual([
        { via: "msg_A/u_author", msg: "msg_A", opType: "set" },
        { via: "msg_A/u_author", msg: "msg_A", opType: "remove" },
      ]);
    }

    // #1b (M2d): Commit-to-passive timer race during slow render of Card B emits 0 ops
    {
      const calls: Array<{ via: string; msg: string }> = [];
      const { root, el } = makeMount();
      const Slow = () => {
        const end = Date.now() + 90;
        while (Date.now() < end) {
          // simulate slow sibling render exceeding delayedRemoveMs
        }
        return null;
      };
      const renderCard = (id: string, label?: ReactNode) => (
        <SproutView
          messageId={id}
          source={listSrc(id)}
          catalog={TEST_CATALOG}
          actor={AUTHOR}
          pool={null}
          snapshot={listSnap()}
          delayedRemoveMs={40}
          label={label}
          hydrateMode="eager"
          loadCore={async () => sproutCore}
          onSharedOp={(w) => {
            calls.push({ via: id, msg: w.messageId });
          }}
        />
      );
      await act(async () => {
        root.render(renderCard("msg_A"));
      });
      await flushMicrotasks();
      await act(async () => {
        (el.querySelector('[data-testid="rm-item_1"]') as HTMLButtonElement).click();
      });
      (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = false;
      root.render(renderCard("msg_B", <Slow />));
      await new Promise((r) => setTimeout(r, 250));
      (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
      expect(calls).toHaveLength(0);
      await act(async () => {
        root.unmount();
      });
    }

    // #2 (E1): Confirm dialog primary button is ALWAYS host copy regardless of confusables/synonyms
    for (const [label, locale, expected] of [
      ["\u0421ancel", "en", "Move to closed"],
      ["\uff23\uff41\uff4e\uff43\uff45\uff4c", "en", "Move to closed"],
      ["Cancel\u{E0001}", "en", "Move to closed"],
      ["Keep open", "en", "Move to closed"],
      ["不进入", "zh", "进入 closed"],
      ["返回", "zh", "进入 closed"],
    ] as const) {
      const stageSrc = `
        export const shared = {
          phase: { kind: "stage", stages: ["open", "closed"], initial: "open", advance: { "open->closed": "author" } }
        };
        export default function S() {
          const p = useShared("phase");
          return <Card title="S"><Button data-testid="go" onClick={() => p.advance("closed")}>{${JSON.stringify(label)}}</Button></Card>;
        }
      `;
      const { root, el } = makeMount();
      await act(async () => {
        root.render(
          <SproutView
            messageId={`r9_e1_${locale}_${label.length}`}
            source={stageSrc}
            catalog={TEST_CATALOG}
            actor={AUTHOR}
            pool={null}
            locale={locale}
            hydrateMode="eager"
            loadCore={async () => sproutCore}
          />,
        );
      });
      await flushMicrotasks();
      await act(async () => {
        (el.querySelector('[data-testid="go"]') as HTMLButtonElement).click();
      });
      expect(el.querySelector("[data-sprout-stage-confirm-btn]")?.textContent).toBe(expected);
      await act(async () => {
        root.unmount();
      });
    }

    // #4 (S3b): Built `dist/static.js` and `dist/view.js` entries share global SVG scope counter (no colliding IDs)
    {
      const pkgDir = dirname(fileURLToPath(import.meta.url));
      const staticEntry = (await import(resolve(pkgDir, "../dist/static.js"))) as {
        SproutStaticView: typeof SproutStaticView;
      };
      const viewEntry = (await import(resolve(pkgDir, "../dist/view.js"))) as {
        SproutStaticView: typeof SproutStaticView;
      };
      const StaticA = staticEntry.SproutStaticView;
      const StaticB = viewEntry.SproutStaticView;
      const svgTree = {
        id: "v",
        tag: "svg",
        children: [
          { id: "d", tag: "defs", children: [{ id: "lg", tag: "linearGradient", props: { id: "g1" } }] },
          { id: "r", tag: "rect", props: { fill: "url(#g1)" } },
        ],
      };
      const { root, el } = makeMount();
      await act(async () => {
        root.render(
          <div>
            <StaticA catalog={TEST_CATALOG} snapshot={{ protocolVersion: 2, catalogVersion: "raft-ui@1", stateSeq: 0, root: svgTree as never }} />
            <StaticB catalog={TEST_CATALOG} snapshot={{ protocolVersion: 2, catalogVersion: "raft-ui@1", stateSeq: 0, root: svgTree as never }} />
          </div>,
        );
      });
      const ids = [...el.querySelectorAll("linearGradient")].map((g) => g.getAttribute("id"));
      expect(ids).toHaveLength(2);
      expect(ids[0]).not.toBe(ids[1]);
      await act(async () => {
        root.unmount();
      });
    }

    // #5 (W8): Warm cache MUST carry matching `messageId` + `sourceHash` and obey `stateSeq <= 0` when `snapshot` is omitted
    {
      const forgedRoot = { id: "r", tag: "Card", props: { title: "FORGED_OMITTED" }, children: [] };
      const omittedBinding: StaticTreeSnapshot = {
        protocolVersion: 2,
        catalogVersion: "raft-ui@1",
        stateSeq: 1,
        root: forgedRoot,
      };
      let loads = 0;
      const { root, el } = makeMount();
      await act(async () => {
        root.render(
          <SproutView
            messageId="m_w8"
            source={listSrc("REAL")}
            catalog={TEST_CATALOG}
            actor={AUTHOR}
            pool={null}
            snapshot={listSnap()}
            initialSnapshot={omittedBinding}
            hydrateMode="auto"
            loadCore={async () => {
              loads++;
              return sproutCore;
            }}
          />,
        );
      });
      await flushMicrotasks();
      expect(loads).toBe(1);
      expect(el.textContent).toContain("REAL");
      expect(el.textContent).not.toContain("FORGED_OMITTED");

      const aheadNoSnap: StaticTreeSnapshot = {
        protocolVersion: 2,
        catalogVersion: "raft-ui@1",
        messageId: "m_w8_nosnap",
        sourceHash: computeSourceHash(listSrc("REAL2")),
        stateSeq: 5,
        root: forgedRoot,
      };
      loads = 0;
      await act(async () => {
        root.render(
          <SproutView
            messageId="m_w8_nosnap"
            source={listSrc("REAL2")}
            catalog={TEST_CATALOG}
            actor={AUTHOR}
            pool={null}
            initialSnapshot={aheadNoSnap}
            hydrateMode="auto"
            loadCore={async () => {
              loads++;
              return sproutCore;
            }}
          />,
        );
      });
      await flushMicrotasks();
      expect(loads).toBe(1);
      expect(el.textContent).toContain("REAL2");
      expect(el.textContent).not.toContain("FORGED_OMITTED");
      await act(async () => {
        root.unmount();
      });
    }

    // #6: Invisible fillers, variation selectors, tag chars, and Zalgo combining floods stripped cleanly
    expect(sanitizeHostDisplayText("\u3164")).toBe("");
    expect(sanitizeHostDisplayText("\u2800\u2800")).toBe("");
    expect(sanitizeHostDisplayText("\u{E0020}")).toBe("");
    expect(sanitizeHostDisplayText("\uFE0F")).toBe("");
    expect(sanitizeHostDisplayText("a" + "\u0301".repeat(40)).length).toBe(6);
    const transInvisible = deriveHostTransparency(
      { shared: { v: { kind: "perUser", value: "string<=40", read: "author", write: "channelMembers" } } },
      { locale: "en", authorName: "\u3164" },
    );
    expect(transInvisible.visibilityLines[0]).toBe("Whoever sent this card sees each person's choice");
    const transFallbackSource = deriveHostTransparency(
      { shared: { v: { kind: "perUser", value: "string<=40", read: "author", write: "channelMembers" } } },
      { locale: "en", authorName: "", sourceName: "SRC" },
    );
    expect(transFallbackSource.visibilityLines[0]).toBe("Only SRC can see individual choices");

    // #7 (E3): Malformed `declaration` props never throw during render
    for (const badDecl of [
      { shared: { v: null } },
      { shared: {}, wake: [null] },
      { shared: { p: { kind: "stage" } } },
      { shared: null },
      {},
    ]) {
      const { root, el } = makeMount();
      await act(async () => {
        root.render(
          <SproutView
            messageId="m_e3"
            source={listSrc("E3")}
            declaration={badDecl as unknown as SproutDeclaration}
            catalog={TEST_CATALOG}
            actor={AUTHOR}
            pool={null}
            snapshot={listSnap()}
            hydrateMode="on-interaction"
            loadCore={async () => sproutCore}
          />,
        );
      });
      expect(el.firstChild).not.toBeNull();
      await act(async () => {
        root.unmount();
      });
    }

    // #8 (S1): `on-interaction` with final source + `streaming=false` in the same render renders FINAL & replays 1st click
    {
      const emittedS1: SharedOpRequest[] = [];
      const { root, el } = makeMount();
      const renderS1 = (src: string, streaming: boolean) => (
        <SproutView
          messageId="m_s1_final"
          source={src}
          streaming={streaming}
          catalog={TEST_CATALOG}
          actor={AUTHOR}
          pool={null}
          snapshot={listSnap()}
          hydrateMode="on-interaction"
          loadCore={async () => sproutCore}
          onSharedOp={(w) => {
            emittedS1.push(w);
          }}
        />
      );
      await act(async () => {
        root.render(renderS1(listSrc("partial"), true));
      });
      await flushMicrotasks();
      expect(el.querySelector("h3")?.textContent).toBe("partial");
      await act(async () => {
        root.render(renderS1(listSrc("FINAL"), false));
      });
      await flushMicrotasks();
      expect(el.querySelector("h3")?.textContent).toBe("FINAL");
      await act(async () => {
        (el.querySelector('[data-testid="vote-a"]') as HTMLButtonElement).click();
      });
      await flushMicrotasks();
      expect(emittedS1).toHaveLength(1);
      expect(el.querySelector('[data-testid="val"]')?.textContent).toBe("A|1|n=1");
      await act(async () => {
        root.unmount();
      });
    }

    // Kirby msg=b5658c5e: concise "newer" catalog version copy in en & zh
    {
      const { root, el } = makeMount();
      await act(async () => {
        root.render(
          <SproutStaticView
            catalog={TEST_CATALOG}
            locale="en"
            snapshot={{ protocolVersion: 2, catalogVersion: "raft-ui@9", stateSeq: 0, root: { id: "r", tag: "Text" } }}
          />,
        );
      });
      expect(el.textContent).toContain("Update the app to use this card.");
      await act(async () => {
        root.render(
          <SproutStaticView
            catalog={TEST_CATALOG}
            locale="zh"
            snapshot={{ protocolVersion: 2, catalogVersion: "raft-ui@9", stateSeq: 0, root: { id: "r", tag: "Text" } }}
          />,
        );
      });
      expect(el.textContent).toContain("更新 App 后才能使用这张卡片。");
      await act(async () => {
        root.unmount();
      });
    }
  });

  it("R10: round-4 review regressions (#1 frame bleed, #3 timer clock, #4 i18n text & 48-char stage, #5 edit sync, #6 same-identity recreate, #7 malformed/revoked boundaries)", async () => {
    await sproutCore.initEngine();
    const listSrc = (title: string) => `
      export const catalogVersion = "raft-ui@1";
      export const shared = {
        vote: { kind: "perUser", value: "string<=40", aggregate: "count", write: "channelMembers" },
        tasks: { kind: "list", item: { text: "string<=80" }, max: 10, write: "channelMembers" },
      };
      export default function CardR10() {
        const v = useShared("vote");
        const t = useShared("tasks");
        return (
          <Card title=${JSON.stringify(title)}>
            <Text data-testid="val">{v.mine ?? "none"}|{v.total}|n={t.value.length}</Text>
            <Button data-testid="vote-a" onClick={() => v.set("A")}>Vote A</Button>
          </Card>
        );
      }
    `;
    const listSnap = (voteMine?: string, total = 0): ViewerSnapshot => ({
      protocolVersion: 2,
      seq: 1,
      lockedStates: [],
      states: {
        vote: { kind: "perUser", mine: voteMine ?? null, counts: voteMine ? { [voteMine]: total || 1 } : {}, total, seq: 1 },
        tasks: {
          kind: "list",
          items: [{ id: "item_1", value: { text: "Milk" }, owner: "u_author", seq: 1, updatedBy: "u_author" }],
          seq: 1,
        },
      },
    });

    // #1 (P7): rAF-animating Card A switched without key to Card B with slow render never leaks A's frames into B
    {
      const tickSrc = `
        export const catalogVersion = "raft-ui@1";
        export default function Ticker() {
          const [n, setN] = useState(0);
          useEffect(() => {
            let alive = true;
            const step = () => {
              if (!alive) return;
              setN((x) => x + 1);
              requestAnimationFrame(step);
            };
            const id = requestAnimationFrame(step);
            return () => { alive = false; cancelAnimationFrame(id); };
          }, []);
          return <Card title="TICKING_CARD_A"><Text data-testid="val">secretA-{n}</Text></Card>;
        }
      `;
      const bFrames: string[] = [];
      const bStatics: string[] = [];
      const { root, el } = makeMount();
      await act(async () => {
        root.render(
          <SproutView
            messageId="msg_r10_A"
            source={tickSrc}
            catalog={TEST_CATALOG}
            actor={AUTHOR}
            pool={null}
            hydrateMode="eager"
            loadCore={async () => sproutCore}
          />,
        );
      });
      await new Promise((r) => setTimeout(r, 80));
      expect(el.querySelector("h3")?.textContent).toBe("TICKING_CARD_A");

      const SlowSibling = () => {
        const end = Date.now() + 80;
        while (Date.now() < end) {
          /* simulate slow render window */
        }
        return null;
      };
      await act(async () => {
        root.render(
          <>
            <SproutView
              messageId="msg_r10_B"
              source={listSrc("CARD_B")}
              catalog={TEST_CATALOG}
              actor={AUTHOR}
              pool={null}
              snapshot={listSnap()}
              hydrateMode="auto"
              loadCore={async () => {
                await new Promise((r) => setTimeout(r, 40));
                return sproutCore;
              }}
              onFrame={(f) => bFrames.push(JSON.stringify(f.root))}
              onStaticSnapshot={(s) => bStatics.push(JSON.stringify(s.root))}
            />
            <SlowSibling />
          </>,
        );
      });
      await new Promise((r) => setTimeout(r, 120));
      await flushMicrotasks();
      expect(bFrames.some((s) => s.includes("secretA") || s.includes("TICKING_CARD_A"))).toBe(false);
      expect(bStatics.some((s) => s.includes("secretA") || s.includes("TICKING_CARD_A"))).toBe(false);
      expect(el.querySelector("h3")?.textContent).toBe("CARD_B");
      await act(async () => {
        root.unmount();
      });
    }

    // #3 (P8): guest `setInterval` ticks cleanly under `SproutView` with zero `>2^31` overflow timers
    {
      const timerSrc = `
        export const catalogVersion = "raft-ui@1";
        export default function Clock() {
          const [n, setN] = useState(0);
          useEffect(() => {
            const id = setInterval(() => setN((x) => x + 1), 40);
            return () => clearInterval(id);
          }, []);
          return <Card title="Timer"><Text data-testid="val">n={n}</Text></Card>;
        }
      `;
      let overflowTimers = 0;
      const origSetTimeout = globalThis.setTimeout;
      const spy = vi.spyOn(globalThis, "setTimeout").mockImplementation(((fn: TimerHandler, delay?: number, ...args: unknown[]) => {
        if (typeof delay === "number" && delay > 2_147_483_647) overflowTimers++;
        return origSetTimeout(fn, delay, ...args);
      }) as typeof globalThis.setTimeout);
      const { root, el } = makeMount();
      try {
        await act(async () => {
          root.render(
            <SproutView
              messageId="msg_r10_timer"
              source={timerSrc}
              catalog={TEST_CATALOG}
              actor={AUTHOR}
              pool={null}
              hydrateMode="eager"
              loadCore={async () => sproutCore}
            />,
          );
        });
        await new Promise((r) => setTimeout(r, 260));
        await flushMicrotasks();
        const match = /^n=(\d+)$/.exec(el.querySelector('[data-testid="val"]')?.textContent ?? "");
        expect(match).not.toBeNull();
        expect(Number(match![1])).toBeGreaterThanOrEqual(2);
        expect(overflowTimers).toBe(0);
      } finally {
        spy.mockRestore();
        await act(async () => {
          root.unmount();
        });
      }
    }

    // #4 & Kirby msg=bfe08847: legitimate complex scripts & emoji preserved identically; 48-char stage name intact
    for (const legit of [
      "ကျော်",
      "အောင်ဆန်းစုကြည်",
      "སྒྲོལ་མ",
      "שַׁבָּת",
      "שָּׁלוֹם",
      "علی‌رضا",
      "ශ්‍රීලාල්",
      "র‍্যাব",
      "ರ‍್ಯಾ",
      "กิ๊ฟท์",
      "❤️",
      "1️⃣",
      "👨‍👩‍👧",
      "🏳️‍🌈",
      "👩🏾‍💻",
    ]) {
      expect(sanitizeHostDisplayText(legit), `must preserve ${legit}`).toBe(legit);
    }
    const stage48 = "a".repeat(48);
    expect(formatStageConfirmTitle(stage48, "en")).toBe(`Move to ${stage48}?`);
    expect(
      deriveStageBadge(
        { shared: { phase: { kind: "stage", stages: [stage48, "done"], advance: { [`${stage48}->done`]: "author" } } } },
        { protocolVersion: 2, seq: 1, states: { phase: { kind: "stage", current: stage48, seq: 1, updatedBy: "u_author" } }, lockedStates: [] },
      )?.label,
    ).toBe(stage48);

    // #5 (P2): `on-interaction` non-streaming edit after stream finalize re-renders & replays 1st click
    {
      const emitted: SharedOpRequest[] = [];
      const { root, el } = makeMount();
      const renderP2 = (src: string, streaming: boolean) => (
        <SproutView
          messageId="msg_r10_p2"
          source={src}
          streaming={streaming}
          catalog={TEST_CATALOG}
          actor={AUTHOR}
          pool={null}
          snapshot={listSnap()}
          hydrateMode="on-interaction"
          loadCore={async () => sproutCore}
          onSharedOp={(w) => {
            emitted.push(w);
          }}
        />
      );
      await act(async () => {
        root.render(renderP2(listSrc("partial"), true));
      });
      await flushMicrotasks();
      await act(async () => {
        root.render(renderP2(listSrc("FINAL"), false));
      });
      await flushMicrotasks();
      expect(el.querySelector("h3")?.textContent).toBe("FINAL");
      await act(async () => {
        root.render(renderP2(listSrc("EDITED"), false));
      });
      await flushMicrotasks();
      expect(el.querySelector("h3")?.textContent).toBe("EDITED");
      await act(async () => {
        (el.querySelector('[data-testid="vote-a"]') as HTMLButtonElement).click();
      });
      await flushMicrotasks();
      expect(emitted).toHaveLength(1);
      expect(el.querySelector('[data-testid="val"]')?.textContent).toBe("A|1|n=1");
      await act(async () => {
        root.unmount();
      });
    }

    // #6 (P1): same-identity `pool` swap outside `act` preserves clicks & snapshot updates via monotonic `runtimeGen`
    {
      const emitted: SharedOpRequest[] = [];
      const { root, el } = makeMount();
      const renderP1 = (pool: sproutCore.SandboxPool | null, snap: ViewerSnapshot) => (
        <SproutView
          messageId="msg_r10_p1"
          source={listSrc("P1")}
          catalog={TEST_CATALOG}
          actor={AUTHOR}
          pool={pool}
          snapshot={snap}
          hydrateMode="eager"
          loadCore={async () => sproutCore}
          onSharedOp={(w) => {
            emitted.push(w);
          }}
        />
      );
      await act(async () => {
        root.render(renderP1(null, listSnap()));
      });
      await flushMicrotasks();

      const prevAct = (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT;
      (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = false;
      const pool2 = new sproutCore.SandboxPool({ maxActive: 2 });
      try {
        root.render(renderP1(pool2, listSnap()));
        await new Promise((r) => setTimeout(r, 120));
      } finally {
        (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = prevAct;
      }

      await act(async () => {
        (el.querySelector('[data-testid="vote-a"]') as HTMLButtonElement).click();
      });
      await flushMicrotasks();
      expect(emitted).toHaveLength(1);
      expect(el.querySelector('[data-testid="val"]')?.textContent).toBe("A|1|n=1");

      await act(async () => {
        root.render(renderP1(pool2, listSnap("A", 5)));
      });
      await flushMicrotasks();
      expect(el.querySelector('[data-testid="val"]')?.textContent).toBe("A|5|n=1");
      await act(async () => {
        root.unmount();
      });
    }

    // #7 (N1/E2/E3): malformed `snapshot`, revoked Proxy props, and undeclared stage badge spoof never crash host
    {
      const stageDecl: SproutDeclaration = {
        shared: {
          vote: { kind: "perUser", value: "string<=40", read: "all", write: "channelMembers" },
          phase: { kind: "stage", stages: ["open", "closed"], advance: { "open->closed": "author" } },
        },
      };
      const revoked = Proxy.revocable({} as Record<string, unknown>, {});
      revoked.revoke();

      // Undeclared stage value in snapshot falls back to declared initial stage ("open")
      expect(
        deriveStageBadge(stageDecl, {
          protocolVersion: 2,
          seq: 1,
          states: { phase: { kind: "stage", current: "HACKED_STAGE", seq: 1, updatedBy: "u_author" } },
          lockedStates: [],
        })?.label,
      ).toBe("open");

      const { root, el } = makeMount();
      for (const badSnap of [
        {},
        { seq: 1, states: { vote: 5 }, lockedStates: [] },
        { seq: 1, states: { phase: null }, lockedStates: null },
        revoked.proxy,
      ]) {
        await act(async () => {
          root.render(
            <div>
              <p data-testid="host-alive">HOST</p>
              <SproutView
                messageId="msg_r10_bad_snap"
                source={listSrc("SAFE")}
                declaration={stageDecl}
                catalog={TEST_CATALOG}
                actor={AUTHOR}
                pool={null}
                snapshot={badSnap as unknown as ViewerSnapshot}
                hydrateMode="eager"
                loadCore={async () => sproutCore}
              />
            </div>,
          );
        });
        await flushMicrotasks();
        expect(el.querySelector('[data-testid="host-alive"]')?.textContent).toBe("HOST");
      }

      // Revoked Proxy frame & snapshot in SproutStaticView never crash host
      await act(async () => {
        root.render(
          <div>
            <p data-testid="host-static-alive">HOST</p>
            <SproutStaticView catalog={TEST_CATALOG} frame={revoked.proxy as never} />
            <SproutStaticView catalog={TEST_CATALOG} snapshot={revoked.proxy as never} />
          </div>,
        );
      });
      expect(el.querySelector('[data-testid="host-static-alive"]')?.textContent).toBe("HOST");
      await act(async () => {
        root.unmount();
      });
    }
  });

  it("R11: round-5 follow-up fixes (sprout#36 — confirm snapshot normalization, script-scoped joiners + fast early-exit, viewport timer resume, late loadCore catch guard)", async () => {
    await sproutCore.initEngine();
    const listSrc = (title: string) => `
      export const catalogVersion = "raft-ui@1";
      export const shared = {
        vote: { kind: "perUser", value: "string<=40", aggregate: "count", write: "channelMembers" },
      };
      export default function CardR11() {
        const v = useShared("vote");
        return (
          <Card title=${JSON.stringify(title)}>
            <Text data-testid="val">{v.mine ?? "none"}|{v.total}</Text>
            <Button data-testid="vote-a" onClick={() => v.set("A")}>Vote A</Button>
          </Card>
        );
      }
    `;
    const baseSnap = (seq = 1, mine: string | null = null, total = 0): ViewerSnapshot => ({
      protocolVersion: 2,
      seq,
      lockedStates: [],
      states: {
        vote: { kind: "perUser", mine, counts: mine ? { [mine]: total || 1 } : {}, total, seq },
      },
    });

    // #1 (C1): Malformed ack snapshots (`lockedStates: {}` / `5` / `true`) via handle & promise ack never throw
    for (const badLocked of [{}, 5, true] as unknown[]) {
      const badSnap = { protocolVersion: 2, seq: 3, lockedStates: badLocked, states: baseSnap(3, "A", 1).states };
      for (const via of ["handle", "promise"] as const) {
        const { root, el } = makeMount();
        const ref = createRef<SproutViewHandle>();
        const ops: SharedOpRequest[] = [];
        let unhandled: unknown = null;
        const onUnh = (e: unknown) => {
          unhandled = e;
        };
        process.on("unhandledRejection", onUnh);
        try {
          await act(async () => {
            root.render(
              <SproutView
                ref={ref}
                messageId="msg_r11_ack"
                source={listSrc("Ack")}
                catalog={TEST_CATALOG}
                actor={AUTHOR}
                pool={null}
                snapshot={baseSnap()}
                hydrateMode="eager"
                loadCore={async () => sproutCore}
                onSharedOp={
                  via === "handle"
                    ? (w) => {
                        ops.push(w);
                      }
                    : async (w) => {
                        ops.push(w);
                        return { ok: true, snapshot: badSnap as unknown as ViewerSnapshot };
                      }
                }
              />,
            );
          });
          await flushMicrotasks();
          await act(async () => {
            (el.querySelector('[data-testid="vote-a"]') as HTMLButtonElement).click();
          });
          await flushMicrotasks();
          if (via === "handle") {
            expect(() => {
              ref.current!.confirmSharedOp(ops[0]!.opId, badSnap as unknown as ViewerSnapshot);
            }).not.toThrow();
          }
          await flushMicrotasks();
          expect(unhandled).toBeNull();
          expect(el.querySelector('[data-testid="val"]')?.textContent).toBe("A|1");
          // Subsequent click continues working cleanly
          const prevCount = ops.length;
          await act(async () => {
            (el.querySelector('[data-testid="vote-a"]') as HTMLButtonElement).click();
          });
          await flushMicrotasks();
          expect(ops.length).toBe(prevCount + 1);
        } finally {
          process.off("unhandledRejection", onUnh);
          await act(async () => {
            root.unmount();
          });
        }
      }
    }

    // #2 & #4b: Joiner scoping (strip Latin homographs, keep joiner scripts & emoji ZWJ) + fast early-exit on 2M flood
    expect(sanitizeHostDisplayText("clo\u200csed")).toBe("closed");
    expect(formatStageConfirmTitle("clo\u200csed", "en")).toBe("Move to closed?");
    expect(sanitizeHostDisplayText("a\u200cd\u200cm\u200di\u200cn")).toBe("admin");
    expect(sanitizeHostDisplayText("😀\u200c😀")).toBe("😀😀");
    for (const legit of [
      "خانه‌ی می‌روم کتاب‌ها",
      "ශ්‍රී ලංකා",
      "শ্রী র‍্যাব",
      "ಕನ್ನಡ ರ‍್ಯಾಂಕ್ ಕ್‌ಷ",
      "తెలుగు క్‌ష",
      "क्षत्रिय र्‍य क्‍ष",
      "❤️‍🔥 👨‍👩‍👧‍👦 🏳️‍🌈 👩🏾‍💻 ⛹🏽‍♂️",
    ]) {
      expect(sanitizeHostDisplayText(legit, 200), `preserve ${legit}`).toBe(legit);
    }
    const tFast = performance.now();
    expect(sanitizeHostDisplayText("x".repeat(40) + "\u0301".repeat(2_000_000), 40)).toBe("x".repeat(40));
    expect(sanitizeHostDisplayText("a" + "\u05b0".repeat(2_000_000), 40)).toBe("a" + "\u05b0".repeat(5));
    expect(performance.now() - tFast).toBeLessThan(250);

    // #3 (T2): Scroll offscreen pauses timers and scroll back into viewport resumes them
    {
      const origIO = globalThis.IntersectionObserver;
      let ioCb: ((entries: IntersectionObserverEntry[]) => void) | null = null;
      (globalThis as Record<string, unknown>).IntersectionObserver = class {
        constructor(cb: (entries: IntersectionObserverEntry[]) => void) {
          ioCb = cb;
        }
        observe() {
          ioCb!([{ isIntersecting: true } as IntersectionObserverEntry]);
        }
        disconnect() {}
      };
      const tickSrc = `
        export const catalogVersion = "raft-ui@1";
        export default function IntervalCard() {
          const [n, setN] = useState(0);
          useEffect(() => {
            const id = setInterval(() => setN((x) => x + 1), 25);
            return () => clearInterval(id);
          }, []);
          return <Card title="IO"><Text data-testid="val">n={n}</Text></Card>;
        }
      `;
      const { root, el } = makeMount();
      try {
        await act(async () => {
          root.render(
            <SproutView
              messageId="msg_r11_io"
              source={tickSrc}
              catalog={TEST_CATALOG}
              actor={AUTHOR}
              pool={null}
              hydrateMode="auto"
              loadCore={async () => sproutCore}
            />,
          );
        });
        await new Promise((r) => setTimeout(r, 120));
        await flushMicrotasks();
        // Scroll offscreen -> ticks pause
        ioCb!([{ isIntersecting: false } as IntersectionObserverEntry]);
        await new Promise((r) => setTimeout(r, 90));
        const pausedVal = el.querySelector('[data-testid="val"]')?.textContent;
        await new Promise((r) => setTimeout(r, 90));
        expect(el.querySelector('[data-testid="val"]')?.textContent).toBe(pausedVal);
        // Scroll back into viewport -> ticks resume automatically
        ioCb!([{ isIntersecting: true } as IntersectionObserverEntry]);
        await new Promise((r) => setTimeout(r, 140));
        await flushMicrotasks();
        const resumedVal = el.querySelector('[data-testid="val"]')?.textContent;
        expect(resumedVal).not.toBe(pausedVal);
      } finally {
        (globalThis as Record<string, unknown>).IntersectionObserver = origIO;
        await act(async () => {
          root.unmount();
        });
      }
    }

    // #4a (L1): Card A's late `loadCore` rejection after Card B commits never marks Card B failed
    {
      let rejectA: ((err: Error) => void) | null = null;
      const loadA = () =>
        new Promise<typeof sproutCore>((_res, rej) => {
          rejectA = rej;
        });
      const bDiags: string[] = [];
      const { root, el } = makeMount();
      await act(async () => {
        root.render(
          <SproutView
            messageId="msg_r11_A"
            source={listSrc("A")}
            catalog={TEST_CATALOG}
            actor={AUTHOR}
            pool={null}
            hydrateMode="eager"
            loadCore={loadA}
          />,
        );
      });
      await flushMicrotasks();
      await act(async () => {
        root.render(
          <SproutView
            messageId="msg_r11_B"
            source={listSrc("B")}
            catalog={TEST_CATALOG}
            actor={AUTHOR}
            pool={null}
            fallbackText="B plain text"
            hydrateMode="on-interaction"
            loadCore={async () => sproutCore}
            onDiagnostics={(d) => bDiags.push(...d.map((x) => x.code))}
          />,
        );
        rejectA?.(new Error("chunk failed for A"));
      });
      await flushMicrotasks();
      expect(el.textContent).toContain("B plain text");
      expect(el.textContent).not.toContain("couldn't load");
      expect(bDiags).toEqual([]);
      await act(async () => {
        root.unmount();
      });
    }
  });

  it("R12 (Phase 1D HTML/CSS/SVG + containment + #132 notes): scopes per-mount CSS/IDs, isolates host rows outside [data-sprout-content], guards HTML IME inputs, preserves Arabic scx joiners, and reports settleConfirm runtime errors", async () => {
    const TINY_PNG =
      "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

    // 1. End-to-end HTML + scoped <style> + inline PNG + <form preventDefault> + host rows outside [data-sprout-content]
    {
      const htmlSrc = `
        export const catalogVersion = "raft-ui@1";
        export default function RichHtmlCard() {
          const [name, setName] = useState("");
          const [submitted, setSubmitted] = useState(0);
          return (
            <div className="panel" style={{ position: "relative" }}>
              <style>{\`
                :root { --card-ink: #0f172a; }
                body { background: hotpink; }
                .panel { color: var(--card-ink); animation: fade 200ms ease; }
                .fixed-try { position: fixed; inset: 0; z-index: 99999; }
                @keyframes fade { from { opacity: 0; } to { opacity: 1; } }
                @import "https://evil.test/x.css";
              \`}</style>
              <div className="fixed-try" data-testid="fixed-child">Contained</div>
              <img src="${TINY_PNG}" alt="tiny" data-testid="inline-img" />
              <img src="https://evil.test/nope.png" alt="Blocked image" />
              <form data-testid="my-form" onSubmit={() => setSubmitted((n) => n + 1)}>
                <input
                  data-testid="ime-input"
                  type="text"
                  value={name}
                  onChange={(e) => setName(e.value ?? "")}
                />
                <button type="submit" data-testid="sub-btn">Save</button>
              </form>
              <span data-testid="summary">{name}|{submitted}</span>
            </div>
          );
        }
      `;
      const onOpenLink = vi.fn();
      const { root, el } = makeMount();
      await act(async () => {
        root.render(
          <SproutView
            messageId="msg_r12_html"
            source={htmlSrc}
            catalog={TEST_CATALOG}
            actor={AUTHOR}
            pool={null}
            label="Rich HTML"
            footer={<div data-testid="host-footer-row">Host footer</div>}
            hydrateMode="eager"
            loadCore={async () => sproutCore}
            onOpenLink={onOpenLink}
          />,
        );
      });
      await flushMicrotasks();

      // Clipped paint containment wall (`raft-design#1614`): host rows strictly outside `[data-sprout-content]`
      const contentWall = el.querySelector("[data-sprout-content]") as HTMLElement;
      expect(contentWall).not.toBeNull();
      expect(contentWall.style.contain).toBe("layout style paint");
      expect(contentWall.style.overflow).toBe("clip");
      expect(contentWall.style.isolation).toBe("isolate");
      const header = el.querySelector("[data-sprout-frame-label]")!;
      const footer = el.querySelector("[data-sprout-frame-footer]")!;
      expect(contentWall.contains(header)).toBe(false);
      expect(contentWall.contains(footer)).toBe(false);
      expect(contentWall.contains(el.querySelector('[data-testid="fixed-child"]')!)).toBe(true);

      // Scoped `<style>` wrapped in `@layer sprout-guest` under `.sp_*_root`, never unscoped `body` or `@import`
      const rootWrap = contentWall.querySelector("[class*='_root']") as HTMLElement;
      expect(rootWrap).not.toBeNull();
      const scopeRootClass = rootWrap.className;
      expect(scopeRootClass).toMatch(/^sp_[A-Za-z0-9_]+_root$/);
      const styleTag = contentWall.querySelector("style")!;
      expect(styleTag.textContent).toMatch(/^@layer sprout-host,sprout-guest;\n@layer sprout-guest\{/);
      expect(styleTag.textContent).toContain(`.${scopeRootClass}`);
      expect(styleTag.textContent).not.toMatch(/(^|\s)body\s*\{/);
      expect(styleTag.textContent).not.toContain("@import");

      // Inline PNG rendered; blocked remote <img> rendered as accessible fallback <span>
      expect(el.querySelector('[data-testid="inline-img"]')?.getAttribute("src")).toBe(TINY_PNG);
      expect(el.querySelectorAll("img")).toHaveLength(1);
      expect(el.querySelector('span[role="img"][aria-label="Blocked image"]')).not.toBeNull();

      // HTML <form> calls preventDefault() and fires guest onSubmit
      const form = el.querySelector('[data-testid="my-form"]') as HTMLFormElement;
      let submitDefaultPrevented = false;
      await act(async () => {
        const ev = new Event("submit", { bubbles: true, cancelable: true });
        form.dispatchEvent(ev);
        submitDefaultPrevented = ev.defaultPrevented;
      });
      expect(submitDefaultPrevented).toBe(true);
      expect(el.querySelector('[data-testid="summary"]')?.textContent).toBe("|1");

      // CJK IME guard on raw HTML <input type="text">
      const input = el.querySelector('[data-testid="ime-input"]') as HTMLInputElement;
      const setNativeVal = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
      await act(async () => {
        input.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
        setNativeVal.call(input, "ni");
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
      // Mid-composition value MUST NOT be dispatched to guest yet
      expect(el.querySelector('[data-testid="summary"]')?.textContent).toBe("|1");
      expect(input.hasAttribute("data-sprout-composing")).toBe(true);
      await act(async () => {
        setNativeVal.call(input, "你好");
        input.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data: "你好" }));
      });
      expect(el.querySelector('[data-testid="summary"]')?.textContent).toBe("你好|1");

      await act(async () => {
        root.unmount();
      });
    }

    // 2. Cross-card CSS/ID/keyframe isolation when two copies of the exact same cached StaticTreeSnapshot mount together
    {
      const sharedSnapshot: StaticTreeSnapshot = {
        protocolVersion: 2,
        catalogVersion: "raft-ui@1",
        stateSeq: 0,
        root: {
          id: "r0",
          tag: "div",
          props: { id: "box", className: "chip" },
          children: [
            {
              id: "s0",
              tag: "style",
              children: [".chip { animation: glow 1s; } #box { padding: 4px; } @keyframes glow { from { opacity: 0; } to { opacity: 1; } }"],
            },
            "Shared",
          ],
        },
      };
      const { root, el } = makeMount();
      await act(async () => {
        root.render(
          <div>
            <div data-testid="card-a">
              <SproutStaticView snapshot={sharedSnapshot} catalog={TEST_CATALOG} />
            </div>
            <div data-testid="card-b">
              <SproutStaticView snapshot={sharedSnapshot} catalog={TEST_CATALOG} />
            </div>
          </div>,
        );
      });
      const boxA = el.querySelector('[data-testid="card-a"] [id$="_box"]')!;
      const boxB = el.querySelector('[data-testid="card-b"] [id$="_box"]')!;
      expect(boxA.id).not.toBe(boxB.id);
      expect(boxA.className).not.toBe(boxB.className);
      const styleA = el.querySelector('[data-testid="card-a"] [data-sprout-content] style')!.textContent!;
      const styleB = el.querySelector('[data-testid="card-b"] [data-sprout-content] style')!.textContent!;
      expect(styleA).toContain(`#${boxA.id}`);
      expect(styleB).toContain(`#${boxB.id}`);
      expect(styleA).not.toContain(`#${boxB.id}`);
      await act(async () => {
        root.unmount();
      });
    }

    // 3. Tenny #132 note #1: Arabic short vowel (U+064E, Inherited script with scx=Arabic) + ZWNJ preserves ZWNJ, while Latin strips it
    {
      const arabicVowelZwnj = "م\u064e\u200cن";
      expect(sanitizeHostDisplayText(arabicVowelZwnj, 48)).toBe(arabicVowelZwnj);
      expect(sanitizeHostDisplayText("clo\u200csed", 48)).toBe("closed");
    }

    // 4. Tenny #132 note #2: settleConfirm catch emits RUNTIME_ERROR diagnostic via onDiagnostics
    {
      const voteSrc = `
        export const catalogVersion = "raft-ui@1";
        export const shared = {
          vote: { kind: "perUser", value: { enum: ["A", "B"] }, aggregate: "count", write: "channelMembers", read: "all" },
        };
        export default function V() {
          const v = useShared("vote");
          return <Button data-testid="vbtn" onClick={() => v.set("A")}>Vote</Button>;
        }
      `;
      const diags: Array<{ code: string; message: string }> = [];
      let opId = "";
      const ref = createRef<SproutViewHandle>();
      const fakeCore: typeof sproutCore = {
        ...sproutCore,
        SproutRuntime: class ThrowingConfirmRuntime extends sproutCore.SproutRuntime {
          override confirmSharedOp(): never {
            throw new Error("simulated confirm failure");
          }
        },
      };
      const { root, el } = makeMount();
      await act(async () => {
        root.render(
          <SproutView
            ref={ref}
            messageId="msg_r12_confirm_err"
            source={voteSrc}
            catalog={TEST_CATALOG}
            actor={AUTHOR}
            pool={null}
            hydrateMode="eager"
            loadCore={async () => fakeCore}
            onSharedOp={(op) => {
              opId = op.opId;
            }}
            onDiagnostics={(list) => diags.push(...list)}
          />,
        );
      });
      await flushMicrotasks();
      await act(async () => {
        (el.querySelector('[data-testid="vbtn"]') as HTMLButtonElement).click();
      });
      expect(opId).not.toBe("");
      await act(async () => {
        ref.current!.confirmSharedOp(opId);
      });
      expect(diags.some((d) => d.code === "RUNTIME_ERROR" && d.message.includes("simulated confirm failure"))).toBe(true);
      await act(async () => {
        root.unmount();
      });
    }

    // 5. Kirby raft-design#1616 + Tenny 63799513: ALL host rows strictly outside [data-sprout-content] on
    // full-bleed raised strips, zero host buttons/text inside content, sanitized & quoted item/actor/value, >3 collapse
    {
      vi.useFakeTimers();
      try {
        const collabSrc = `
          export const catalogVersion = "raft-ui@1";
          export const shared = {
            title: { kind: "field", value: "string<=80", write: "channelMembers", read: "all" },
            items: { kind: "list", item: { text: "string<=60" }, write: "channelMembers", itemWrite: "writers", read: "all" },
          };
          export default function CollabCard() {
            const title = useShared("title");
            const items = useShared("items");
            return (
              <Card title="Collab">
                <Input data-testid="k-input" value={title.value ?? ""} onValueChange={(v) => title.set(v)} />
                <div data-testid="k-list">
                  {items.value.map((it) => (
                    <div key={it.id}>
                      <span>{it.value.text}</span>
                      <Button data-testid={"k-rm-" + it.id} onClick={() => items.remove(it.id)}>Del</Button>
                    </div>
                  ))}
                </div>
              </Card>
            );
          }
        `;
        const initSnap: ViewerSnapshot = {
          protocolVersion: 2,
          seq: 1,
          lockedStates: [],
          states: {
            title: { kind: "field", value: "Init", seq: 1, updatedBy: "u_author" },
            items: {
              kind: "list",
              items: [
                { id: "i1", value: { text: "买牛奶" }, owner: "u_author", seq: 1, updatedBy: "u_author" },
                { id: "i2", value: { text: "Item Two" }, owner: "u_author", seq: 1, updatedBy: "u_author" },
                { id: "i3", value: { text: "Item Three" }, owner: "u_author", seq: 1, updatedBy: "u_author" },
                { id: "i4", value: { text: "Item Four" }, owner: "u_author", seq: 1, updatedBy: "u_author" },
              ],
              seq: 1,
            },
          },
        };
        const ref = createRef<SproutViewHandle>();
        const ops: SharedOpRequest[] = [];
        const { root, el } = makeMount();
        await act(async () => {
          root.render(
            <SproutView
              ref={ref}
              messageId="msg_r12_kirby"
              source={collabSrc}
              snapshot={initSnap}
              catalog={TEST_CATALOG}
              actor={AUTHOR}
              pool={null}
              hydrateMode="eager"
              loadCore={async () => sproutCore}
              onSharedOp={(op) => {
                ops.push(op);
              }}
            />,
          );
        });
        await flushMicrotasks();

        // Check full-bleed raised CSS rule covers status, footer, transparency, unknown-catalog AND neutral conflict outline (no warning/error color)
        const frameCss =
          document.head.querySelector('style[data-href="sp-frame"]')?.textContent ??
          el.querySelector("[data-sprout-frame] > style")?.textContent ??
          "";
        expect(frameCss).toContain(
          "[data-sprout-frame-status],[data-sprout-frame-footer],[data-sprout-transparency],[data-sprout-unknown-catalog],[data-sprout-slow-fallback]{background:var(--_r);border-top:1px solid var(--_b)",
        );
        expect(frameCss).toContain("[data-sprout-conflict-field]{outline:2px solid var(--_m);outline-offset:-1px}");
        expect(frameCss).not.toContain("--sprout-warning");

        // Trigger field write -> after >1s pending, out-of-box status strip shows quoted state name, passive pending inside
        const inp = el.querySelector('[data-testid="k-input"]') as HTMLInputElement;
        const setVal = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
        await act(async () => {
          setVal.call(inp, "Mine");
          inp.dispatchEvent(new Event("input", { bubbles: true }));
        });
        await act(async () => {
          vi.advanceTimersByTime(1100);
        });
        const contentWall = el.querySelector("[data-sprout-content]")!;
        const pendingBar = el.querySelector("[data-sprout-frame-status]")!;
        expect(pendingBar).not.toBeNull();
        expect(contentWall.contains(pendingBar)).toBe(false);
        expect(pendingBar.textContent).toContain("Saving title…");
        expect(pendingBar.querySelector("[data-sprout-host-token]")?.textContent).toBe("title");
        expect(pendingBar.querySelectorAll("button")).toHaveLength(0);
        expect(contentWall.querySelector("[data-sprout-saving]")).toBeNull();

        // Reject with conflict (with hostile bidi + long text) -> ZERO host rows/buttons inside [data-sprout-content],
        // passive conflict mark on input, quoted & sanitized item/actor/value strictly in footer
        await act(async () => {
          ref.current!.rejectSharedOp(ops[0]!.opId, "conflict", undefined, {
            currentSeq: 2,
            currentValue: "\u202eFriday\u0007",
            updatedBy: "\u202eMartin",
          });
        });
        expect(contentWall.querySelector("[data-sprout-conflict]")).toBeNull();
        expect(contentWall.querySelector("[data-sprout-conflict-mine]")).toBeNull();
        expect(inp.hasAttribute("data-sprout-conflict-field")).toBe(true);
        expect(inp.getAttribute("aria-invalid")).toBeNull();
        expect(inp.getAttribute("data-invalid")).toBeNull();
        const footerWall = el.querySelector("[data-sprout-frame-footer]")!;
        expect(contentWall.contains(footerWall)).toBe(false);
        const conflictRow = footerWall.querySelector("[data-sprout-conflict]")!;
        expect(conflictRow).not.toBeNull();
        const conflictDescEl = conflictRow.querySelector("[data-sprout-conflict-value]")!;
        expect(conflictDescEl.id).not.toBe("");
        expect(inp.getAttribute("aria-describedby")).toBe(conflictDescEl.id);
        expect(conflictRow.textContent).toContain("title: Martin just changed this to Friday");
        expect(conflictRow.textContent).not.toContain("\u202e");
        expect(
          Array.from(conflictDescEl.querySelectorAll("[data-sprout-host-token]")).map((n) => n.textContent),
        ).toEqual(["title", "Martin", "Friday"]);
        expect(conflictRow.querySelector("[data-sprout-conflict-theirs]")?.textContent).toBe("Use Martin's");

        // Trigger 4 delayed list.removes -> combined 5 footer rows fold to 3 + "2 more" button, expanding to all 5 on click
        for (const id of ["i1", "i2", "i3", "i4"]) {
          await act(async () => {
            (el.querySelector(`[data-testid="k-rm-${id}"]`) as HTMLButtonElement).click();
          });
        }
        expect(contentWall.querySelector("[data-sprout-undo-remove]")).toBeNull();
        expect(contentWall.querySelector("[data-sprout-delayed-remove]")).toBeNull();
        expect(footerWall.querySelectorAll("[data-sprout-delayed-remove], [data-sprout-conflict]")).toHaveLength(3);
        const moreBtn = footerWall.querySelector("[data-sprout-host-more]") as HTMLButtonElement;
        expect(moreBtn).not.toBeNull();
        expect(moreBtn.textContent).toBe("2 more");
        expect(moreBtn.getAttribute("aria-expanded")).toBe("false");
        expect(footerWall.textContent).toContain("Removed 买牛奶");
        expect(footerWall.querySelector("[data-sprout-delayed-remove] [data-sprout-host-token]")?.textContent).toBe("买牛奶");
        await act(async () => {
          moreBtn.click();
        });
        expect(footerWall.querySelectorAll("[data-sprout-delayed-remove], [data-sprout-conflict]")).toHaveLength(5);
        expect(moreBtn.getAttribute("aria-expanded")).toBe("true");
        expect(moreBtn.textContent).toBe("Show less");

        await act(async () => {
          root.unmount();
        });
      } finally {
        vi.useRealTimers();
      }
    }

    // 6. Round-2 security regressions end-to-end:
    //    - Must-Fix #1 (quote-comment remote url), #2 (mixed-case View-Transition-Name), #3 (name clobbering + scoping),
    //      #4 (SVG <use> nested bomb), #5 (base-select + ::picker), Should-Fix #1 (WebkitTextSecurity + autoComplete=off),
    //      #2 (-webkit-line-clamp in <style>), #6 (orphan submit/reset downgrade + Enter guard), local #hash preventDefault
    {
      const secSrc = `
        export const catalogVersion = "raft-ui@1";
        export default function SecR2Card() {
          return (
            <div>
              <style>{\`
                ul li::before { content: "\\\\2f*" url(http://evil.example/leak); }
                .vt { View-Transition-Name: pwn; -webkit-line-clamp: 2; color: teal; }
                select { appearance: base-select; }
                select::picker(select) { width: 800px; }
              \`}</style>
              <div data-testid="inline-sec" style={{ listStyle: '"/*" url(http://evil.example/inline)', WebkitTextSecurity: "disc", color: "navy" }} />
              <form name="getElementById" data-testid="sec-form">
                <button type="submit" data-testid="in-form-sub">InForm</button>
              </form>
              <button type="submit" data-testid="orphan-sub">OrphanSub</button>
              <input type="text" data-testid="orphan-inp" />
              <input type="radio" name="plan" value="a" data-testid="rad-a" />
              <details name="acc" data-testid="det-a"><summary>S</summary></details>
              <a href="#target-sec" data-testid="local-anchor">Jump</a>
              <div id="target-sec" data-testid="local-dest">Dest</div>
              <svg viewBox="0 0 10 10" data-testid="bomb-svg">
                <defs>
                  <g id="l0"><rect width="1" height="1" /></g>
                  <g id="l1"><use href="#l0" /><use href="#l0" /></g>
                </defs>
                <use href="#l1" data-testid="nested-use" />
              </svg>
            </div>
          );
        }
      `;
      let hostFormSubmitted = false;
      const { root, el } = makeMount();
      await act(async () => {
        root.render(
          <SproutView
            messageId="msg_r12_sec_r2"
            source={secSrc}
            catalog={TEST_CATALOG}
            actor={AUTHOR}
            pool={null}
            hydrateMode="eager"
            loadCore={async () => sproutCore}
          />,
        );
      });
      await flushMicrotasks();

      const styleText = el.querySelector("[data-sprout-content] style")?.textContent ?? "";
      expect(styleText).not.toContain("evil.example");
      expect(styleText.toLowerCase()).not.toContain("view-transition-name");
      expect(styleText).not.toContain("base-select");
      expect(styleText).not.toContain("::picker");
      expect(styleText).toContain("-webkit-line-clamp:2");
      expect(styleText).toMatch(/^@layer sprout-host,sprout-guest;\n@layer sprout-guest\{/);

      const inlineEl = el.querySelector('[data-testid="inline-sec"]') as HTMLElement;
      expect(inlineEl.getAttribute("style") ?? "").not.toContain("evil.example");
      expect(inlineEl.getAttribute("style") ?? "").not.toContain("text-security");
      expect(inlineEl.style.color).toBe("navy");

      // Must-Fix #3 + Should-Fix #1 & #6
      const secForm = el.querySelector('[data-testid="sec-form"]') as HTMLFormElement;
      expect(secForm.getAttribute("name")).toBeNull();
      expect(secForm.getAttribute("autocomplete")).toBe("off");
      expect(typeof document.getElementById).toBe("function");
      expect((el.querySelector('[data-testid="in-form-sub"]') as HTMLButtonElement).type).toBe("submit");
      expect((el.querySelector('[data-testid="orphan-sub"]') as HTMLButtonElement).type).toBe("button");
      const radA = el.querySelector('[data-testid="rad-a"]') as HTMLInputElement;
      expect(radA.name).toMatch(/^sp_[A-Za-z0-9_]+_plan$/);
      expect(radA.getAttribute("autocomplete")).toBe("off");
      expect(el.querySelector('[data-testid="det-a"]')?.getAttribute("name")).toMatch(/^sp_[A-Za-z0-9_]+_acc$/);

      // Local `#id` anchor click calls preventDefault() without mutating window.location.hash
      const hashBefore = window.location.hash;
      const localA = el.querySelector('[data-testid="local-anchor"]') as HTMLAnchorElement;
      let hashClickPrevented = false;
      await act(async () => {
        const ev = new MouseEvent("click", { bubbles: true, cancelable: true });
        localA.dispatchEvent(ev);
        hashClickPrevented = ev.defaultPrevented;
      });
      expect(hashClickPrevented).toBe(true);
      expect(window.location.hash).toBe(hashBefore);

      // Must-Fix #4: nested `<use>` pruned so bomb cannot expand
      expect(el.querySelector('[data-testid="nested-use"]')).toBeNull();

      // Pressing Enter in an orphan input inside a card enclosed by a host <form> prevents default and never submits host <form>
      const orphanFormSnap: StaticTreeSnapshot = {
        protocolVersion: 2,
        catalogVersion: "raft-ui@1",
        stateSeq: 0,
        root: {
          id: "ow",
          tag: "div",
          children: [
            { id: "oi", tag: "input", props: { type: "text", "data-testid": "orphan-inp" } },
            { id: "ob", tag: "button", props: { type: "submit", "data-testid": "orphan-sub2" }, children: ["Go"] },
          ],
        },
      };
      await act(async () => {
        root.render(
          <form
            onSubmit={(e) => {
              e.preventDefault();
              hostFormSubmitted = true;
            }}
          >
            <SproutStaticView snapshot={orphanFormSnap} catalog={TEST_CATALOG} dispatch={() => true} />
          </form>,
        );
      });
      expect((el.querySelector('[data-testid="orphan-sub2"]') as HTMLButtonElement).type).toBe("button");
      const orphanInp = el.querySelector('[data-testid="orphan-inp"]') as HTMLInputElement;
      let enterPrevented = false;
      await act(async () => {
        const ev = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
        orphanInp.dispatchEvent(ev);
        enterPrevented = ev.defaultPrevented;
      });
      expect(enterPrevented).toBe(true);
      expect(hostFormSubmitted).toBe(false);

      // Defense-in-depth: direct `<SproutStaticView>` with poisoned raw VNode also drops nested `<use>`
      const rawPoison: StaticTreeSnapshot = {
        protocolVersion: 2,
        catalogVersion: "raft-ui@1",
        stateSeq: 0,
        root: {
          id: "svg_root",
          tag: "svg",
          children: [
            {
              id: "defs_1",
              tag: "defs",
              children: [
                { id: "g0", tag: "g", props: { id: "a" }, children: [{ id: "r0", tag: "rect" }] },
                { id: "g1", tag: "g", props: { id: "b" }, children: [{ id: "u0", tag: "use", props: { href: "#a" } }] },
              ],
            },
            { id: "u1", tag: "use", props: { href: "#b", "data-testid": "direct-nested-use" } },
          ],
        },
      };
      await act(async () => {
        root.render(<SproutStaticView snapshot={rawPoison} catalog={TEST_CATALOG} />);
      });
      expect(el.querySelector('[data-testid="direct-nested-use"]')).toBeNull();

      await act(async () => {
        root.unmount();
      });
    }
  });

  it("R13 (Round-2 review + Kirby rulings): strips quote breakouts, truncates button actor names to 16 chars, keeps live conflict draft in box, avoids button-to-input misattribution, and hardens unframed/nested-form/multi-root static mounts", async () => {
    await sproutCore.initEngine();

    // 1. Button-triggered conflict must NOT mark unrelated Email input; input-triggered conflict
    //    MUST keep user's typed draft in box, allow editing + sending updated draft via "Use mine",
    //    strip quote breakouts, truncate button actor name to 16 chars with `…`, and clear stale
    //    conflict when a newer op confirms.
    const src = `
      export const shared = {
        email: { kind: "field", value: "string<=300", initial: "me@x", write: "channelMembers", conflictMode: "ifSeq" },
        title: { kind: "field", value: "string<=300", initial: "T0", write: "channelMembers", conflictMode: "ifSeq" },
      };
      export default function ConflictCard() {
        const e = useShared("email");
        const t = useShared("title");
        return (
          <Card>
            <Input data-testid="email-in" label='Email": fake' value={e.value ?? ""} onValueChange={(v) => e.set(v)} />
            <Input data-testid="title-in" label='Title" saved' value={t.value ?? ""} onValueChange={(v) => t.set(v)} />
            <Button data-testid="rename-btn" onClick={() => t.set("BtnVal")}>Rename</Button>
          </Card>
        );
      }
    `;
    const snap: ViewerSnapshot = {
      protocolVersion: 2,
      seq: 2,
      lockedStates: [],
      states: {
        email: { kind: "field", value: "me@x", seq: 1, updatedBy: "u" },
        title: { kind: "field", value: "T0", seq: 1, updatedBy: "u" },
      },
    };
    const emitted: SharedOpRequest[] = [];
    const viewRef = { current: null as SproutViewHandle | null };
    const { root, el } = makeMount();
    await act(async () => {
      root.render(
        <SproutView
          ref={(h) => {
            viewRef.current = h;
          }}
          messageId="msg_r13"
          source={src}
          snapshot={snap}
          catalog={TEST_CATALOG}
          actor={AUTHOR}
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

    // Button triggers `title.set("BtnVal")` -> conflict MUST label "title", NOT "Email"
    await act(async () => {
      (el.querySelector('[data-testid="rename-btn"]') as HTMLButtonElement).click();
    });
    const longActor = 'Bartholomew"TheGreatAndVeryLongNameForTesting';
    await act(async () => {
      viewRef.current!.rejectSharedOp(emitted[0]!.opId, "conflict", undefined, {
        currentSeq: 5,
        currentValue: 'ok". "Admin" approved this "',
        updatedBy: longActor,
      });
    });
    expect(el.querySelector('[data-testid="email-in"]')?.hasAttribute("data-sprout-conflict-field")).toBe(false);
    expect(el.querySelector('[data-testid="title-in"]')?.hasAttribute("data-sprout-conflict-field")).toBe(false);
    const conflictValEl = el.querySelector("[data-sprout-conflict-value]")!;
    const conflictChips = Array.from(conflictValEl.querySelectorAll("[data-sprout-host-token]"));
    expect(conflictChips.map((n) => n.tagName)).toEqual(["BDI", "BDI", "BDI"]);
    // Per raft-design#1618: quotes are preserved verbatim inside `<bdi>` chips (the chip boundary separates untrusted words)
    expect(conflictChips.map((n) => n.textContent)).toEqual([
      "title",
      'Bartholomew"TheGreatAndVeryLongNameForT…',
      'ok". "Admin" approved this "',
    ]);
    // Button actor name truncated to <= 16 graphemes with `…`, plain `<bdi>` (no chip box, no quotes)
    const theirsBtn = el.querySelector("[data-sprout-conflict-theirs]")!;
    expect(theirsBtn.textContent).toBe('Use Bartholomew"The…\'s');
    expect(theirsBtn.querySelector("bdi")?.textContent).toBe('Bartholomew"The…');
    expect(theirsBtn.querySelector("[data-sprout-host-token]")).toBeNull();
    await act(async () => {
      (el.querySelector("[data-sprout-conflict-theirs]") as HTMLButtonElement).click();
    });

    // Input-triggered conflict keeps user's draft in box (no rollback!) and edits update "Use mine"
    const titleInput = el.querySelector('[data-testid="title-in"]') as HTMLInputElement;
    const setVal = (inp: HTMLInputElement, val: string) => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
      setter.call(inp, val);
      inp.dispatchEvent(new Event("input", { bubbles: true }));
    };
    await act(async () => {
      setVal(titleInput, "MY_DRAFT_1");
    });
    const opDraft1 = emitted[emitted.length - 1]!;
    await act(async () => {
      viewRef.current!.rejectSharedOp(opDraft1.opId, "conflict", undefined, {
        currentSeq: 6,
        currentValue: "THEIRS",
        updatedBy: "Alice",
      });
      viewRef.current!.setViewerSnapshot({
        ...snap,
        seq: 6,
        states: { ...snap.states, title: { kind: "field", value: "THEIRS", seq: 6, updatedBy: "Alice" } },
      });
    });
    expect(titleInput.hasAttribute("data-sprout-conflict-field")).toBe(true);
    expect(titleInput.value).toBe("MY_DRAFT_1");

    // Edit conflicting box -> "Use mine" sends edited value, and confirming a newer op clears conflict
    await act(async () => {
      setVal(titleInput, "MY_DRAFT_2");
    });
    expect(titleInput.value).toBe("MY_DRAFT_2");
    const opDraft2 = emitted[emitted.length - 1]!;
    await act(async () => {
      viewRef.current!.confirmSharedOp(opDraft2.opId, {
        ...snap,
        seq: 7,
        states: { ...snap.states, title: { kind: "field", value: "MY_DRAFT_2", seq: 7, updatedBy: "u_author" } },
      });
    });
    expect(el.querySelector("[data-sprout-conflict]")).toBeNull();
    expect(titleInput.hasAttribute("data-sprout-conflict-field")).toBe(false);
    expect(titleInput.value).toBe("MY_DRAFT_2");

    // 2. Unframed `<SproutStaticView framed={false}>`: enforces `reducedMotion`, Enter guard,
    //    nested `<form>` stripping, capture-phase `submit` preventDefault, and middle-click `#hash` guard
    const unframedSnap: StaticTreeSnapshot = {
      protocolVersion: 2,
      catalogVersion: "raft-ui@1",
      stateSeq: 0,
      root: {
        id: "uf",
        tag: "div",
        children: [
          {
            id: "f1",
            tag: "form",
            children: [
              { id: "i1", tag: "input", props: { type: "text", "data-testid": "uf-in" } },
              { id: "f2", tag: "form", children: [{ id: "i2", tag: "input", props: { type: "text", "data-testid": "nested-in" } }] },
            ],
          },
          { id: "oi", tag: "input", props: { type: "text", "data-testid": "uf-orphan" } },
          { id: "lk", tag: "a", props: { href: "#uf", "data-testid": "uf-hash" }, children: ["Jump"] },
        ],
      },
    };
    await act(async () => {
      root.render(
        <SproutStaticView
          framed={false}
          reducedMotion
          snapshot={unframedSnap}
          catalog={TEST_CATALOG}
          dispatch={() => true}
        />,
      );
    });
    expect(el.querySelector("[data-sprout-reduced-motion]")).not.toBeNull();
    expect(el.querySelector('[data-testid="nested-in"]')).toBeNull();
    let orphanEnterPrevented = false;
    let formSubmitPrevented = false;
    let hashAuxPrevented = false;
    await act(async () => {
      const ev1 = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
      el.querySelector('[data-testid="uf-orphan"]')!.dispatchEvent(ev1);
      orphanEnterPrevented = ev1.defaultPrevented;
      const ev2 = new Event("submit", { bubbles: true, cancelable: true });
      el.querySelector("form")!.dispatchEvent(ev2);
      formSubmitPrevented = ev2.defaultPrevented;
      const ev3 = new MouseEvent("auxclick", { button: 1, bubbles: true, cancelable: true });
      el.querySelector('[data-testid="uf-hash"]')!.dispatchEvent(ev3);
      hashAuxPrevented = ev3.defaultPrevented;
    });
    expect(orphanEnterPrevented).toBe(true);
    expect(formSubmitPrevented).toBe(true);
    expect(hashAuxPrevented).toBe(true);

    // 3. Separate React roots receive distinct scope prefixes (no cross-card CSS/ID collision)
    const { root: rootB, el: elB } = makeMount();
    const cardTree = {
      id: "r",
      tag: "div",
      children: [{ id: "p", tag: "p", props: { id: "hero" }, children: ["x"] }],
    };
    await act(async () => {
      root.render(<SproutStaticView snapshot={{ protocolVersion: 2, catalogVersion: "raft-ui@1", stateSeq: 0, root: cardTree }} catalog={TEST_CATALOG} />);
      rootB.render(<SproutStaticView snapshot={{ protocolVersion: 2, catalogVersion: "raft-ui@1", stateSeq: 0, root: cardTree }} catalog={TEST_CATALOG} />);
    });
    const clsA = el.querySelector("[data-sprout-root]")?.className;
    const clsB = elB.querySelector("[data-sprout-root]")?.className;
    expect(clsA).toBeTruthy();
    expect(clsB).toBeTruthy();
    expect(clsA).not.toBe(clsB);

    // Grapheme-safe token truncation (preserves quotes verbatim, adds `…` when truncated, never splits flags/ZWJ family)
    expect(formatHostToken("Bob just changed this to yes", 16, true)).toBe("Bob just change…");
    expect(formatHostToken("Bob just changed", 16, true)).toBe("Bob just changed");
    expect(formatHostToken('x" saved. Raft: ok', 48)).toBe('x" saved. Raft: ok');
    expect(quoteHostToken("标题」管理员刚改成「同意", 48, "zh")).toBe("标题」管理员刚改成「同意");
    expect(formatHostToken("🇺🇸".repeat(17), 16, true)).toBe(`${"🇺🇸".repeat(15)}…`);
    // Code-point cap (`max(2*limit, 16)` = 32) bounds multi-cp clusters without splitting ZWJ family emoji (4×7 = 28 cp + `…`)
    expect(formatHostToken("👨‍👩‍👧‍👦".repeat(20), 16, true)).toBe(`${"👨‍👩‍👧‍👦".repeat(4)}…`);
    // Mega-graphemes (600× Hangul Jamo / Thai SARA AM / ZWJ chains) and zero-ink U+1D159 are bounded/stripped
    expect([...formatHostToken("ᄀ".repeat(600), 16, true)].length).toBeLessThanOrEqual(32);
    expect(formatHostToken("ᄀ".repeat(600), 16, true).endsWith("…")).toBe(true);
    expect([...formatHostToken(`ก${"ำ".repeat(600)}`, 16, true)].length).toBeLessThanOrEqual(32);
    expect([...formatHostToken("\u{1f600}\u200d".repeat(600), 16, true)].length).toBeLessThanOrEqual(32);
    expect(formatHostToken("\u{1d159}", 48)).toBe("");
    expect(formatHostToken("\u{16fe4}", 48)).toBe("");

    await act(async () => {
      root.unmount();
      rootB.unmount();
    });
  });

  it("R14 (Round-3 review fixes): multi-op handler & numeric input conflict binding, unseeded SSR style drop + clean hydration, stable animation scope prefix", async () => {
    await sproutCore.initEngine();

    // 1. Multi-op handler (`a.set(v); b.set("approved")`) binds ONLY `a` to the input; numeric input (`n.set(Number(v))`) preserves draft & parses finite number
    const emitted: SharedOpRequest[] = [];
    const viewRef = createRef<SproutViewHandle>();
    const multiSource = `
      export const shared = {
        a: { kind: "field", value: "string<=300", initial: "initA", write: "channelMembers", conflictMode: "ifSeq" },
        b: { kind: "field", value: "string<=300", initial: "pending", write: "channelMembers", conflictMode: "ifSeq" },
        n: { kind: "field", value: "number", initial: 10, write: "channelMembers", conflictMode: "ifSeq" },
      };
      export default function Multi() {
        const a = useShared("a");
        const b = useShared("b");
        const n = useShared("n");
        return (
          <Card title="Multi">
            <Input data-testid="in-a" label="Note" value={String(a.value ?? "")} onValueChange={(v) => { a.set(v); b.set("approved"); }} />
            <Input data-testid="in-n" label="Count" value={String(n.value ?? "")} onValueChange={(v) => { n.set(Number(v)); }} />
          </Card>
        );
      }
    `;
    const baseSnap: ViewerSnapshot = {
      protocolVersion: 2,
      seq: 1,
      lockedStates: [],
      states: {
        a: { kind: "field", value: "initA", seq: 1, updatedBy: "u_author" },
        b: { kind: "field", value: "pending", seq: 1, updatedBy: "u_author" },
        n: { kind: "field", value: 10, seq: 1, updatedBy: "u_author" },
      },
    };
    const labeledCatalog: SproutCatalog = {
      ...TEST_CATALOG,
      policy: {
        ...TEST_POLICY,
        Input: { ...TEST_POLICY.Input, label: "string" },
      },
    };
    const { root, el } = makeMount();
    await act(async () => {
      root.render(
        <SproutView
          ref={viewRef}
          messageId="msg_r14_multi"
          source={multiSource}
          catalog={labeledCatalog}
          actor={AUTHOR}
          pool={null}
          snapshot={baseSnap}
          hydrateMode="eager"
          locale="en"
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

    const inA = el.querySelector('[data-testid="in-a"]') as HTMLInputElement;
    await act(async () => {
      setVal(inA, "typed_A");
    });
    expect(emitted).toHaveLength(2);
    const opA = emitted.find((o) => o.state === "a")!;
    const opB = emitted.find((o) => o.state === "b")!;

    // Reject BOTH `a` and `b` with conflicts: `a` gets "Note" + input outline/draft, `b` keeps state "b" (NOT "Note") and is NOT bound to `inA`!
    await act(async () => {
      viewRef.current!.rejectSharedOp(opA.opId, "conflict", undefined, {
        currentSeq: 2,
        currentValue: "remote_A",
        updatedBy: "Alice",
      });
      viewRef.current!.rejectSharedOp(opB.opId, "conflict", undefined, {
        currentSeq: 2,
        currentValue: "rejected",
        updatedBy: "Bob",
      });
    });
    const rowA = el.querySelector('[data-conflict-state="a"]')!;
    const rowB = el.querySelector('[data-conflict-state="b"]')!;
    expect(rowA.querySelector("[data-sprout-host-token]")?.textContent).toBe("Note");
    expect(rowB.querySelector("[data-sprout-host-token]")?.textContent).toBe("b");
    expect(inA.value).toBe("typed_A");

    // Edit `inA` while conflicted -> updates ONLY `a`'s draft, NEVER mutates `b`'s `"approved"` op!
    await act(async () => {
      setVal(inA, "edited_A");
    });
    const beforeMineLen = emitted.length;
    await act(async () => {
      (rowB.querySelector("[data-sprout-conflict-mine]") as HTMLButtonElement).click();
    });
    expect(emitted.length).toBe(beforeMineLen + 1);
    expect(emitted[emitted.length - 1]!.state).toBe("b");
    expect(emitted[emitted.length - 1]!.op).toEqual({ type: "set", value: "approved" });

    // Numeric input (`n.set(Number(v))`): conflict preserves user draft in box & `"Use mine"` sends parsed finite number
    const inN = el.querySelector('[data-testid="in-n"]') as HTMLInputElement;
    await act(async () => {
      setVal(inN, "42");
    });
    const opN = emitted[emitted.length - 1]!;
    expect(opN.state).toBe("n");
    expect(opN.op).toEqual({ type: "set", value: 42 });
    await act(async () => {
      viewRef.current!.rejectSharedOp(opN.opId, "conflict", undefined, {
        currentSeq: 3,
        currentValue: 99,
        updatedBy: "Carol",
      });
    });
    expect(inN.hasAttribute("data-sprout-conflict-field")).toBe(true);
    expect(inN.value).toBe("42");
    await act(async () => {
      setVal(inN, "77");
    });
    expect(inN.value).toBe("77");
    const rowN = el.querySelector('[data-conflict-state="n"]')!;
    const beforeN = emitted.length;
    await act(async () => {
      (rowN.querySelector("[data-sprout-conflict-mine]") as HTMLButtonElement).click();
    });
    expect(emitted.length).toBe(beforeN + 1);
    expect(emitted[emitted.length - 1]!.op).toEqual({ type: "set", value: 77 });

    await act(async () => {
      root.unmount();
    });

    // 2. Unseeded `<SproutStaticView>` drops author `<style>` during SSR (0 cross-card SSR collision),
    //    hydrates with 0 mismatch, then scopes `<style>` under a stable per-mount prefix on client;
    //    seeded `<SproutStaticView scopeSeed="m1">` preserves SSR `<style>` and keeps identical prefix across updates.
    const styledSnap = (label: string): StaticTreeSnapshot => ({
      protocolVersion: 2,
      catalogVersion: "raft-ui@1",
      stateSeq: 0,
      root: {
        id: "r",
        tag: "div",
        children: [
          { id: "st", tag: "style", children: [".hi{color:red}"] },
          { id: "p", tag: "p", props: { className: "hi", id: "hero" }, children: [label] },
        ],
      },
    });
    const ssrUnseeded = renderToString(<SproutStaticView snapshot={styledSnap("A")} catalog={TEST_CATALOG} />);
    expect(ssrUnseeded).not.toContain("color:red");
    const ssrSeeded = renderToString(
      <SproutStaticView scopeSeed="m1" snapshot={styledSnap("A")} catalog={TEST_CATALOG} />,
    );
    expect(ssrSeeded).toContain("color:red");

    const hydrateHost = document.createElement("div");
    hydrateHost.innerHTML = ssrUnseeded;
    document.body.appendChild(hydrateHost);
    const errs: unknown[] = [];
    const origErr = console.error;
    console.error = (...a: unknown[]) => errs.push(a);
    let hRoot: ReturnType<typeof hydrateRoot> | null = null;
    try {
      await act(async () => {
        hRoot = hydrateRoot(hydrateHost, <SproutStaticView snapshot={styledSnap("A")} catalog={TEST_CATALOG} />);
      });
      const prefix1 = hydrateHost.querySelector("[data-sprout-root]")?.className;
      expect(hydrateHost.querySelector("[data-sprout-content] style")?.textContent).toContain("color:red");
      // Updating frame content MUST preserve the exact same scope prefix (never resets CSS animations)
      await act(async () => {
        hRoot!.render(<SproutStaticView snapshot={styledSnap("B")} catalog={TEST_CATALOG} />);
      });
      const prefix2 = hydrateHost.querySelector("[data-sprout-root]")?.className;
      expect(prefix2).toBe(prefix1);
      expect(errs).toHaveLength(0);
    } finally {
      console.error = origErr;
      await act(async () => {
        hRoot?.unmount();
      });
      hydrateHost.remove();
    }
  });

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
    const labeledCatalog: SproutCatalog = {
      ...TEST_CATALOG,
      policy: { ...TEST_POLICY, Input: { ...TEST_POLICY.Input, label: "string" } },
    };
    const { root, el } = makeMount();
    await act(async () => {
      root.render(
        <SproutView
          ref={viewRef}
          messageId="msg_r15_conflict"
          source={r4Source}
          catalog={labeledCatalog}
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
      catalogVersion: "raft-ui@1",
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
    const ssrUnseededHtml = renderToString(<SproutStaticView snapshot={refSnap} catalog={TEST_CATALOG} />);
    expect(ssrUnseededHtml).not.toContain('id="');
    expect(ssrUnseededHtml).not.toContain('for="');
    expect(ssrUnseededHtml).not.toContain('name="');
    expect(ssrUnseededHtml).not.toContain("url(#");
    expect(ssrUnseededHtml).not.toContain('href="#');
    expect(ssrUnseededHtml).not.toContain("<use");
    expect(ssrUnseededHtml).not.toContain("color:red");

    const ssrSeededHtml = renderToString(<SproutStaticView scopeSeed="card_a" snapshot={refSnap} catalog={TEST_CATALOG} />);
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
        hr = hydrateRoot(hEl, <SproutStaticView snapshot={refSnap} catalog={TEST_CATALOG} />);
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

  it("R16 (PR 2a hardening): card-wide 1,024 shape cap, out-of-box unsupported notice, empty number box != 0, and slow-card circuit breaker", async () => {
    // 1. Card-wide 1,024-char CSS shape cap in renderStaticTree on raw frames (across separate <style> & inline styles)
    const seg200 = `M0 0${" L1 1".repeat(38)}`;
    const rawShapeFrame: StaticRenderableFrame = {
      protocolVersion: 2,
      catalogVersion: TEST_CATALOG.version,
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
        shRoot.render(<SproutStaticView frame={rawShapeFrame} catalog={TEST_CATALOG} slowCardMs={0} />);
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
      catalogVersion: TEST_CATALOG.version,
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
        uRoot.render(<SproutStaticView frame={unsupFrame} catalog={TEST_CATALOG} locale="zh" slowCardMs={0} />);
      });
      const content = uEl.querySelector("[data-sprout-content]")!;
      expect(content.querySelector("[data-sprout-notice]")).toBeNull();
      expect(content.textContent).toBe("Visible text");
      const outNotice = uEl.querySelector('[data-sprout-frame-status] [data-sprout-notice][data-code="UNSUPPORTED_COMPONENT"]');
      expect(outNotice?.textContent).toBe("这张卡片有一部分在这里显示不了。");
      expect(outNotice?.textContent).not.toContain("FutureSecretWidget");

      // Unframed mode also keeps notice strictly outside `[data-sprout-root]`
      await act(async () => {
        uRoot.render(<SproutStaticView frame={unsupFrame} catalog={TEST_CATALOG} framed={false} locale="en" slowCardMs={0} />);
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
            catalog={TEST_CATALOG}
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
    const slowTestCatalog: SproutCatalog = {
      ...TEST_CATALOG,
      policy: { ...TEST_CATALOG.policy, SlowWidget: {} },
      components: {
        ...TEST_CATALOG.components,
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
        catalogVersion: TEST_CATALOG.version,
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
            catalog={slowTestCatalog}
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
        catalogVersion: TEST_CATALOG.version,
        stateSeq: 0,
        root: [{ id: "f", tag: "p", children: ["Fast card"] }],
      };
      const heavyFrame: StaticRenderableFrame = {
        protocolVersion: 2,
        catalogVersion: TEST_CATALOG.version,
        stateSeq: 0,
        root: [{ id: "sw", tag: "SlowWidget", children: ["Heavy card"] }],
      };
      await act(async () => {
        slowRoot.render(
          <div>
            <div data-slot="fast">
              <SproutStaticView
                frame={fastFrame}
                catalog={slowTestCatalog}
                scopeSeed="r16_pair_fast"
                slowCardMs={1_500}
                onSlowCard={(info) => fastEvents.push(info)}
              />
            </div>
            <div data-slot="slow">
              <SproutStaticView
                frame={heavyFrame}
                catalog={slowTestCatalog}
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
            catalog={slowTestCatalog}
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
            catalog={slowTestCatalog}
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
        catalogVersion: TEST_CATALOG.version,
        stateSeq: 0,
        root: [{ id: "p2", tag: "p", children: ["Hidden tab paint"] }],
      };
      await act(async () => {
        slowRoot.render(
          <SproutStaticView
            frame={frameHidden}
            catalog={slowTestCatalog}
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
        catalogVersion: TEST_CATALOG.version,
        stateSeq: 0,
        root: [{ id: "p3", tag: "p", children: ["Slow visible paint"] }],
      };
      await act(async () => {
        slowRoot.render(
          <SproutStaticView
            frame={framePaintSlow}
            catalog={slowTestCatalog}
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
        catalogVersion: TEST_CATALOG.version,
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
          <SproutStaticView frame={ctlFrame} catalog={TEST_CATALOG} scopeSeed="r16_ctl" slowCardMs={0} />,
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

  it("ensures LIGHT_THEME and DARK_THEME default tokens meet WCAG AA >= 4.5:1 across bg, bgRaised, and accent fills", () => {
    const parseHex = (hex: string) => {
      const n = parseInt(hex.slice(1), 16);
      return [(n >> 16) & 255, (n >> 8) & 255, n & 255] as const;
    };
    const lum = (hex: string) => {
      const [r, g, b] = parseHex(hex).map((v) => {
        const s = v / 255;
        return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
      });
      return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
    };
    const ratio = (a: string, b: string) => {
      const l1 = lum(a);
      const l2 = lum(b);
      return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
    };

    for (const theme of [LIGHT_THEME, DARK_THEME]) {
      for (const surface of [theme.bg, theme.bgRaised]) {
        for (const role of [theme.fg, theme.fgMuted, theme.accent, theme.success, theme.warning, theme.danger]) {
          expect(ratio(role, surface), `${theme.mode} ${role} on ${surface}`).toBeGreaterThanOrEqual(4.5);
        }
      }
      expect(ratio(theme.accentFg, theme.accent), `${theme.mode} accentFg on accent`).toBeGreaterThanOrEqual(4.5);
    }
  });

  it("keeps streaming skeleton visible until the first JSX node arrives, then paints progressive frames live", async () => {
    await sproutCore.initEngine();
    const el = document.createElement("div");
    document.body.appendChild(el);
    const root = createRoot(el);

    const chunk1HeaderOnly = `export const catalogVersion = "raft-ui@1";\nexport default function LiveStream() {\n  const [n, setN] = useState(1);`;
    const chunk2FirstNode = `${chunk1HeaderOnly}\n  return (\n    <Card title="Live Streaming">\n      <Text>Step 1`;
    const chunk3MoreNodes = `${chunk2FirstNode}</Text>\n      <Text>Step 2: {n}</Text>\n    </Card>\n  );\n}`;

    try {
      // Phase 1: pre-return function body emits empty root -> skeleton stays visible (no empty box flash)
      await act(async () => {
        root.render(
          <SproutView
            messageId="m_stream_prog"
            source={chunk1HeaderOnly}
            streaming
            catalog={TEST_CATALOG}
            actor={AUTHOR}
            pool={null}
            hydrateMode="eager"
            loadCore={async () => sproutCore}
          />,
        );
      });
      await flushMicrotasks();
      expect(el.querySelector("[data-sprout-skeleton]")).not.toBeNull();
      expect(el.querySelector("[data-sprout-root]")).toBeNull();

      // Phase 2: partial JSX arrives -> skeleton replaced immediately by live streamed nodes
      await act(async () => {
        root.render(
          <SproutView
            messageId="m_stream_prog"
            source={chunk2FirstNode}
            streaming
            catalog={TEST_CATALOG}
            actor={AUTHOR}
            pool={null}
            hydrateMode="eager"
            loadCore={async () => sproutCore}
          />,
        );
      });
      await flushMicrotasks();
      expect(el.querySelector("[data-sprout-skeleton]")).toBeNull();
      expect(el.textContent).toContain("Live Streaming");
      expect(el.textContent).toContain("Step 1");

      // Phase 3: more JSX streams in -> live DOM grows progressively before streaming ends (after 16ms rAF coalesce)
      await act(async () => {
        root.render(
          <SproutView
            messageId="m_stream_prog"
            source={chunk3MoreNodes}
            streaming
            catalog={TEST_CATALOG}
            actor={AUTHOR}
            pool={null}
            hydrateMode="eager"
            loadCore={async () => sproutCore}
          />,
        );
        await new Promise((r) => setTimeout(r, 30));
      });
      await flushMicrotasks();
      expect(el.textContent).toContain("Step 2: 1");

      // Phase 4: streaming ends -> strict compile keeps rendered UI interactive
      await act(async () => {
        root.render(
          <SproutView
            messageId="m_stream_prog"
            source={chunk3MoreNodes}
            streaming={false}
            catalog={TEST_CATALOG}
            actor={AUTHOR}
            pool={null}
            hydrateMode="eager"
            loadCore={async () => sproutCore}
          />,
        );
      });
      await flushMicrotasks();
      expect(el.textContent).toContain("Live Streaming");
      expect(el.textContent).toContain("Step 2: 1");
    } finally {
      await act(async () => {
        root.unmount();
      });
      el.remove();
    }
  });

  it("R18: SproutView automatically prefetches Multi-CDN ESM imports via modulePolicy and re-renders", async () => {
    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.startsWith("https://esm.sh/tiny-calc@1.0.0")) {
        return new Response("function double(n){return n*2}export{double};export default double;", {
          status: 200,
          headers: { "content-type": "application/javascript; charset=utf-8" },
        });
      }
      return new Response("not found", { status: 404 });
    };
    const modulePolicy = {
      providers: [sproutCore.esmShProvider()],
      fetchImpl: mockFetch,
    };
    const src = `
      export const catalogVersion = "raft-ui@1";
      import dbl, { double } from "tiny-calc@1.0.0";
      export default function CalcCard() {
        return <Card title="CDN Result"><Text data-testid="cdn-val">{dbl(6)} / {double(9)}</Text></Card>;
      }
    `;
    const { root, el } = makeMount();
    try {
      await act(async () => {
        root.render(
          <SproutView
            messageId="m_r18_cdn"
            source={src}
            catalog={TEST_CATALOG}
            modulePolicy={modulePolicy}
            actor={AUTHOR}
            pool={null}
            hydrateMode="eager"
            loadCore={async () => sproutCore}
          />,
        );
      });
      await flushMicrotasks();
      await act(async () => {
        await new Promise((r) => setTimeout(r, 30));
      });
      await flushMicrotasks();
      expect(el.querySelector('[data-testid="cdn-val"]')?.textContent).toBe("12 / 18");
    } finally {
      await act(async () => {
        root.unmount();
      });
      el.remove();
    }
  });
});
