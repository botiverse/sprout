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
import { formatHostToken, quoteHostToken } from "../src/hostText";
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

describe("@sprout-build/react view: conflict & SSR regressions R13-R14", () => {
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
          components={TEST_COMPONENTS}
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
          components={TEST_COMPONENTS}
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
      root.render(<SproutStaticView snapshot={{ protocolVersion: 2, stateSeq: 0, root: cardTree }} components={TEST_COMPONENTS} />);
      rootB.render(<SproutStaticView snapshot={{ protocolVersion: 2, stateSeq: 0, root: cardTree }} components={TEST_COMPONENTS} />);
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
    const labeledComponents: SproutComponentRegistry = TEST_COMPONENTS;
    const { root, el } = makeMount();
    await act(async () => {
      root.render(
        <SproutView
          ref={viewRef}
          messageId="msg_r14_multi"
          source={multiSource}
          components={labeledComponents}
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
    const ssrUnseeded = renderToString(<SproutStaticView snapshot={styledSnap("A")} components={TEST_COMPONENTS} />);
    expect(ssrUnseeded).not.toContain("color:red");
    const ssrSeeded = renderToString(
      <SproutStaticView scopeSeed="m1" snapshot={styledSnap("A")} components={TEST_COMPONENTS} />,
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
        hRoot = hydrateRoot(hydrateHost, <SproutStaticView snapshot={styledSnap("A")} components={TEST_COMPONENTS} />);
      });
      const prefix1 = hydrateHost.querySelector("[data-sprout-root]")?.className;
      expect(hydrateHost.querySelector("[data-sprout-content] style")?.textContent).toContain("color:red");
      // Updating frame content MUST preserve the exact same scope prefix (never resets CSS animations)
      await act(async () => {
        hRoot!.render(<SproutStaticView snapshot={styledSnap("B")} components={TEST_COMPONENTS} />);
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

});
