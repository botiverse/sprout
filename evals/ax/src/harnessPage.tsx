/**
 * Browser-side Sprout verification harness for `@sprout/eval-ax`.
 * Exposes `window.__verifySprout(req)` for Playwright Chromium to execute real QuickJS rendering,
 * WCAG 2.1 alpha-composited contrast checks, responsive overflow checks, DOM interaction probes,
 * and host communication (onDraft / onSend / onSharedStateChange) assertions.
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

function auditLayoutAndContrast(rootEl: HTMLElement, theme: "light" | "dark"): {
  overflowIssues: string[];
  contrastIssues: ContrastIssue[];
} {
  const overflowIssues: string[] = [];
  const contrastIssues: ContrastIssue[] = [];
  const canvas: RGBA = theme === "dark" ? { r: 15, g: 23, b: 42, a: 1 } : { r: 255, g: 255, b: 255, a: 1 };

  const frame = rootEl.querySelector("[data-sprout-frame]") ?? rootEl;
  const frameRect = frame.getBoundingClientRect();
  if (frame.scrollWidth > frame.clientWidth + 4) {
    overflowIssues.push(`frame horizontal overflow: scrollWidth=${frame.scrollWidth} > clientWidth=${frame.clientWidth}`);
  }
  if (frameRect.right > window.innerWidth + 4) {
    overflowIssues.push(`frame exceeds viewport right: ${Math.round(frameRect.right)} > ${window.innerWidth}`);
  }

  const tree = rootEl.querySelector("[data-sprout-content]");
  if (!tree) return { overflowIssues, contrastIssues };

  // Check visible text nodes for WCAG 2.1 contrast (4.5:1 normal, 3.0:1 large).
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
    const fg = compositeOver(fgRaw, bg);
    const ratio = contrastRatio(fg, bg);
    const fontSize = parseFloat(st.fontSize) || 14;
    const fontWeight = parseInt(st.fontWeight, 10) || 400;
    const isLarge = fontSize >= 24 || (fontSize >= 18.66 && fontWeight >= 700);
    const required = isLarge ? 3.0 : 4.5;
    if (ratio < required - 0.05) {
      contrastIssues.push({
        text: text.slice(0, 40),
        ratio: Number(ratio.toFixed(2)),
        required,
        fg: `rgb(${Math.round(fg.r)},${Math.round(fg.g)},${Math.round(fg.b)})`,
        bg: `rgb(${Math.round(bg.r)},${Math.round(bg.g)},${Math.round(bg.b)})`,
      });
    }
  }

  // Check overflow on direct content containers that do not explicitly scroll.
  for (const el of tree.querySelectorAll<HTMLElement>("*")) {
    const st = getComputedStyle(el);
    if (st.overflowX === "auto" || st.overflowX === "scroll" || st.overflowX === "hidden") continue;
    if (el.clientWidth > 0 && el.scrollWidth > el.clientWidth + 6 && el.scrollWidth > window.innerWidth) {
      overflowIssues.push(`${el.tagName.toLowerCase()} overflows viewport (${el.scrollWidth}px > ${window.innerWidth}px)`);
      if (overflowIssues.length >= 4) break;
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

  // 2. Click buttons inside the sandbox tree (and auto-confirm out-of-sandbox send bar when testing comms).
  const buttons = [...tree.querySelectorAll<HTMLButtonElement>("button")].filter((b) => !b.disabled);
  for (const btn of buttons.slice(0, 8)) {
    btn.click();
    actions.push(`btn:${(btn.textContent ?? "").trim().slice(0, 18)}`);
    await sleep(40);
    // If out-of-sandbox confirmation bar popped up, click its Send/Confirm button to verify full onSend flow.
    const confirmBar = rootEl.querySelector("[data-sprout-confirm]");
    if (confirmBar) {
      const confirmButtons = [...confirmBar.querySelectorAll<HTMLButtonElement>("button")];
      const sendBtn = confirmButtons.find((b) => !/cancel/i.test(b.textContent ?? "")) ?? confirmButtons[0];
      sendBtn?.click();
      actions.push("confirm-send");
      await sleep(40);
    }
    if (probeComms && probeComms !== "none") {
      const snap = getSnapshot();
      if (probeComms === "draft_only" && snap.drafts > 0) break;
      if ((probeComms === "quiet_send" || probeComms === "public_send_with_text") && snap.sends > 0) break;
      if (probeComms === "shared_and_quiet_send" && snap.sends > 0 && snap.shared > 0) break;
    }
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
  const [diags, setDiags] = useState<readonly Diagnostic[]>([]);

  useEffect(() => {
    let cancelled = false;
    const drafts: string[] = [];
    const sends: ChatSendPayload[] = [];
    let sharedChanges = 0;

    (window as unknown as Record<string, unknown>).__jobCallbacks = {
      onDraft: (t: string) => drafts.push(t),
      onSend: (p: ChatSendPayload) => sends.push(p),
      onShared: () => { sharedChanges += 1; },
    };

    const run = async () => {
      // Wait for QuickJS engine + initial render to settle.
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
      const latestDiags = (window as unknown as Record<string, readonly Diagnostic[]>).__latestDiags ?? [];
      onDone({
        mounted,
        errorText,
        diagnostics: latestDiags,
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

  useEffect(() => {
    (window as unknown as Record<string, unknown>).__latestDiags = diags;
  }, [diags]);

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
          onDiagnostics={setDiags}
        />
      </div>
    </div>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <HarnessApp />
  </StrictMode>,
);
