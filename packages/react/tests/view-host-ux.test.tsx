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

import type { SharedOpRequest, SproutDeclaration, ViewerSnapshot } from "@sprout-build/protocol";
import * as sproutCore from "@sprout-build/core";
import type { SharedOpAck, SproutViewHandle } from "../src/view";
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

describe("@sprout-build/react view: pending/remove/stage UX, conflicts, offline & transparency", () => {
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
          components={TEST_COMPONENTS}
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
        components={TEST_COMPONENTS}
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
          components={TEST_COMPONENTS}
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

});
