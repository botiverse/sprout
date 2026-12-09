/**
 * Browser-side Sprout V2 verification harness for `@sprout/eval-ax`.
 * Exposes `window.__verifySprout(req)` for Playwright Chromium to execute real QuickJS V2 rendering
 * via `<SproutView>`, WCAG 2.1 alpha-composited contrast checks, responsive height & overflow checks,
 * DOM interaction probes, diagnostic capture, and V2 shared-op/wake/draft checks.
 */
import { StrictMode, useEffect, useMemo, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import * as RaftUi from "@botiverse/raft-ui";
import { extractSproutDeclaration } from "@sprout/compiler/extract";
import type { Diagnostic, V2SurfaceFrame } from "@sprout/core";
import {
  applySharedOp,
  createInitialSnapshot,
  projectSnapshotForViewer,
} from "@sprout/protocol";
import type { ActorIdentity, SharedOpRequest, SharedSnapshot } from "@sprout/protocol";
import { createComponentRegistry } from "@sprout/react/registry";
import type { SproutCatalog } from "@sprout/react/static";
import { SproutView } from "@sprout/react/view";
import type { SproutViewHandle } from "@sprout/react/view";
import type { CommsExpectation } from "./types";

const RAFT_UI_THIN_CATALOG: SproutCatalog = createComponentRegistry({
  version: "raft-ui@1",
  includeHostSecretInput: true,
  components: {
    Avatar: RaftUi.Avatar,
    AvatarFallback: RaftUi.AvatarFallback,
    Badge: RaftUi.Badge,
    Banner: RaftUi.Banner,
    BannerAction: RaftUi.BannerAction,
    BannerDescription: RaftUi.BannerDescription,
    BannerTitle: RaftUi.BannerTitle,
    Button: RaftUi.Button,
    Card: RaftUi.Card,
    CardContent: RaftUi.CardContent,
    CardDescription: RaftUi.CardDescription,
    CardFooter: RaftUi.CardFooter,
    CardHeader: RaftUi.CardHeader,
    CardTitle: RaftUi.CardTitle,
    Checkbox: RaftUi.Checkbox,
    DescriptionDetails: RaftUi.DescriptionDetails,
    DescriptionItem: RaftUi.DescriptionItem,
    DescriptionList: RaftUi.DescriptionList,
    DescriptionTerm: RaftUi.DescriptionTerm,
    EmptyState: RaftUi.EmptyState,
    EmptyStateActions: RaftUi.EmptyStateActions,
    EmptyStateContent: RaftUi.EmptyStateContent,
    EmptyStateDescription: RaftUi.EmptyStateDescription,
    EmptyStateTitle: RaftUi.EmptyStateTitle,
    Input: RaftUi.Input,
    Label: RaftUi.Label,
    Progress: RaftUi.Progress,
    ProgressHeader: RaftUi.ProgressHeader,
    ProgressIndicator: RaftUi.ProgressIndicator,
    ProgressLabel: RaftUi.ProgressLabel,
    ProgressTrack: RaftUi.ProgressTrack,
    ProgressValue: RaftUi.ProgressValue,
    RadioGroup: RaftUi.RadioGroup,
    RadioGroupItem: RaftUi.RadioGroupItem,
    SegmentedControl: RaftUi.SegmentedControl,
    SegmentedControlCount: RaftUi.SegmentedControlCount,
    SegmentedControlItem: RaftUi.SegmentedControlItem,
    SegmentedControlLabel: RaftUi.SegmentedControlLabel,
    Separator: RaftUi.Separator,
    Skeleton: RaftUi.Skeleton,
    Spinner: RaftUi.Spinner,
    Status: RaftUi.Status,
    Switch: RaftUi.Switch,
    Table: RaftUi.Table,
    TableBody: RaftUi.TableBody,
    TableCell: RaftUi.TableCell,
    TableHead: RaftUi.TableHead,
    TableHeader: RaftUi.TableHeader,
    TableRow: RaftUi.TableRow,
    Tabs: RaftUi.Tabs,
    TabsList: RaftUi.TabsList,
    TabsPanel: RaftUi.TabsPanel,
    TabsTab: RaftUi.TabsTab,
    Textarea: RaftUi.Textarea,
  },
}).catalog;

const OPEN_CATALOG: SproutCatalog = {
  version: "open@1",
  componentNames: [],
  policy: {},
  components: {},
};

const HARNESS_ACTOR: ActorIdentity = {
  actorId: "eval_author",
  isAuthor: true,
  isChannelMember: true,
  isAgent: false,
};

interface VerifyRequest {
  source: string;
  theme: "light" | "dark";
  useRaftCatalog?: boolean;
  probeInteraction?: boolean;
  probeComms?: CommsExpectation;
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
  sharedOps: number;
  triggeredWakes: number;
  stageAdvances: number;
  hasWakeRules: boolean;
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
  probeComms: CommsExpectation | undefined,
  getSnapshot: () => { drafts: number; sharedOps: number; wakes: number; stageAdvances: number },
): Promise<{ ok: boolean; detail: string }> {
  const tree = rootEl.querySelector("[data-sprout-content]");
  if (!tree) return { ok: false, detail: "no rendered tree" };

  const beforeText = (tree.textContent ?? "").trim();
  const beforeOps = getSnapshot().sharedOps;
  const actions: string[] = [];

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

  const ACTION_BTN_RE = /(提交|投票|认领|发送|草稿|发布|批准|放行|确认|生成|submit|vote|claim|send|draft|approve|publish|confirm)/i;
  const FILTER_TAB_RE = /^(全部|待认领|已认领|已解决|未解决|已完成|all|open|pending|claimed|resolved|closed)(\s*[(\uff08]\d+[)\uff09])?$/i;

  const isCommsGoalMet = () => {
    if (!probeComms || probeComms === "none") return false;
    const snap = getSnapshot();
    if (probeComms === "draft_only") return snap.drafts > 0;
    if (probeComms === "shared_quiet") return snap.sharedOps > 0;
    if (probeComms === "shared_and_wake") return snap.sharedOps > 0 && snap.wakes > 0;
    if (probeComms === "shared_stage_wake") return snap.stageAdvances > 0 && snap.wakes > 0;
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
    const stageModal = rootEl.querySelector("[data-sprout-stage-confirm]");
    if (stageModal) {
      const confirmBtn = stageModal.querySelector<HTMLButtonElement>("[data-sprout-stage-confirm-ok]");
      confirmBtn?.click();
      actions.push("confirm-stage");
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
    afterSnap.sharedOps > beforeOps;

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
  return <HarnessRunner key={job.id} jobId={job.id} req={job.req} onDone={job.resolve} />;
}

function HarnessRunner({
  jobId,
  req,
  onDone,
}: {
  jobId: number;
  req: VerifyRequest;
  onDone: (res: VerifyResponse) => void;
}) {
  const extracted = useMemo(() => extractSproutDeclaration(req.source), [req.source]);
  const declaration = extracted.ok ? extracted.declaration : null;
  const [storedSnapshot, setStoredSnapshot] = useState<SharedSnapshot | null>(null);
  const [frame, setFrame] = useState<V2SurfaceFrame | null>(null);
  const viewRef = useRef<SproutViewHandle | null>(null);
  const snapshotRef = useRef<SharedSnapshot | null>(null);
  snapshotRef.current = storedSnapshot;

  const viewerSnapshot = useMemo(() => {
    if (!declaration) return undefined;
    const base = storedSnapshot ?? createInitialSnapshot(declaration.shared);
    return projectSnapshotForViewer(declaration.shared, base, {
      viewerId: HARNESS_ACTOR.actorId,
      isAuthor: HARNESS_ACTOR.isAuthor,
      isAgent: HARNESS_ACTOR.isAgent,
    });
  }, [declaration, storedSnapshot]);

  useEffect(() => {
    let cancelled = false;
    const drafts: string[] = [];
    const accumulatedDiags: Diagnostic[] = [];
    const counters = { sharedOps: 0, wakes: 0, stageAdvances: 0 };

    (window as unknown as Record<string, unknown>).__jobCallbacks = {
      onDraft: (t: string) => drafts.push(t),
      onSharedOpResult: (opType: string, wakeCount: number) => {
        counters.sharedOps += 1;
        counters.wakes += wakeCount;
        if (opType === "advance") counters.stageAdvances += 1;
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
        if (
          container?.querySelector("[data-sprout-root] > *") ||
          container?.querySelector("[data-sprout-fallback]")
        ) {
          break;
        }
      }
      await sleep(80);
      if (cancelled) return;

      const stage = document.getElementById("harness-stage")!;
      const fallbackEl = stage.querySelector("[data-sprout-fallback]");
      const errorText = fallbackEl ? (fallbackEl.textContent?.trim() ?? "fallback") : null;
      const mounted = Boolean(stage.querySelector("[data-sprout-root] > *") && !fallbackEl);

      const { overflowIssues, contrastIssues } = mounted
        ? auditLayoutAndContrast(stage, req.theme)
        : { overflowIssues: [], contrastIssues: [] };

      let interactiveOk = false;
      let interactionDetail = "skipped";
      if (mounted && req.probeInteraction) {
        const res = await driveInteractions(stage, req.probeComms, () => ({
          drafts: drafts.length,
          sharedOps: counters.sharedOps,
          wakes: counters.wakes,
          stageAdvances: counters.stageAdvances,
        }));
        interactiveOk = res.ok;
        interactionDetail = res.detail;
      }

      const latestFrame = (window as unknown as Record<string, V2SurfaceFrame | null>).__latestFrame ?? null;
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
        sharedOps: counters.sharedOps,
        triggeredWakes: counters.wakes,
        stageAdvances: counters.stageAdvances,
        hasWakeRules: (declaration?.wake?.length ?? 0) > 0,
      });
    };
    void run();
    return () => {
      cancelled = true;
    };
  }, [declaration, req, onDone]);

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
        <SproutView
          ref={viewRef}
          messageId={`harness_${jobId}`}
          source={req.source}
          catalog={req.useRaftCatalog ? RAFT_UI_THIN_CATALOG : OPEN_CATALOG}
          actor={HARNESS_ACTOR}
          snapshot={viewerSnapshot}
          declaration={declaration}
          theme={req.theme}
          hydrateMode="eager"
          slowCardMs={0}
          confirmIrreversibleStage={false}
          onSharedOp={(wireOp: SharedOpRequest) => {
            if (!declaration) return;
            const base = snapshotRef.current ?? createInitialSnapshot(declaration.shared);
            const applied = applySharedOp(declaration.shared, base, wireOp, {
              actorId: HARNESS_ACTOR.actorId,
              isAuthor: HARNESS_ACTOR.isAuthor,
              isChannelMember: HARNESS_ACTOR.isChannelMember,
              isAgent: HARNESS_ACTOR.isAgent,
              timestamp: Date.now(),
              wakeRules: declaration.wake,
            });
            if (applied.ok) {
              setStoredSnapshot(applied.snapshot);
              const nextViewer = projectSnapshotForViewer(declaration.shared, applied.snapshot, {
                viewerId: HARNESS_ACTOR.actorId,
                isAuthor: HARNESS_ACTOR.isAuthor,
                isAgent: HARNESS_ACTOR.isAgent,
              });
              viewRef.current?.confirmSharedOp(wireOp.opId, nextViewer);
              const cb = (window as unknown as Record<string, { onSharedOpResult?: (t: string, w: number) => void }>).__jobCallbacks;
              cb?.onSharedOpResult?.(wireOp.op.type, applied.triggeredWakes.length);
            } else {
              viewRef.current?.rejectSharedOp(wireOp.opId, applied.code, applied.message, applied.conflict);
            }
          }}
          onDraft={(text) => {
            const cb = (window as unknown as Record<string, { onDraft?: (t: string) => void }>).__jobCallbacks;
            cb?.onDraft?.(text);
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
