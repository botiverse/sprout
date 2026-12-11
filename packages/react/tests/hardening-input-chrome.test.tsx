// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import {
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import * as sproutCore from "@sprout-build/core";
import { DefaultHostChrome, SproutView, buildHostChromeModel } from "../src/view";
import { SproutFrame, useTextInputGuard } from "../src/static";
import type { HostChromeRenderProps, SproutComponentRegistry } from "../src/staticTypes";
import { EMPTY_COMPONENT_REGISTRY } from "../src/staticTypes";
import { AUTHOR, flushMicrotasks as flushBase, setNativeInputValue } from "./helpers";

const EMPTY_COMPONENTS: SproutComponentRegistry = EMPTY_COMPONENT_REGISTRY;
const mountedRoots: Array<{ root: ReturnType<typeof createRoot>; el: HTMLDivElement }> = [];

function makeMount() {
  const el = document.createElement("div");
  document.body.appendChild(el);
  const root = createRoot(el);
  mountedRoots.push({ root, el });
  return { root, el };
}

function flushMicrotasks(rounds = 8): Promise<void> {
  return flushBase(rounds);
}

beforeAll(async () => {
  await sproutCore.initEngine();
});

afterEach(async () => {
  while (mountedRoots.length > 0) {
    const item = mountedRoots.pop()!;
    await act(async () => {
      item.root.unmount();
    });
    item.el.remove();
  }
});

