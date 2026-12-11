// @vitest-environment jsdom
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  Suspense,
  act,
  startTransition,
  use,
} from "react";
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

import type {
  ActorIdentity,
  SharedOpRequest,
  SproutDeclaration,
  StaticTreeSnapshot,
  ViewerSnapshot,
} from "@sprout-build/protocol";
import * as sproutCore from "@sprout-build/core";
import { computeSourceHash } from "@sprout-build/protocol/vnode";
import { sanitizeHostDisplayText } from "../src/hostText";
import type { SproutStaticView } from "../src/static";
import { SproutView, deriveHostTransparency } from "../src/view";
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

describe("@sprout-build/react view: resilience regression R9", () => {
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
            components={TEST_COMPONENTS}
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
          components={TEST_COMPONENTS}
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
            components={TEST_COMPONENTS}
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
            <StaticA components={TEST_COMPONENTS} snapshot={{ protocolVersion: 2, stateSeq: 0, root: svgTree as never }} />
            <StaticB components={TEST_COMPONENTS} snapshot={{ protocolVersion: 2, stateSeq: 0, root: svgTree as never }} />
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
            components={TEST_COMPONENTS}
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
            components={TEST_COMPONENTS}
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
            components={TEST_COMPONENTS}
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
          components={TEST_COMPONENTS}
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
  });

});
