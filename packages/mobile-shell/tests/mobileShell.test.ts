import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { VElement } from "@sprout-build/protocol";
import { describe, expect, it } from "vitest";
import {
  ANDROID_SHELL_ORIGIN,
  IOS_SHELL_SCHEME,
  MOBILE_DARK_THEME,
  MOBILE_LIGHT_THEME,
  buildShellHtmlDocument,
  buildStrictShellCsp,
  mountSproutShell,
} from "../src/index.js";
import type { ShellToHostMessage } from "../src/index.js";

const here = dirname(fileURLToPath(import.meta.url));

function setupHost(opts?: { requireTrustedEvents?: boolean }) {
  document.body.textContent = "";
  const root = document.createElement("div");
  root.id = "sprout-root";
  document.body.appendChild(root);
  const sent: ShellToHostMessage[] = [];
  const shell = mountSproutShell(
    root,
    { send: (m) => sent.push(m) },
    { nonce: "testNonce1234567890abcd", requireTrustedEvents: opts?.requireTrustedEvents ?? false },
  );
  return { root, sent, shell };
}

describe("@sprout-build/mobile-shell — Tier B Offline Restricted WebView Shell", () => {
  it("builds a strict HTTP-header nonce CSP with zero unsafe-inline and zero network egress", () => {
    const nonce = "AbCdEf0123456789_-XYZ9876543210";
    const csp = buildStrictShellCsp(nonce);
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain(`script-src 'nonce-${nonce}'`);
    expect(csp).toContain(`style-src 'nonce-${nonce}'`);
    expect(csp).toContain("connect-src 'none'");
    expect(csp).toContain("frame-src 'none'");
    expect(csp).toContain("object-src 'none'");
    expect(csp).toContain("base-uri 'none'");
    expect(csp).toContain("form-action 'none'");
    expect(csp).toContain(ANDROID_SHELL_ORIGIN);
    expect(csp).toContain(IOS_SHELL_SCHEME);
    expect(csp).not.toContain("unsafe-inline");
    expect(csp).not.toContain("unsafe-eval");

    expect(() => buildStrictShellCsp("too-short")).toThrow();
    expect(() => buildStrictShellCsp("bad nonce; script-src *")).toThrow();

    const html = buildShellHtmlDocument({ nonce, scriptSrc: "sprout-shell.js", dir: "rtl", lang: "ar" });
    expect(html).toContain(`nonce="${nonce}"`);
    expect(html).toContain('dir="rtl"');
    expect(html).toContain('id="sprout-root"');
    expect(html).not.toContain("javascript:");
  });

  it("built dist/sprout-shell.js passes zero-innerHTML/eval/unsafe-inline and <= 18 KiB gzip budget", () => {
    const distDir = join(here, "..", "dist");
    const manifest = JSON.parse(readFileSync(join(distDir, "manifest.json"), "utf8")) as {
      gzipBytes: number;
      sha256: string;
      securityAudit: string;
    };
    expect(manifest.gzipBytes).toBeLessThanOrEqual(18_432);
    expect(manifest.sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(manifest.securityAudit).toContain("zero-innerHTML");

    const code = readFileSync(join(distDir, "sprout-shell.js"), "utf8");
    expect(code).not.toMatch(/\binnerHTML\b/);
    expect(code).not.toMatch(/\bouterHTML\b/);
    expect(code).not.toMatch(/\binsertAdjacentHTML\b/);
    expect(code).not.toMatch(/\bdocument\.write\b/);
    expect(code).not.toMatch(/\beval\s*\(/);
    expect(code).not.toMatch(/\bnew\s+Function\b/);
  });

  it("drops hostile tags, on* handlers, javascript: URLs, password inputs, and unsafe styles fail-closed", () => {
    const { root, shell } = setupHost();
    const hostileTree: VElement = {
      tag: "div",
      id: "root",
      children: [
        { tag: "script", id: "x1", children: ["window.__pwn = 1"] },
        { tag: "iframe", id: "x2", props: { src: "https://evil.example" } },
        { tag: "svg", id: "s1", children: [{ tag: "foreignObject", id: "fo1", children: ["bad"] }, { tag: "circle", id: "c1", props: { cx: 10, cy: 10, r: 5 } }] },
        {
          tag: "a",
          id: "lnk",
          props: { href: "javascript:alert(1)", onclick: "alert(2)", style: { color: "red", backgroundImage: "url(https://evil.example/leak.png)" } },
          children: ["Click"],
        },
        {
          tag: "input",
          id: "pw",
          props: { type: "password", autofocus: true, value: "nope" },
        },
      ],
    };

    shell.receive({
      type: "mount",
      mountEpoch: 1,
      frame: { scopeClass: "sp_test", root: hostileTree },
    });

    expect(root.querySelector("script")).toBeNull();
    expect(root.querySelector("iframe")).toBeNull();
    expect(root.querySelector("foreignObject")).toBeNull();
    expect(root.querySelector("svg circle")).not.toBeNull();

    const anchor = root.querySelector("a");
    expect(anchor).not.toBeNull();
    expect(anchor?.getAttribute("href")).toBeNull();
    expect(anchor?.getAttribute("onclick")).toBeNull();
    expect(anchor?.style.backgroundImage).toBe("");
    expect(anchor?.style.color).toBe("red");

    const input = root.querySelector("input") as HTMLInputElement;
    expect(input).not.toBeNull();
    expect(input.type).toBe("text"); // password downgraded/blocked
    expect(input.hasAttribute("autofocus")).toBe(false);
    shell.destroy();
  });

  it("enforces ev.isTrusted by default (blocks forged synthetic clicks when requireTrustedEvents=true)", () => {
    const { root, sent, shell } = setupHost({ requireTrustedEvents: true });
    shell.receive({
      type: "mount",
      mountEpoch: 1,
      frame: {
        scopeClass: "sp_t",
        root: { tag: "button", id: "btn1", events: { onClick: "h_vote" }, children: ["Vote"] },
      },
    });
    const btn = root.querySelector("button")!;
    btn.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    expect(sent.filter((m) => m.type === "event")).toHaveLength(0);
    shell.destroy();
  });

  it("preserves input DOM identity, suppresses CJK IME composition & Enter, and reports focusCaret + conflicts", () => {
    const { root, sent, shell } = setupHost();
    shell.receive({
      type: "mount",
      mountEpoch: 1,
      frame: {
        scopeClass: "sp_ime",
        root: {
          tag: "div",
          id: "wrap",
          children: [
            {
              tag: "input",
              id: "title_in",
              props: { value: "Hello" },
              events: { onInput: "h_in", onKeyDown: "h_kd" },
            },
          ],
        },
        conflicts: [{ nodeId: "title_in", message: "Updated by @alice to 'Server Title'" }],
      },
    });

    const input = root.querySelector("input") as HTMLInputElement;
    expect(input.value).toBe("Hello");
    expect(input.getAttribute("aria-invalid")).toBe("true");
    const descId = input.getAttribute("aria-describedby")!;
    expect(document.getElementById(descId)?.textContent).toContain("@alice");

    // Focus reports caret rect for keyboard occlusion handling
    input.focus();
    input.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
    expect(sent.some((m) => m.type === "focusCaret" && m.nodeId === "title_in")).toBe(true);

    // Start CJK IME composition -> intermediate input + Enter must be suppressed
    input.dispatchEvent(new Event("compositionstart", { bubbles: true }));
    input.value = "ni'hao";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    expect(sent.filter((m) => m.type === "event")).toHaveLength(0);

    // Patch arriving during composition must NOT clobber the active composing DOM node
    shell.receive({
      type: "patch",
      mountEpoch: 1,
      frame: {
        scopeClass: "sp_ime",
        root: {
          tag: "div",
          id: "wrap",
          children: [
            {
              tag: "input",
              id: "title_in",
              props: { value: "Hello" },
              events: { onInput: "h_in", onKeyDown: "h_kd" },
            },
          ],
        },
      },
    });
    expect(root.querySelector("input")).toBe(input);
    expect(input.value).toBe("ni'hao");

    // End composition -> emits single committed Chinese string
    input.value = "你好";
    input.dispatchEvent(new Event("compositionend", { bubbles: true }));
    const events = sent.filter((m) => m.type === "event");
    expect(events).toHaveLength(1);
    expect(events[0]?.type === "event" && events[0].payload?.value).toBe("你好");
    shell.destroy();
  });

  it("intercepts HostSecretInput (zero plaintext in WebView), Select, DatePicker, and Popover into native overlay bridge", () => {
    const { root, sent, shell } = setupHost();
    shell.receive({
      type: "mount",
      mountEpoch: 2,
      frame: {
        scopeClass: "sp_ov",
        root: {
          tag: "div",
          id: "box",
          children: [
            { tag: "HostSecretInput", id: "sec1", props: { name: "openai_key", label: "OpenAI API Key", keyId: "k1" } },
            {
              tag: "select",
              id: "sel1",
              events: { onChange: "h_sel" },
              children: [
                { tag: "option", id: "o1", props: { value: "a" }, children: ["Alpha"] },
                { tag: "option", id: "o2", props: { value: "b" }, children: ["Beta"] },
              ],
            },
            { tag: "Popover", id: "pop1", props: { title: "Audit Log", side: "bottom" }, slots: { trigger: ["View log"], content: ["Detailed rows"] } },
          ],
        },
      },
    });

    // HostSecretInput renders as sealed button, NEVER an <input>
    const secretBtn = root.querySelector("[data-sprout-secret-trigger='openai_key']") as HTMLButtonElement;
    expect(secretBtn).not.toBeNull();
    expect(secretBtn.tagName).toBe("BUTTON");
    secretBtn.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    const secMsg = sent.find((m) => m.type === "secretInput");
    expect(secMsg).toBeDefined();
    expect(secMsg?.type === "secretInput" && secMsg.fieldName).toBe("openai_key");

    // Select tap emits overlayRequest & accepts overlayResult back as onChange
    const select = root.querySelector("select")!;
    select.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    const selReq = sent.find((m) => m.type === "overlayRequest" && m.overlay.kind === "select");
    expect(selReq).toBeDefined();
    if (selReq?.type === "overlayRequest") {
      shell.receive({
        type: "overlayResult",
        mountEpoch: 2,
        requestId: selReq.requestId,
        cancelled: false,
        value: "b",
      });
    }
    const selChange = sent.find((m) => m.type === "event" && m.nodeId === "sel1" && m.eventName === "onChange");
    expect(selChange?.type === "event" && selChange.payload?.value).toBe("b");

    // Popover tap emits native overlay request with contentVNodes
    const popBtn = root.querySelector("[data-sprout-popover-trigger]")!;
    popBtn.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    const popReq = sent.find((m) => m.type === "overlayRequest" && m.overlay.kind === "popover");
    expect(popReq?.type === "overlayRequest" && popReq.overlay.kind === "popover" && popReq.overlay.title).toBe("Audit Log");
    shell.destroy();
  });

  it("switches dark/light theme in-place via CSS variables without DOM rebuild and drops stale mountEpoch messages on pool recycle", () => {
    const { root, shell } = setupHost();
    shell.receive({
      type: "mount",
      mountEpoch: 5,
      theme: { mode: "light" },
      frame: { scopeClass: "sp_th", root: { tag: "p", id: "p1", children: ["Card A"] } },
    });
    const pNode = root.querySelector("p");
    expect(root.style.getPropertyValue("--sprout-bg")).toBe(MOBILE_LIGHT_THEME.bg);

    // Switch to dark theme in place
    shell.receive({ type: "setTheme", mountEpoch: 5, theme: { mode: "dark" } });
    expect(root.style.getPropertyValue("--sprout-bg")).toBe(MOBILE_DARK_THEME.bg);
    expect(root.querySelector("p")).toBe(pNode); // exact same DOM node, zero rebuild!

    // Stale epoch patch is ignored
    shell.receive({
      type: "patch",
      mountEpoch: 4,
      frame: { scopeClass: "sp_old", root: { tag: "p", id: "p1", children: ["Stale"] } },
    });
    expect(root.querySelector("p")?.textContent).toBe("Card A");

    // Pool recycle reset scrubs DOM completely
    shell.receive({ type: "reset", mountEpoch: 6 });
    expect(root.childNodes.length).toBe(0);
    expect(shell.mountEpoch).toBe(6);
    shell.destroy();
  });

  it("applies px units to numeric styles, kebab-cases SVG attrs while preserving camelCase SVG attrs + <svg><title>, and syncs initial <select value>", () => {
    const { root, shell } = setupHost();
    shell.receive({
      type: "mount",
      mountEpoch: 10,
      frame: {
        scopeClass: "sp_mob",
        root: {
          tag: "div",
          id: "wrap",
          props: {
            style: {
              padding: 12,
              gap: 8,
              fontSize: 14,
              borderRadius: 10,
              opacity: 0.5,
              flexGrow: 1,
              lineHeight: 1.5,
              zIndex: 2,
              margin: 0,
            },
          },
          children: [
            { tag: "title", id: "html_title_blocked", children: ["Nope"] },
            {
              tag: "svg",
              id: "art",
              props: { viewBox: "0 0 260 240", preserveAspectRatio: "xMidYMid meet" },
              children: [
                { tag: "title", id: "svg_title", children: ["Chiikawa"] },
                {
                  tag: "path",
                  id: "p1",
                  props: {
                    d: "M0 0 L10 10",
                    stroke: "#333",
                    strokeWidth: 2,
                    strokeLinecap: "round",
                    fillOpacity: 0.8,
                  },
                },
                {
                  tag: "text",
                  id: "t1",
                  props: { x: 10, y: 20, textAnchor: "middle", fontSize: 12 },
                  children: ["Hi"],
                },
              ],
            },
            {
              tag: "select",
              id: "sel_init",
              props: { value: "b" },
              children: [
                { tag: "option", id: "opt_a", props: { value: "a" }, children: ["Alpha"] },
                { tag: "option", id: "opt_b", props: { value: "b" }, children: ["Beta"] },
              ],
            },
          ],
        },
      },
    });

    const wrap = root.querySelector("[data-sprout-node-id='wrap']") as HTMLDivElement;
    expect(wrap.style.padding).toBe("12px");
    expect(wrap.style.gap).toBe("8px");
    expect(wrap.style.fontSize).toBe("14px");
    expect(wrap.style.borderRadius).toBe("10px");
    expect(wrap.style.opacity).toBe("0.5");
    expect(wrap.style.flexGrow).toBe("1");
    expect(wrap.style.lineHeight).toBe("1.5");
    expect(wrap.style.zIndex).toBe("2");
    expect(wrap.style.margin).toBe("0px");

    // HTML <title> remains blocked, while <svg><title> is preserved
    expect(root.querySelector("[data-sprout-node-id='html_title_blocked']")).toBeNull();
    const svg = root.querySelector("svg")!;
    expect(svg.getAttribute("viewBox")).toBe("0 0 260 240");
    expect(svg.getAttribute("preserveAspectRatio")).toBe("xMidYMid meet");
    expect(svg.querySelector("title")?.textContent).toBe("Chiikawa");
    const path = svg.querySelector("path")!;
    expect(path.getAttribute("stroke-width")).toBe("2");
    expect(path.getAttribute("stroke-linecap")).toBe("round");
    expect(path.getAttribute("fill-opacity")).toBe("0.8");
    const text = svg.querySelector("text")!;
    expect(text.getAttribute("text-anchor")).toBe("middle");
    expect(text.getAttribute("font-size")).toBe("12");

    // Controlled <select> selects option "b" on initial mount
    const sel = root.querySelector("select") as HTMLSelectElement;
    expect(sel.value).toBe("b");
    expect(sel.options[1]?.selected).toBe(true);
    shell.destroy();
  });

  it("handles lowercase V2 event names, bubbles nested clicks/keys/pointers to ancestor handlers, and extracts horizontal scroll rects", () => {
    const { root, sent, shell } = setupHost();
    shell.receive({
      type: "mount",
      mountEpoch: 11,
      frame: {
        scopeClass: "sp_ev",
        root: {
          tag: "div",
          id: "card_wrap",
          events: { click: "h_card_click", pointerDown: "h_pd", pointerMove: "h_pm", pointerUp: "h_pu" },
          children: [
            { tag: "span", id: "inner_label", children: ["Tap me"] },
            {
              tag: "form",
              id: "f1",
              events: { submit: "h_sub" },
              children: [
                { tag: "input", id: "q1", props: { value: "" }, events: { input: "h_inp", keyDown: "h_kd" } },
              ],
            },
            {
              tag: "div",
              id: "scroller",
              props: { style: { overflowX: "auto" } },
              children: ["Wide row"],
            },
            {
              tag: "svg",
              id: "touch_svg",
              props: { viewBox: "0 0 100 100", style: { touchAction: "none" } },
            },
            {
              tag: "select",
              id: "v2_sel",
              events: { change: "h_v2_sel" },
              children: [
                { tag: "option", id: "vo1", props: { value: "x" }, children: ["X"] },
                { tag: "option", id: "vo2", props: { value: "y" }, children: ["Y"] },
              ],
            },
          ],
        },
      },
    });

    // V2 lowercase "change" on <select> round-trips through native overlayResult with eventName "change"
    const v2Sel = root.querySelector("[data-sprout-node-id='v2_sel']")!;
    v2Sel.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    const v2SelReq = sent.find((m) => m.type === "overlayRequest" && m.overlay.kind === "select" && m.overlay.nodeId === "v2_sel");
    expect(v2SelReq).toBeDefined();
    if (v2SelReq?.type === "overlayRequest") {
      shell.receive({
        type: "overlayResult",
        mountEpoch: 11,
        requestId: v2SelReq.requestId,
        cancelled: false,
        value: "y",
      });
    }
    expect(sent.some((m) => m.type === "event" && m.nodeId === "v2_sel" && m.eventName === "change" && m.payload?.value === "y")).toBe(true);

    // Clicking nested <span> bubbles up to clickable ancestor div#card_wrap with V2 event name "click"
    const span = root.querySelector("[data-sprout-node-id='inner_label']")!;
    span.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    expect(sent.some((m) => m.type === "event" && m.nodeId === "card_wrap" && m.eventName === "click")).toBe(true);

    // Lowercase "input", "keyDown", and "submit" dispatch cleanly
    const inp = root.querySelector("input") as HTMLInputElement;
    inp.value = "sprout";
    inp.dispatchEvent(new Event("input", { bubbles: true }));
    expect(sent.some((m) => m.type === "event" && m.nodeId === "q1" && m.eventName === "input" && m.payload?.value === "sprout")).toBe(true);

    inp.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    expect(sent.some((m) => m.type === "event" && m.nodeId === "q1" && m.eventName === "keyDown" && m.payload?.key === "Enter")).toBe(true);

    const form = root.querySelector("form")!;
    form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    expect(sent.some((m) => m.type === "event" && m.nodeId === "f1" && m.eventName === "submit")).toBe(true);

    // Pointer events bubble and include normalized offset/rect fields
    const PointerEvt = typeof PointerEvent !== "undefined" ? PointerEvent : MouseEvent;
    span.dispatchEvent(new PointerEvt("pointerdown", { bubbles: true, clientX: 42, clientY: 18 }));
    const pdMsg = sent.find((m) => m.type === "event" && m.nodeId === "card_wrap" && m.eventName === "pointerDown");
    expect(pdMsg).toBeDefined();
    expect(pdMsg?.type === "event" && pdMsg.payload?.clientX).toBe(42);
    expect(pdMsg?.type === "event" && pdMsg.payload?.offsetX).toBe(42);

    // Generic overflow-x: auto containers AND interactive touch-action: none <svg> are reported in resize.scrollableRects
    const scroller = root.querySelector("[data-sprout-node-id='scroller']") as HTMLDivElement;
    Object.defineProperty(scroller, "scrollWidth", { value: 500, configurable: true });
    Object.defineProperty(scroller, "clientWidth", { value: 300, configurable: true });
    scroller.getBoundingClientRect = () =>
      ({ left: 10, top: 20, width: 300, height: 48, right: 310, bottom: 68, x: 10, y: 20, toJSON: () => ({}) }) as DOMRect;
    const touchSvg = root.querySelector("[data-sprout-node-id='touch_svg']") as SVGElement;
    touchSvg.getBoundingClientRect = () =>
      ({ left: 12, top: 80, width: 220, height: 140, right: 232, bottom: 220, x: 12, y: 80, toJSON: () => ({}) }) as DOMRect;
    shell.measureNow(true);
    const lastResize = [...sent].reverse().find((m) => m.type === "resize");
    expect(lastResize?.type === "resize" && lastResize.scrollableRects.some((r) => r.width === 300 && r.height === 48)).toBe(true);
    expect(lastResize?.type === "resize" && lastResize.scrollableRects.some((r) => r.width === 220 && r.height === 140)).toBe(true);

    shell.destroy();
  });
});