describe("@sprout-build/react hardening: pre-activation typing, input guard, host chrome & stylesheets", () => {
  it("P0-1 & P0-3: preserves full pre-activation typing + submit click across async WASM load", async () => {
    const src = `
      export default function App() {
        const [text, setText] = useState("");
        const [submitted, setSubmitted] = useState("");
        return (
          <div>
            <input
              data-testid="msg-in"
              value={text}
              onChange={(e) => setText(e.target.value)}
            />
            <button data-testid="msg-send" onClick={() => setSubmitted(text)}>Send</button>
            <span data-testid="msg-out">{submitted}</span>
          </div>
        );
      }
    `;
    const rt0 = new sproutCore.SproutRuntime({
      messageId: "m_pretype",
      components: EMPTY_COMPONENTS.rules,
      actor: AUTHOR,
      pool: null,
    });
    const res0 = rt0.updateSource(src);
    const warmSnap = sproutCore.toStaticTreeSnapshot(res0.frame!)!;
    rt0.dispose();

    let resolveCore!: (m: typeof sproutCore) => void;
    const delayedCore = new Promise<typeof sproutCore>((resolve) => {
      resolveCore = resolve;
    });

    const { root, el } = makeMount();
    await act(async () => {
      root.render(
        <SproutView
          messageId="m_pretype"
          source={src}
          initialSnapshot={warmSnap}
          components={EMPTY_COMPONENTS}
          actor={AUTHOR}
          pool={null}
          hydrateMode="on-interaction"
          loadCore={() => delayedCore}
        />,
      );
    });

    const inp = el.querySelector('[data-testid="msg-in"]') as HTMLInputElement;
    const btn = el.querySelector('[data-testid="msg-send"]') as HTMLButtonElement;
    expect(inp).not.toBeNull();

    // User types "hello" character by character while QuickJS WASM is STILL loading
    for (const partial of ["h", "he", "hel", "hell", "hello"]) {
      await act(async () => {
        setNativeInputValue(inp, partial);
        inp.dispatchEvent(new Event("input", { bubbles: true }));
      });
      // Controlled draft MUST stay intact (not wiped back to "") and not marked unsent!
      expect(inp.value).toBe(partial);
      expect(inp.hasAttribute("data-sprout-unsent")).toBe(false);
    }

    // User clicks Send while WASM is STILL loading
    await act(async () => {
      btn.click();
    });
    expect(btn.hasAttribute("data-sprout-activating")).toBe(true);
    expect(btn.getAttribute("aria-busy")).toBe("true");

    // Resolve WASM load -> full coalesced "hello" + Send click replay in order
    await act(async () => {
      resolveCore(sproutCore);
    });
    await flushMicrotasks();

    expect(el.querySelector('[data-testid="msg-out"]')?.textContent).toBe("hello");
    expect((el.querySelector('[data-testid="msg-in"]') as HTMLInputElement).value).toBe("hello");
    expect(el.querySelector('[data-testid="msg-send"]')?.hasAttribute("data-sprout-activating")).toBe(
      false,
    );
  });

  it("P0-2: Path A click-replay succeeds on cards with id, htmlFor, name, and SVG linearGradient", async () => {
    const src = `
      export default function App() {
        const [count, setCount] = useState(0);
        return (
          <div>
            <label htmlFor="email">Email</label>
            <input id="email" name="email" />
            <svg width="20" height="20" viewBox="0 0 20 20">
              <defs>
                <linearGradient id="g1">
                  <stop offset="0%" stopColor="#2563eb" />
                  <stop offset="100%" stopColor="#1d4ed8" />
                </linearGradient>
              </defs>
              <rect width="20" height="20" fill="url(#g1)" />
            </svg>
            <button data-testid="inc" onClick={() => setCount((c) => c + 1)}>
              Count: {count}
            </button>
          </div>
        );
      }
    `;
    const rtSeed = new sproutCore.SproutRuntime({
      messageId: "m_scope_replay",
      scopeId: "spv2_999_",
      components: EMPTY_COMPONENTS.rules,
      actor: AUTHOR,
      pool: null,
    });
    const warmSnap = sproutCore.toStaticTreeSnapshot(rtSeed.updateSource(src).frame!)!;
    rtSeed.dispose();

    const { root, el } = makeMount();
    await act(async () => {
      root.render(
        <SproutView
          messageId="m_scope_replay"
          source={src}
          initialSnapshot={warmSnap}
          components={EMPTY_COMPONENTS}
          actor={AUTHOR}
          pool={null}
          hydrateMode="on-interaction"
          loadCore={async () => sproutCore}
        />,
      );
    });

    const btn = el.querySelector('[data-testid="inc"]') as HTMLButtonElement;
    expect(btn.textContent).toBe("Count: 0");

    await act(async () => {
      btn.click();
    });
    await flushMicrotasks();

    // First click MUST replay cleanly without false "This card just updated" abort
    expect(el.querySelector('[data-testid="inc"]')?.textContent).toBe("Count: 1");
    expect(el.querySelector("[data-sprout-frame-status]")).toBeNull();
  });

  it("P0-4, P0-5, P0-6: useTextInputGuard keeps uncontrolled fields uncontrolled, suppresses IME Enter, clears sent latch, resets stale unsent draft, and preserves caret", async () => {
    const warnSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      // 1. Uncontrolled input stays undefined during IME composition
      let guardVal: string | undefined = "not-checked";
      function UncontrolledHarness() {
        const g = useTextInputGuard<HTMLInputElement>(undefined, () => true);
        guardVal = g.value;
        return (
          <input
            data-testid="unc"
            defaultValue="init"
            onChange={g.onChange}
            onCompositionStart={g.onCompositionStart}
            onCompositionEnd={g.onCompositionEnd}
          />
        );
      }
      const m1 = makeMount();
      await act(async () => {
        m1.root.render(<UncontrolledHarness />);
      });
      const unc = m1.el.querySelector('[data-testid="unc"]') as HTMLInputElement;
      expect(guardVal).toBeUndefined();
      await act(async () => {
        unc.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
      });
      expect(guardVal).toBeUndefined();
      await act(async () => {
        setNativeInputValue(unc, "中文");
        unc.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true }));
      });
      expect(guardVal).toBeUndefined();
      expect(warnSpy).not.toHaveBeenCalled();

      // 2. sent.current microtask reset + external prop transition resets stale unsent draft
      const received: string[] = [];
      let rejectNext = false;
      function ControlledHarness({ externalVal }: { externalVal: string }) {
        const g = useTextInputGuard<HTMLInputElement>(externalVal, (ev) => {
          received.push(ev.currentTarget.value);
          return !rejectNext;
        });
        return (
          <input
            data-testid="ctrl"
            value={g.value}
            data-unsent={g.unsent ? "1" : "0"}
            onChange={g.onChange}
            onCompositionStart={g.onCompositionStart}
            onCompositionEnd={g.onCompositionEnd}
          />
        );
      }
      const m2 = makeMount();
      await act(async () => {
        m2.root.render(<ControlledHarness externalVal="" />);
      });
      const ctrl = m2.el.querySelector('[data-testid="ctrl"]') as HTMLInputElement;
      await act(async () => {
        ctrl.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
        setNativeInputValue(ctrl, "中");
        ctrl.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true }));
      });
      expect(received).toEqual(["中"]);
      await flushMicrotasks();

      // External value changes to "ABC"; later pasting "中" MUST NOT be swallowed!
      await act(async () => {
        m2.root.render(<ControlledHarness externalVal="ABC" />);
      });
      await act(async () => {
        setNativeInputValue(ctrl, "中");
        ctrl.dispatchEvent(new Event("input", { bubbles: true }));
      });
      expect(received).toEqual(["中", "中"]);

      // Refused change sets unsent=true, then external prop change resets stale draft
      rejectNext = true;
      await act(async () => {
        setNativeInputValue(ctrl, "too-long");
        ctrl.dispatchEvent(new Event("input", { bubbles: true }));
      });
      expect(ctrl.getAttribute("data-unsent")).toBe("1");
      expect(ctrl.value).toBe("too-long");

      rejectNext = false;
      await act(async () => {
        m2.root.render(<ControlledHarness externalVal="reset-by-host" />);
      });
      expect(ctrl.getAttribute("data-unsent")).toBe("0");
      expect(ctrl.value).toBe("reset-by-host");

      // 3. CJK IME Enter suppression & Caret preservation in GuardedTextInput via SproutView
      const src = `
        export default function App() {
          const [v, setV] = useState("ab cd");
          const [enters, setEnters] = useState(0);
          return (
            <div>
              <input
                data-testid="ime-in"
                value={v}
                onChange={(e) => setV(e.target.value.toUpperCase())}
                onKeyDown={(e) => { if (e.key === "Enter") setEnters((n) => n + 1); }}
              />
              <span data-testid="enters">{enters}</span>
            </div>
          );
        }
      `;
      const m3 = makeMount();
      await act(async () => {
        m3.root.render(
          <SproutView
            messageId="m_ime_caret"
            source={src}
            components={EMPTY_COMPONENTS}
            actor={AUTHOR}
            pool={null}
            slowCardMs={0}
            hydrateMode="eager"
            loadCore={async () => sproutCore}
          />,
        );
      });
      await flushMicrotasks();
      const imeIn = m3.el.querySelector('[data-testid="ime-in"]') as HTMLInputElement;
      imeIn.focus();
      imeIn.setSelectionRange(2, 2);

      // Edit in middle: insert "x" at index 2 ("abx cd") -> transformed to "ABX CD"; caret stays at 3 (not slammed to 6!)
      await act(async () => {
        setNativeInputValue(imeIn, "abx cd");
        imeIn.setSelectionRange(3, 3);
        imeIn.dispatchEvent(new Event("input", { bubbles: true }));
      });
      expect(imeIn.value).toBe("ABX CD");
      expect(imeIn.selectionStart).toBe(3);

      // Enter while composing (keyCode 229) MUST NOT fire guest onKeyDown submit!
      await act(async () => {
        imeIn.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
        imeIn.dispatchEvent(
          new KeyboardEvent("keydown", { key: "Enter", keyCode: 229, bubbles: true }),
        );
      });
      expect(m3.el.querySelector('[data-testid="enters"]')?.textContent).toBe("0");

      // End composition, real Enter fires guest onKeyDown
      await act(async () => {
        imeIn.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true }));
        imeIn.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      });
      expect(m3.el.querySelector('[data-testid="enters"]')?.textContent).toBe("1");
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("P0-10 & P2-5: DefaultHostChrome uses native <dialog> with Escape cancel, buildHostChromeModel, and omits dangling dot on empty wakeLog time", async () => {
    const onCancel = vi.fn();
    const onConfirm = vi.fn();
    const props: HostChromeRenderProps = {
      locale: "en",
      sourceName: "Bot",
      rejection: null,
      conflict: null,
      delayedRemoves: [],
      pendingStageConfirm: {
        opId: "op_1",
        state: "phase",
        targetStage: "closed",
        actionLabel: "Move to closed",
        consequence: "Once closed, members will no longer be able to vote.",
        wireOp: {
          opId: "op_1",
          messageId: "m1",
          state: "phase",
          op: { type: "advance", to: "closed" },
        },
        locksStates: ["votes"],
      },
      transparency: {
        visibilityLines: [],
        anonymityLine: null,
        wakeLines: [],
        wakeLogs: [{ agentName: "Alice", time: "" }],
      },
      onRetryTransport: vi.fn(),
      onDismissRejection: vi.fn(),
      onConflictKeepMine: vi.fn(),
      onConflictUseTheirs: vi.fn(),
      onUndoDelayedRemove: vi.fn(),
      onConfirmStage: onConfirm,
      onCancelStage: onCancel,
    };

    const model = buildHostChromeModel(props);
    expect(model.isEmpty).toBe(false);
    expect(model.activeStageConfirm?.targetStage).toBe("closed");
    expect(model.confirmStageToken).toBe("closed");

    const { root, el } = makeMount();
    await act(async () => {
      root.render(<DefaultHostChrome {...props} />);
    });

    const dlg = el.querySelector("dialog[data-sprout-stage-confirm]") as HTMLDialogElement;
    expect(dlg).not.toBeNull();
    expect(dlg.getAttribute("role")).toBe("alertdialog");
    expect(dlg.getAttribute("aria-modal")).toBe("true");

    // Empty wakeLogs.time must NOT render dangling " · "
    const transText = el.querySelector("[data-sprout-transparency-list]")?.textContent ?? "";
    expect(transText).toBe("Told Alice");
    expect(transText).not.toContain("·");

    // Pressing Escape cancels stage confirmation
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it("P1-5 & P1-4: deduplicates SproutFrame host stylesheet in document.head and preserves overflowClipMargin", async () => {
    const { root, el } = makeMount();
    await act(async () => {
      root.render(
        <div>
          {[0, 1, 2, 3, 4].map((i) => (
            <SproutFrame key={i} label={`Card ${i}`}>
              <div>Body {i}</div>
            </SproutFrame>
          ))}
        </div>,
      );
    });
    const hostStyles = document.head.querySelectorAll('style[data-href="sp-frame"]');
    expect(hostStyles.length).toBe(1);
    const wall = el.querySelector("[data-sprout-content]") as HTMLElement;
    expect(wall.style.overflow).toBe("clip");
    expect(wall.style.overflowClipMargin).toBe("6px");
  });

});
