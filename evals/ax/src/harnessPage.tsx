/**
 * Browser-side Sprout verification harness for `@sprout/eval-ax`.
 * Exposes `window.__verifySprout(req)` for Playwright Chromium to execute real QuickJS rendering,
 * WCAG 2.1 alpha-composited contrast checks (text + input values + placeholders + selects),
 * responsive height & overflow checks (SPEC §4.2: height >= 40px, scrollWidth <= clientWidth + 2),
 * DOM interaction probes, diagnostic capture (incl. click-time ORIGIN_DENIED), and host comms checks.
 */
import { StrictMode, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { Sprout } from "@sprout/react";
import { RAFT_UI_COMPONENTS } from "@sprout/catalog-raft-ui";
import type { ChatSendPayload, Diagnostic, JsonValue, SurfaceFrame } from "@sprout/react";

interface VerifyRequest {
  source: string;
  theme: "light" | "dark";
  useRaftCatalog?: boolean;
  probeInteraction?: boolean;
  probeComms?: "none" | "draft_only" | "quiet_send" | "shared_and_quiet_send" | "public_send_with_text";
}

interface ContrastIssue {
  text: string;
  ratio: number;
  required: number;
  fg: string;
  bg: string;
}

interface VerifyResponse {
  mounted: boolean;
  errorText: string | null;
  diagnostics: readonly Diagnostic[];
  nodeCount: number;
  overflowIssues: string[];
  contrastIssues: ContrastIssue[];
  interactiveOk: boolean;
  interactionDetail: string;
  drafts: string[];
  sends: ChatSendPayload[];
  sharedChanges: number;
}

declare global {
  interface Window {
    __verifySprout?: (req: VerifyRequest) => Promise<VerifyResponse>;
  }
}

interface RGBA {
  r: number;
  g: number;
  b: number;
  a: number;
}

function parseColor(raw: string): RGBA | null {
  const m = /^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)(?:\s*,\s*([\d.]+))?\s*\)$/i.exec(raw.trim());
  if (!m) return null;
  return {
    r: Number(m[1]),
    g: Number(m[2]),
    b: Number(m[3]),
    a: m[4] === undefined ? 1 : Number(m[4]),
  };
}

function compositeOver(fg: RGBA, bg: RGBA): RGBA {
  const a = fg.a + bg.a * (1 - fg.a);
  if (a <= 0) return { r: 0, g: 0, b: 0, a: 0 };
  return {
    r: (fg.r * fg.a + bg.r * bg.a * (1 - fg.a)) / a,
    g: (fg.g * fg.a + bg.g * bg.a * (1 - fg.a)) / a,
    b: (fg.b * fg.a + bg.b * bg.a * (1 - fg.a)) / a,
    a,
  };
}

