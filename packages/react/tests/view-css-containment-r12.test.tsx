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
import { sanitizeHostDisplayText } from "../src/hostText";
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

describe("@sprout-build/react view: CSS/SVG containment & IME regressions R12", () => {
  it("R12 (Phase 1D HTML/CSS/SVG + containment + #132 notes): scopes per-mount CSS/IDs, isolates host rows outside [data-sprout-content], guards HTML IME inputs, preserves Arabic scx joiners, and reports settleConfirm runtime errors", async () => {
    const TINY_PNG =
      "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

    // 1. End-to-end HTML + scoped <style> + inline PNG + <form preventDefault> + host rows outside [data-sprout-content]
    {
      const htmlSrc = `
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
            components={TEST_COMPONENTS}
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
              <SproutStaticView snapshot={sharedSnapshot} components={TEST_COMPONENTS} />
            </div>
            <div data-testid="card-b">
              <SproutStaticView snapshot={sharedSnapshot} components={TEST_COMPONENTS} />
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
            components={TEST_COMPONENTS}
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
              components={TEST_COMPONENTS}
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

        // Check full-bleed raised CSS rule covers status, footer, transparency, slow-fallback AND neutral conflict outline (no warning/error color)
        const frameCss =
          document.head.querySelector('style[data-href="sp-frame"]')?.textContent ??
          el.querySelector("[data-sprout-frame] > style")?.textContent ??
          "";
        expect(frameCss).toContain(
          "[data-sprout-frame-status],[data-sprout-frame-footer],[data-sprout-transparency],[data-sprout-slow-fallback]{background:var(--_r);border-top:1px solid var(--_b)",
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
            components={TEST_COMPONENTS}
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
            <SproutStaticView snapshot={orphanFormSnap} components={TEST_COMPONENTS} dispatch={() => true} />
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
        root.render(<SproutStaticView snapshot={rawPoison} components={TEST_COMPONENTS} />);
      });
      expect(el.querySelector('[data-testid="direct-nested-use"]')).toBeNull();

      await act(async () => {
        root.unmount();
      });
    }
  });

  it("does not hoist @layer sprout-guest ahead of host stylesheets in SproutFrame base CSS", async () => {
    const el = document.createElement("div");
    document.body.appendChild(el);
    const root = createRoot(el);
    try {
      await act(async () => {
        root.render(
          <SproutStaticView
            snapshot={{
              protocolVersion: 2,
              stateSeq: 0,
              root: { id: "r", tag: "div", children: ["ok"] },
            }}
            components={TEST_COMPONENTS}
            reducedMotion={true}
          />,
        );
      });
      const headStyles = Array.from(document.head.querySelectorAll("style"))
        .map((s) => s.textContent ?? "")
        .join("\n");
      expect(headStyles).toContain("@layer sprout-host{");
      expect(headStyles).toContain("[data-sprout-reduced-motion]");
      expect(headStyles).not.toContain("sprout-guest");
    } finally {
      await act(async () => {
        root.unmount();
      });
      el.remove();
    }
  });
});
