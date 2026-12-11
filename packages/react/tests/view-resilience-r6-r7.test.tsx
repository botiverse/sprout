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

import type { SharedOpRequest, ViewerSnapshot } from "@sprout-build/protocol";
import * as sproutCore from "@sprout-build/core";
import { SproutStaticView } from "../src/static";
import type { SproutViewHandle } from "../src/view";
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

describe("@sprout-build/react view: resilience regressions R6-R7", () => {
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
        components={TEST_COMPONENTS}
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
            components={TEST_COMPONENTS}
            snapshot={{ protocolVersion: 2, stateSeq: 0, root: badIdTree }}
          />
          <SproutStaticView
            components={TEST_COMPONENTS}
            frame={{ protocolVersion: 2, stateSeq: 0, root: [badIdTree] }}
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
        components={TEST_COMPONENTS}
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
            components={TEST_COMPONENTS}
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

});