function relativeLuminance(c: RGBA): number {
  const ch = [c.r, c.g, c.b].map((v) => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * ch[0]! + 0.7152 * ch[1]! + 0.0722 * ch[2]!;
}

function contrastRatio(a: RGBA, b: RGBA): number {
  const l1 = relativeLuminance(a);
  const l2 = relativeLuminance(b);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

function effectiveBackground(el: Element, canvas: RGBA): RGBA {
  const chain: RGBA[] = [];
  let cur: Element | null = el;
  while (cur) {
    const st = getComputedStyle(cur);
    const bg = parseColor(st.backgroundColor);
    if (bg && bg.a > 0) chain.push(bg);
    cur = cur.parentElement;
  }
  let acc = canvas;
  for (let i = chain.length - 1; i >= 0; i--) {
    acc = compositeOver(chain[i]!, acc);
  }
  return acc;
}

/** SPEC §4.2 threshold: normal (<18px) >= 4.5:1; large (>=18px or >=14px bold >=700) >= 3.0:1. Zero slack. */
function requiredContrastForStyle(st: CSSStyleDeclaration): number {
  const fontSize = parseFloat(st.fontSize) || 14;
  const fontWeight = parseInt(st.fontWeight, 10) || 400;
  const isLarge = fontSize >= 18 || (fontSize >= 14 && fontWeight >= 700);
  return isLarge ? 3.0 : 4.5;
}

function auditLayoutAndContrast(rootEl: HTMLElement, theme: "light" | "dark"): {
  overflowIssues: string[];
  contrastIssues: ContrastIssue[];
} {
  const overflowIssues: string[] = [];
  const contrastIssues: ContrastIssue[] = [];
  const canvas: RGBA = theme === "dark" ? { r: 15, g: 23, b: 42, a: 1 } : { r: 255, g: 255, b: 255, a: 1 };

  const frame = rootEl.querySelector("[data-sprout-frame]") ?? rootEl;
  const frameRect = frame.getBoundingClientRect();
  if (frame.scrollWidth > frame.clientWidth + 2) {
    overflowIssues.push(`frame horizontal overflow: scrollWidth=${frame.scrollWidth} > clientWidth=${frame.clientWidth}`);
  }
  if (frameRect.right > window.innerWidth + 2) {
    overflowIssues.push(`frame exceeds viewport right: ${Math.round(frameRect.right)} > ${window.innerWidth}`);
  }

  const tree = rootEl.querySelector("[data-sprout-content]");
  if (!tree) return { overflowIssues, contrastIssues };

  // SPEC §4.2: rendered component height must be >= 40px (measure the sandbox content, not outer frame header).
  const contentBox = (tree.firstElementChild as HTMLElement | null) ?? tree;
  const contentRect = contentBox.getBoundingClientRect();
  if (contentRect.height < 40) {
    overflowIssues.push(`rendered content height too small: ${Math.round(contentRect.height)}px < 40px`);
  }

  const recordIfLowContrast = (label: string, fgRaw: RGBA, bg: RGBA, required: number) => {
    const fg = compositeOver(fgRaw, bg);
    const ratio = contrastRatio(fg, bg);
    if (ratio < required) {
      contrastIssues.push({
        text: label.slice(0, 40),
        ratio: Number(ratio.toFixed(2)),
        required,
        fg: `rgb(${Math.round(fg.r)},${Math.round(fg.g)},${Math.round(fg.b)})`,
        bg: `rgb(${Math.round(bg.r)},${Math.round(bg.g)},${Math.round(bg.b)})`,
      });
    }
  };

  // 1. Check all visible text nodes.
  const walker = document.createTreeWalker(tree, NodeFilter.SHOW_TEXT);
  const checked = new Set<Element>();
  let node: Node | null;
  while ((node = walker.nextNode()) !== null) {
    const text = (node.textContent ?? "").trim();
    if (!text) continue;
    const el = node.parentElement;
    if (!el || checked.has(el)) continue;
    checked.add(el);
    if (el.closest("svg")) continue;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) continue;
    const st = getComputedStyle(el);
    if (st.visibility === "hidden" || Number(st.opacity) < 0.05) continue;
    const fgRaw = parseColor(st.color);
    if (!fgRaw) continue;
    const bg = effectiveBackground(el, canvas);
    recordIfLowContrast(text, fgRaw, bg, requiredContrastForStyle(st));
  }

  // 2. Check visible <input>, <textarea>, and <select> values + ::placeholder contrast.
  const SKIP_INPUT_TYPES = new Set(["range", "checkbox", "radio", "color", "hidden", "file"]);
  for (const field of tree.querySelectorAll<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>(
    "input, textarea, select",
  )) {
    if (field instanceof HTMLInputElement && SKIP_INPUT_TYPES.has(field.type.toLowerCase())) continue;
    const rect = field.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) continue;
    const st = getComputedStyle(field);
    if (st.visibility === "hidden" || Number(st.opacity) < 0.05) continue;
    const bg = effectiveBackground(field, canvas);
    const required = requiredContrastForStyle(st);

    const valText =
      field instanceof HTMLSelectElement
        ? (field.selectedOptions[0]?.textContent ?? field.value ?? "").trim()
        : (field.value ?? "").trim();
    if (valText.length > 0) {
      const fgRaw = parseColor(st.color);
      if (fgRaw) recordIfLowContrast(`[input:${valText}]`, fgRaw, bg, required);
    }

    if ("placeholder" in field && typeof field.placeholder === "string" && field.placeholder.trim().length > 0) {
      const phSt = getComputedStyle(field, "::placeholder");
      const phColor = parseColor(phSt.color);
      if (phColor) {
        const phOpacity = Number.isFinite(Number(phSt.opacity)) ? Number(phSt.opacity) : 1;
        recordIfLowContrast(
          `[placeholder:${field.placeholder.trim()}]`,
          { ...phColor, a: phColor.a * phOpacity },
          bg,
          required,
        );
      }
    }
  }

  // 3. Check horizontal overflow on non-scrolling descendants (SPEC §4.2: tolerance +2px).
  for (const el of tree.querySelectorAll<HTMLElement>("*")) {
    const st = getComputedStyle(el);
    if (st.overflowX === "auto" || st.overflowX === "scroll" || st.overflowX === "hidden") continue;
    const rect = el.getBoundingClientRect();
    if (
      el.clientWidth > 0 &&
      el.scrollWidth > el.clientWidth + 2 &&
      (el.scrollWidth > window.innerWidth + 2 || rect.right > frameRect.right + 2)
    ) {
      overflowIssues.push(
        `${el.tagName.toLowerCase()} horizontal overflow (scrollWidth=${el.scrollWidth}px > clientWidth=${el.clientWidth}px)`,
      );
      if (overflowIssues.length >= 6) break;
    }
  }

  return { overflowIssues, contrastIssues: contrastIssues.slice(0, 6) };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function driveInteractions(
  rootEl: HTMLElement,
  probeComms: VerifyRequest["probeComms"],
  getSnapshot: () => { drafts: number; sends: number; shared: number },
): Promise<{ ok: boolean; detail: string }> {
  const tree = rootEl.querySelector("[data-sprout-content]");
  if (!tree) return { ok: false, detail: "no rendered tree" };

  const beforeText = (tree.textContent ?? "").trim();
  const beforeShared = getSnapshot().shared;
  const actions: string[] = [];

  // 1. Adjust range sliders / number inputs / text inputs / selects.
  const inputs = [...tree.querySelectorAll<HTMLInputElement>("input")];
  for (const inp of inputs) {
    if (inp.disabled) continue;
    if (inp.type === "range") {
      const min = Number(inp.min || "0");
      const max = Number(inp.max || "100");
      const cur = Number(inp.value || "0");
      const next = Math.abs(cur - max) > Math.abs(cur - min) ? max : min;
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
      setter?.call(inp, String(next));
      inp.dispatchEvent(new Event("input", { bubbles: true }));
      inp.dispatchEvent(new Event("change", { bubbles: true }));
      actions.push(`range->${next}`);
      await sleep(30);
    } else if (inp.type === "checkbox" || inp.type === "radio") {
      inp.click();
      actions.push(`${inp.type}.click`);
      await sleep(30);
    } else if (inp.type === "number") {
      const next = String((Number(inp.value || "0") || 10) + 50);
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
      setter?.call(inp, next);
      inp.dispatchEvent(new Event("input", { bubbles: true }));
      inp.dispatchEvent(new Event("change", { bubbles: true }));
      actions.push(`number->${next}`);
      await sleep(30);
    } else if (inp.type === "color") {
      const next = inp.value.toLowerCase() === "#ffffff" ? "#111827" : "#ffffff";
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
      setter?.call(inp, next);
      inp.dispatchEvent(new Event("input", { bubbles: true }));
      inp.dispatchEvent(new Event("change", { bubbles: true }));
      actions.push(`color->${next}`);
      await sleep(30);
    } else if (inp.type === "text" || inp.type === "search" || !inp.type) {
      const next = inp.value ? `${inp.value} test` : "no peanuts";
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
      setter?.call(inp, next);
      inp.dispatchEvent(new Event("input", { bubbles: true }));
      inp.dispatchEvent(new Event("change", { bubbles: true }));
      actions.push("text.input");
      await sleep(30);
    }
    if (actions.length >= 4) break;
  }

  for (const ta of [...tree.querySelectorAll<HTMLTextAreaElement>("textarea")].slice(0, 2)) {
    if (ta.disabled) continue;
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
    setter?.call(ta, ta.value ? `${ta.value}\napproved` : "Looks good to ship.");
    ta.dispatchEvent(new Event("input", { bubbles: true }));
    ta.dispatchEvent(new Event("change", { bubbles: true }));
    actions.push("textarea.input");
    await sleep(30);
  }

  for (const sel of [...tree.querySelectorAll<HTMLSelectElement>("select")].slice(0, 2)) {
    if (sel.disabled || sel.options.length < 2) continue;
    sel.selectedIndex = sel.selectedIndex === 0 ? 1 : 0;
    sel.dispatchEvent(new Event("change", { bubbles: true }));
    actions.push(`select->${sel.value}`);
    await sleep(30);
  }

  // 2. Click buttons dynamically inside the sandbox tree:
  //    - Re-query DOM after every click so newly enabled submit buttons (e.g. `disabled={!selected}`) are clicked.
  //    - Prioritize action buttons over filter tabs so tabs do not hide actionable rows before clicking them.
  const ACTION_BTN_RE = /(提交|投票|认领|发送|草稿|发布|批准|放行|确认|生成|submit|vote|claim|send|draft|approve|publish|confirm)/i;
  const FILTER_TAB_RE = /^(全部|待认领|已认领|已解决|未解决|已完成|all|open|pending|claimed|resolved|closed)(\s*[(\uff08]\d+[)\uff09])?$/i;

  const isCommsGoalMet = () => {
    if (!probeComms || probeComms === "none") return false;
    const snap = getSnapshot();
    if (probeComms === "draft_only") return snap.drafts > 0;
    if (probeComms === "quiet_send" || probeComms === "public_send_with_text") return snap.sends > 0;
    if (probeComms === "shared_and_quiet_send") return snap.sends > 0 && snap.shared > 0;
    return false;
  };

  const clickCounts = new Map<HTMLButtonElement, number>();
  let clickedOptionSinceAction = false;
  const clickOneButton = async (btn: HTMLButtonElement, isAction: boolean) => {
    clickCounts.set(btn, (clickCounts.get(btn) ?? 0) + 1);
    clickedOptionSinceAction = !isAction;
    btn.click();
    actions.push(`btn:${(btn.textContent ?? "").trim().slice(0, 18)}`);
    await sleep(45);
    const confirmBar = rootEl.querySelector("[data-sprout-confirm]");
    if (confirmBar) {
      const confirmButtons = [...confirmBar.querySelectorAll<HTMLButtonElement>("button")];
      const sendBtn = confirmButtons.find((b) => !/cancel/i.test(b.textContent ?? "")) ?? confirmButtons[0];
      sendBtn?.click();
      actions.push("confirm-send");
      await sleep(45);
    }
  };

  for (let step = 0; step < 12; step++) {
    if (isCommsGoalMet()) break;
    const allEnabled = [...tree.querySelectorAll<HTMLButtonElement>("button")].filter((b) => !b.disabled);
    const unclicked = allEnabled.filter((b) => (clickCounts.get(b) ?? 0) === 0);
    const labelOf = (b: HTMLButtonElement) => (b.textContent ?? "").trim();

    const freshAction = unclicked.find((b) => ACTION_BTN_RE.test(labelOf(b)) && !FILTER_TAB_RE.test(labelOf(b)));
    const retryAction =
      !freshAction && clickedOptionSinceAction
        ? allEnabled.find(
            (b) =>
              (clickCounts.get(b) ?? 0) === 1 &&
              ACTION_BTN_RE.test(labelOf(b)) &&
              !FILTER_TAB_RE.test(labelOf(b)),
          )
        : undefined;
    const nonTabOption = unclicked.find((b) => !FILTER_TAB_RE.test(labelOf(b)));
    const nextBtn = freshAction ?? retryAction ?? nonTabOption ?? unclicked[0];
    if (!nextBtn) break;
    await clickOneButton(nextBtn, Boolean(freshAction || retryAction));
  }

  await sleep(50);
  const afterText = (tree.textContent ?? "").trim();
  const afterSnap = getSnapshot();
  const changed =
    afterText !== beforeText ||
    afterSnap.drafts > 0 ||
    afterSnap.sends > 0 ||
    afterSnap.shared > beforeShared;

  return {
    ok: actions.length > 0 && changed,
    detail: `actions=[${actions.join(", ")}] changed=${String(changed)}`,
  };
}

let activeMount: ((req: VerifyRequest) => Promise<VerifyResponse>) | null = null;

function HarnessApp() {
  const [job, setJob] = useState<{
    id: number;
    req: VerifyRequest;
    resolve: (res: VerifyResponse) => void;
  } | null>(null);

  useEffect(() => {
    let seq = 0;
    activeMount = (req) =>
      new Promise<VerifyResponse>((resolve) => {
        setJob({ id: ++seq, req, resolve });
      });
    window.__verifySprout = (req) => activeMount!(req);
    return () => {
      activeMount = null;
      delete window.__verifySprout;
    };
  }, []);

  if (!job) return <div id="harness-idle">ready</div>;
  return <HarnessRunner key={job.id} req={job.req} onDone={job.resolve} />;
}

function HarnessRunner({
  req,
  onDone,
}: {
  req: VerifyRequest;
  onDone: (res: VerifyResponse) => void;
}) {
  const [sharedState, setSharedState] = useState<Record<string, JsonValue>>({});
  const [frame, setFrame] = useState<SurfaceFrame | null>(null);

  useEffect(() => {
    let cancelled = false;
    const drafts: string[] = [];
    const sends: ChatSendPayload[] = [];
    const accumulatedDiags: Diagnostic[] = [];
    let sharedChanges = 0;

    (window as unknown as Record<string, unknown>).__jobCallbacks = {
      onDraft: (t: string) => drafts.push(t),
      onSend: (p: ChatSendPayload) => sends.push(p),
      onShared: () => {
        sharedChanges += 1;
      },
      onDiagnostics: (ds: readonly Diagnostic[]) => {
        for (const d of ds) accumulatedDiags.push(d);
      },
    };

    const run = async () => {
      for (let i = 0; i < 60; i++) {
        await sleep(50);
        if (cancelled) return;
        const container = document.getElementById("harness-stage");
        const statusText = container?.querySelector("[data-sprout-frame-status]")?.textContent?.trim() ?? "";
        if (container?.querySelector("[data-sprout-content] > div > *") || statusText.startsWith("Error:")) {
          break;
        }
      }
      await sleep(80);
      if (cancelled) return;

      const stage = document.getElementById("harness-stage")!;
      const rawStatus = stage.querySelector("[data-sprout-frame-status]")?.textContent?.trim() ?? "";
      const errorText = rawStatus.startsWith("Error:") ? rawStatus : null;
      const treeEl = stage.querySelector("[data-sprout-content]");
      const mounted = Boolean(treeEl?.querySelector("div > *") && !errorText);

      const { overflowIssues, contrastIssues } = mounted
        ? auditLayoutAndContrast(stage, req.theme)
        : { overflowIssues: [], contrastIssues: [] };

      let interactiveOk = false;
      let interactionDetail = "skipped";
      if (mounted && req.probeInteraction) {
        const res = await driveInteractions(stage, req.probeComms, () => ({
          drafts: drafts.length,
          sends: sends.length,
          shared: sharedChanges,
        }));
        interactiveOk = res.ok;
        interactionDetail = res.detail;
      }

      const latestFrame = (window as unknown as Record<string, SurfaceFrame | null>).__latestFrame ?? null;
      onDone({
        mounted,
        errorText,
        diagnostics: accumulatedDiags,
        nodeCount: latestFrame?.stats.nodes ?? 0,
        overflowIssues,
        contrastIssues,
        interactiveOk,
        interactionDetail,
        drafts,
        sends,
        sharedChanges,
      });
    };
    void run();
    return () => {
      cancelled = true;
    };
  }, [req, onDone]);

  useEffect(() => {
    (window as unknown as Record<string, unknown>).__latestFrame = frame;
  }, [frame]);

  const bg = req.theme === "dark" ? "#0f172a" : "#ffffff";
  const fg = req.theme === "dark" ? "#f8fafc" : "#0f172a";

  return (
    <div
      id="harness-stage"
      style={{
        minHeight: "100vh",
        padding: 16,
        boxSizing: "border-box",
        background: bg,
        color: fg,
        fontFamily: "system-ui, -apple-system, sans-serif",
      }}
    >
      <div style={{ maxWidth: 780, margin: "0 auto" }}>
        <Sprout
          source={req.source}
          components={req.useRaftCatalog ? RAFT_UI_COMPONENTS : undefined}
          theme={req.theme}
          sharedState={sharedState}
          onSharedStateChange={(next) => {
            setSharedState(next);
            const cb = (window as unknown as Record<string, { onShared?: () => void }>).__jobCallbacks;
            cb?.onShared?.();
          }}
          onDraft={(text) => {
            const cb = (window as unknown as Record<string, { onDraft?: (t: string) => void }>).__jobCallbacks;
            cb?.onDraft?.(text);
          }}
          onSend={(payload) => {
            const cb = (window as unknown as Record<string, { onSend?: (p: ChatSendPayload) => void }>).__jobCallbacks;
            cb?.onSend?.(payload);
          }}
          onFrame={setFrame}
          onDiagnostics={(ds) => {
            const cb = (
              window as unknown as Record<string, { onDiagnostics?: (d: readonly Diagnostic[]) => void }>
            ).__jobCallbacks;
            cb?.onDiagnostics?.(ds);
          }}
        />
      </div>
    </div>
  );
}

const mountEl = document.getElementById("root")!;
createRoot(mountEl).render(
  <StrictMode>
    <HarnessApp />
  </StrictMode>,
);
