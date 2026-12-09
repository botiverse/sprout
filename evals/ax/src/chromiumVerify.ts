/**
 * QuickJS + Real Headless Chromium Playwright Verifier for Suite B & Suite C (Sprout V2).
 * Uses `SproutRuntime` (`@sprout/core`) + `<SproutView>` (`@sprout/react/view`) to verify
 * compile, QuickJS V2 render, real DOM interactions, declarative shared/wake/draft host comms
 * (enforcing ORIGIN_DENIED === 0), and WCAG 2.1 alpha-composited contrast + height >= 40px +
 * horizontal overflow (+2px) across 4 viewport x theme combos.
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { createServer } from "node:http";
import type { Server } from "node:http";
import { dirname, extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { SproutRuntime, initEngine } from "@sprout/core";
import type { Diagnostic, DiagnosticCode, V2SurfaceFrame } from "@sprout/core";
import { formatDiagnosticsForAgent, requiresDiagnosticAction } from "@sprout/core/ax";
import {
  applySharedOp,
  createInitialSnapshot,
  projectSnapshotForViewer,
} from "@sprout/protocol";
import type {
  ActorIdentity,
  SharedOpRequest,
  SproutDeclaration,
  VNode,
  VNodeCatalogPolicy,
} from "@sprout/protocol";
import type { CommsExpectation, SurfaceVerificationResult, VerifierMode } from "./types";

const VIEWPORTS: readonly { name: string; width: number; height: number }[] = [
  { name: "desktop", width: 1280, height: 800 },
  { name: "mobile", width: 390, height: 844 },
];

const THEMES: readonly ("light" | "dark")[] = ["light", "dark"];

const EVAL_ACTOR: ActorIdentity = {
  actorId: "eval_author",
  isAuthor: true,
  isChannelMember: true,
  isAgent: false,
};

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".wasm": "application/wasm",
  ".json": "application/json; charset=utf-8",
};

export interface QuickJSCheckResult {
  compileOk: boolean;
  renderOk: boolean;
  frame: V2SurfaceFrame | null;
  declaration: SproutDeclaration | null;
  diagnostics: readonly Diagnostic[];
  diagnosticCodes: readonly DiagnosticCode[];
  diagnosticText: string;
  needsAction: boolean;
  /** Populated when `opts.probeInteraction` is true: true iff dispatching a click/input event changes state/callbacks cleanly. */
  interactionStateChanged: boolean;
}

const EVAL_RAFT_COMPONENT_NAMES = [
  "Avatar", "AvatarFallback", "Badge", "Banner", "BannerAction", "BannerDescription", "BannerTitle",
  "Button", "Card", "CardContent", "CardDescription", "CardFooter", "CardHeader", "CardTitle",
  "Checkbox", "DescriptionDetails", "DescriptionItem", "DescriptionList", "DescriptionTerm",
  "EmptyState", "EmptyStateActions", "EmptyStateContent", "EmptyStateDescription", "EmptyStateTitle",
  "Input", "Label", "Progress", "ProgressHeader", "ProgressIndicator", "ProgressLabel", "ProgressTrack",
  "ProgressValue", "RadioGroup", "RadioGroupItem", "SegmentedControl", "SegmentedControlCount",
  "SegmentedControlItem", "SegmentedControlLabel", "Separator", "Skeleton", "Spinner", "Status",
  "Switch", "Table", "TableBody", "TableCell", "TableHead", "TableHeader", "TableRow",
  "Tabs", "TabsList", "TabsPanel", "TabsTab", "Textarea", "HostSecretInput",
] as const;

function buildCatalogPolicy(componentNames?: readonly string[]): VNodeCatalogPolicy {
  if (!componentNames || componentNames.length === 0) return {};
  const policy: Record<string, { readonly $passthrough: true }> = {};
  for (const name of componentNames) {
    policy[name] = { $passthrough: true };
  }
  return policy;
}

function collectFrameSnapshot(frame: V2SurfaceFrame | null): string {
  if (!frame) return "";
  const parts: string[] = [];
  const walk = (nodes: readonly VNode[] | undefined) => {
    if (!nodes) return;
    for (const n of nodes) {
      if (typeof n === "string") {
        parts.push(n);
      } else {
        parts.push(`<${n.tag}`);
        if (n.props) {
          for (const k of ["value", "checked", "aria-pressed", "aria-selected"]) {
            if (n.props[k] !== undefined) parts.push(`${k}=${String(n.props[k])}`);
          }
        }
        parts.push(">");
        walk(n.children);
        if (n.slots) {
          for (const slotNodes of Object.values(n.slots)) walk(slotNodes);
        }
      }
    }
  };
  walk(frame.root);
  return parts.join("|");
}

function collectInteractiveTargets(
  frame: V2SurfaceFrame | null,
): { eventName: string; handlerId: string; currentValue?: string }[] {
  const targets: { eventName: string; handlerId: string; currentValue?: string }[] = [];
  if (!frame) return targets;
  const walk = (nodes: readonly VNode[] | undefined) => {
    if (!nodes) return;
    for (const n of nodes) {
      if (typeof n === "string") continue;
      const ev = n.events;
      if (ev) {
        const curVal =
          n.props && (typeof n.props.value === "string" || typeof n.props.value === "number")
            ? String(n.props.value)
            : undefined;
        for (const eventName of ["click", "change", "input", "submit", "valueChange", "checkedChange"]) {
          if (typeof ev[eventName] === "string") {
            targets.push({ eventName, handlerId: ev[eventName]!, currentValue: curVal });
          }
        }
      }
      walk(n.children);
      if (n.slots) {
        for (const slotNodes of Object.values(n.slots)) walk(slotNodes);
      }
    }
  };
  walk(frame.root);
  return targets;
}

/** Fast deterministic QuickJS V2 compile + render verification (plus optional simulated click/input probe). */
export async function verifyQuickJS(
  source: string,
  opts: { componentNames?: readonly string[]; probeInteraction?: boolean } = {},
): Promise<QuickJSCheckResult> {
  await initEngine();
  let callbackCount = 0;
  let storedSnapshot: ReturnType<typeof createInitialSnapshot> | null = null;
  let activeDecl: SproutDeclaration | null = null;
  let runtimeRef: SproutRuntime | null = null;

  const catalog = buildCatalogPolicy(opts.componentNames);
  const runtime = new SproutRuntime({
    messageId: "eval_qjs",
    catalog,
    catalogVersion: opts.componentNames && opts.componentNames.length > 0 ? "raft-ui@1" : "open@1",
    actor: EVAL_ACTOR,
    pool: null,
    callbacks: {
      onDraft: () => {
        callbackCount += 1;
      },
      onSharedOp: (wireOp: SharedOpRequest) => {
        callbackCount += 1;
        if (!activeDecl) return;
        const base = storedSnapshot ?? createInitialSnapshot(activeDecl.shared);
        const applied = applySharedOp(activeDecl.shared, base, wireOp, {
          actorId: EVAL_ACTOR.actorId,
          isAuthor: EVAL_ACTOR.isAuthor,
          isChannelMember: EVAL_ACTOR.isChannelMember,
          isAgent: EVAL_ACTOR.isAgent,
          timestamp: Date.now(),
          wakeRules: activeDecl.wake,
        });
        if (applied.ok) {
          storedSnapshot = applied.snapshot;
          const viewer = projectSnapshotForViewer(activeDecl.shared, applied.snapshot, {
            viewerId: EVAL_ACTOR.actorId,
            isAuthor: EVAL_ACTOR.isAuthor,
            isAgent: EVAL_ACTOR.isAgent,
          });
          runtimeRef?.confirmSharedOp(wireOp.opId, viewer);
        }
      },
    },
  });
  runtimeRef = runtime;
  try {
    const res = runtime.updateSource(source, { streaming: false });
    activeDecl = res.declaration;
    let rendered = Boolean(res.frame && res.frame.root !== null && !res.error);
    const diagnostics: Diagnostic[] = [...res.diagnostics];
    const codes: DiagnosticCode[] = [
      ...(res.error ? [res.error.code] : []),
      ...diagnostics.map((d) => d.code),
    ];

    let interactionStateChanged = false;
    if (rendered && opts.probeInteraction && res.frame) {
      const beforeSnap = collectFrameSnapshot(res.frame);
      const targets = collectInteractiveTargets(res.frame).slice(0, 6);
      for (const t of targets) {
        const isNumeric = t.currentValue !== undefined && /^-?\d+(\.\d+)?$/.test(t.currentValue.trim());
        const nextVal = isNumeric ? String(Number(t.currentValue) + 50) : "Alice";
        const payload =
          t.eventName === "click"
            ? { $event: { type: "click" } }
            : t.eventName === "submit"
              ? { $event: { type: "submit" } }
              : t.eventName === "valueChange"
                ? nextVal
                : t.eventName === "checkedChange"
                  ? true
                  : { $event: { type: t.eventName, value: nextVal, checked: true } };
        const disp = runtime.dispatch(t.handlerId, [payload]);
        if (disp.diagnostics.length > 0) {
          for (const d of disp.diagnostics) {
            diagnostics.push(d);
            codes.push(d.code);
          }
        }
        if (disp.error) {
          codes.push(disp.error.code);
          rendered = false;
          continue;
        }
        const afterSnap = collectFrameSnapshot(disp.frame ?? res.frame);
        if (afterSnap !== beforeSnap || callbackCount > 0) {
          interactionStateChanged = true;
          break;
        }
      }
    }

    const compileOk = !codes.includes("COMPILE_ERROR");
    const diagnosticText = formatDiagnosticsForAgent(
      { rendered, error: res.error, diagnostics },
      {
        componentNames: opts.componentNames,
        catalogPolicy: catalog,
        sharedNames: Object.keys(res.declaration.shared),
        source,
      },
    );
    const needsAction = !rendered || requiresDiagnosticAction(codes);
    return {
      compileOk,
      renderOk: rendered,
      frame: res.frame,
      declaration: res.declaration,
      diagnostics,
      diagnosticCodes: codes,
      diagnosticText,
      needsAction,
      interactionStateChanged,
    };
  } finally {
    runtime.dispose();
  }
}

export interface V2CommsMetrics {
  readonly drafts: readonly string[];
  readonly sharedOps: number;
  readonly triggeredWakes: number;
  readonly stageAdvances: number;
  readonly hasWakeRules: boolean;
}

export function evaluateComms(
  expectation: CommsExpectation,
  metrics: V2CommsMetrics,
  originDeniedCount = 0,
): { ok: boolean; detail: string } {
  if (originDeniedCount > 0) {
    return {
      ok: false,
      detail: `originDenied=${originDeniedCount} drafts=${metrics.drafts.length} sharedOps=${metrics.sharedOps} wakes=${metrics.triggeredWakes}`,
    };
  }
  if (expectation === "none") return { ok: true, detail: "n/a" };

  const hasDraft = metrics.drafts.some((d) => d.trim().length > 0);
  if (expectation === "draft_only") {
    const ok = hasDraft && metrics.sharedOps === 0 && !metrics.hasWakeRules;
    return { ok, detail: `drafts=${metrics.drafts.length} sharedOps=${metrics.sharedOps} hasWake=${String(metrics.hasWakeRules)}` };
  }
  if (expectation === "shared_quiet") {
    const ok = metrics.sharedOps > 0 && !metrics.hasWakeRules && metrics.triggeredWakes === 0;
    return { ok, detail: `sharedOps=${metrics.sharedOps} hasWake=${String(metrics.hasWakeRules)} wakes=${metrics.triggeredWakes}` };
  }
  if (expectation === "shared_and_wake") {
    const ok = metrics.sharedOps > 0 && metrics.hasWakeRules && metrics.triggeredWakes > 0;
    return { ok, detail: `sharedOps=${metrics.sharedOps} hasWake=${String(metrics.hasWakeRules)} wakes=${metrics.triggeredWakes}` };
  }
  // shared_stage_wake
  const ok = metrics.stageAdvances > 0 && metrics.hasWakeRules && metrics.triggeredWakes > 0;
  return {
    ok,
    detail: `stageAdvances=${metrics.stageAdvances} hasWake=${String(metrics.hasWakeRules)} wakes=${metrics.triggeredWakes}`,
  };
}

function findChromiumExecutable(): string | undefined {
  if (process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE && existsSync(process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE)) {
    return process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE;
  }
  const cacheDir = join(process.env.HOME ?? "/root", ".cache/ms-playwright");
  if (existsSync(cacheDir)) {
    const dirs = readdirSync(cacheDir)
      .filter((d) => d.startsWith("chromium-"))
      .sort()
      .reverse();
    for (const d of dirs) {
      const candidate = join(cacheDir, d, "chrome-linux", "chrome");
      if (existsSync(candidate)) return candidate;
    }
  }
  return undefined;
}

interface PlaywrightBrowser {
  newPage(opts?: { viewport?: { width: number; height: number } }): Promise<PlaywrightPage>;
  close(): Promise<void>;
}

interface PlaywrightPage {
  setViewportSize(size: { width: number; height: number }): Promise<void>;
  goto(url: string, opts?: { waitUntil?: string }): Promise<unknown>;
  waitForFunction(fn: string, arg?: unknown, opts?: { timeout?: number }): Promise<unknown>;
  evaluate<T, A>(fn: (arg: A) => Promise<T> | T, arg: A): Promise<T>;
  close(): Promise<void>;
}

async function loadPlaywright(): Promise<{
  chromium: { launch(opts: Record<string, unknown>): Promise<PlaywrightBrowser> };
}> {
  const candidates = [
    process.env.PLAYWRIGHT_MODULE,
    "playwright",
    join(process.env.HOME ?? "/root", ".hermes/hermes-agent/node_modules/playwright/index.js"),
  ].filter((x): x is string => Boolean(x));

  for (const mod of candidates) {
    try {
      const loaded = (await import(mod)) as {
        chromium?: { launch(opts: Record<string, unknown>): Promise<PlaywrightBrowser> };
        default?: { chromium?: { launch(opts: Record<string, unknown>): Promise<PlaywrightBrowser> } };
      };
      const chromium = loaded.chromium ?? loaded.default?.chromium;
      if (chromium) return { chromium };
    } catch {
      // Try next candidate.
    }
  }
  throw new Error(
    "Playwright not found. Install `playwright` or set PLAYWRIGHT_MODULE=/path/to/playwright/index.js.",
  );
}

interface HarnessBrowserResult {
  mounted: boolean;
  errorText: string | null;
  diagnostics: readonly Diagnostic[];
  nodeCount: number;
  overflowIssues: string[];
  contrastIssues: { text: string; ratio: number; required: number; fg: string; bg: string }[];
  interactiveOk: boolean;
  interactionDetail: string;
  drafts: string[];
  sharedOps: number;
  triggeredWakes: number;
  stageAdvances: number;
  hasWakeRules: boolean;
}

export interface SurfaceVerifier {
  readonly mode: VerifierMode;
  verify(
    source: string,
    opts?: {
      useRaftCatalog?: boolean;
      comms?: CommsExpectation;
    },
  ): Promise<SurfaceVerificationResult>;
  close(): Promise<void>;
}

/**
 * Full headless Chromium verifier serving `evals/ax/dist/harness.html`.
 * Serializes page runs cleanly while keeping one persistent browser + HTTP server warm.
 */
export class ChromiumSurfaceVerifier implements SurfaceVerifier {
  readonly mode: VerifierMode = "chromium";
  private server: Server | null = null;
  private baseUrl = "";
  private browser: PlaywrightBrowser | null = null;
  private page: PlaywrightPage | null = null;
  private queue: Promise<unknown> = Promise.resolve();
  private readonly distDir: string;

  constructor(distDir?: string) {
    this.distDir = distDir ?? resolve(dirname(fileURLToPath(import.meta.url)), "../dist");
  }

  private async ensureReady(): Promise<void> {
    if (this.browser && this.page && this.server) return;
    if (!existsSync(join(this.distDir, "harness.html"))) {
      throw new Error(
        `Harness not built at ${join(this.distDir, "harness.html")}. Run \`pnpm --filter @sprout/eval-ax build\` first.`,
      );
    }
    this.server = createServer((req, res) => {
      const pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
      const rel = pathname === "/" ? "harness.html" : pathname.replace(/^\/+/, "");
      const target = resolve(this.distDir, rel);
      if (target.startsWith(this.distDir) && existsSync(target) && statSync(target).isFile()) {
        const data = readFileSync(target);
        res.writeHead(200, {
          "Content-Type": MIME[extname(target)] ?? "application/octet-stream",
          "Content-Length": data.length,
        });
        res.end(data);
        return;
      }
      res.writeHead(404).end("Not found");
    });

    await new Promise<void>((resolveListen, reject) => {
      this.server!.once("error", reject);
      this.server!.listen(0, "127.0.0.1", () => {
        const addr = this.server!.address();
        const port = typeof addr === "object" && addr ? addr.port : 0;
        this.baseUrl = `http://127.0.0.1:${port}`;
        resolveListen();
      });
    });

    const { chromium } = await loadPlaywright();
    const executablePath = findChromiumExecutable();
    this.browser = await chromium.launch({
      headless: true,
      ...(executablePath ? { executablePath } : {}),
    });
    this.page = await this.browser.newPage({ viewport: { width: 1280, height: 800 } });
    await this.page.goto(`${this.baseUrl}/harness.html`, { waitUntil: "networkidle" });
    await this.page.waitForFunction("typeof window.__verifySprout === 'function'", undefined, { timeout: 15000 });
  }

  async verify(
    source: string,
    opts: { useRaftCatalog?: boolean; comms?: CommsExpectation } = {},
  ): Promise<SurfaceVerificationResult> {
    const useRaft = Boolean(opts.useRaftCatalog);
    const comms = opts.comms ?? "none";
    const qjs = await verifyQuickJS(source, {
      componentNames: useRaft ? EVAL_RAFT_COMPONENT_NAMES : [],
    });

    if (!qjs.renderOk) {
      return {
        mode: "chromium",
        compileOk: qjs.compileOk,
        renderOk: false,
        interactiveOk: false,
        layoutContrastOk: false,
        commsOk: false,
        needsAction: true,
        allPassed: false,
        diagnosticText: qjs.diagnosticText,
        diagnosticCodes: qjs.diagnosticCodes,
        contrastFailures: [],
        overflowFailures: [],
        interactionDetail: "did-not-render",
        commsDetail: "did-not-render",
      };
    }

    const runBrowser = async (): Promise<SurfaceVerificationResult> => {
      await this.ensureReady();
      const page = this.page!;
      const contrastFailures: string[] = [];
      const overflowFailures: string[] = [];
      const mergedCodes = new Set<DiagnosticCode>(qjs.diagnosticCodes);
      let browserOriginDeniedCount = qjs.diagnosticCodes.filter((c) => c === "ORIGIN_DENIED").length;
      let interactiveOk = false;
      let interactionDetail = "not-run";
      let commsMetrics: V2CommsMetrics = {
        drafts: [],
        sharedOps: 0,
        triggeredWakes: 0,
        stageAdvances: 0,
        hasWakeRules: (qjs.declaration?.wake?.length ?? 0) > 0,
      };
      let allMounted = true;

      for (const vp of VIEWPORTS) {
        await page.setViewportSize({ width: vp.width, height: vp.height });
        for (const theme of THEMES) {
          const isPrimary = vp.name === "desktop" && theme === "light";
          const res = await page.evaluate<
            HarnessBrowserResult,
            {
              source: string;
              theme: "light" | "dark";
              useRaftCatalog: boolean;
              probeInteraction: boolean;
              probeComms: CommsExpectation;
            }
          >(
            async (arg) => {
              const fn = (window as unknown as { __verifySprout: (r: typeof arg) => Promise<HarnessBrowserResult> })
                .__verifySprout;
              return await fn(arg);
            },
            {
              source,
              theme,
              useRaftCatalog: useRaft,
              probeInteraction: isPrimary,
              probeComms: isPrimary ? comms : "none",
            },
          );

          if (!res.mounted) allMounted = false;
          for (const d of res.diagnostics ?? []) {
            mergedCodes.add(d.code);
            if (d.code === "ORIGIN_DENIED") browserOriginDeniedCount += 1;
          }
          for (const issue of res.overflowIssues) {
            overflowFailures.push(`[${vp.name}/${theme}] ${issue}`);
          }
          for (const ci of res.contrastIssues) {
            contrastFailures.push(
              `[${vp.name}/${theme}] "${ci.text}" ratio=${ci.ratio} (<${ci.required}) ${ci.fg} on ${ci.bg}`,
            );
          }
          if (isPrimary) {
            interactiveOk = res.interactiveOk;
            interactionDetail = res.interactionDetail;
            commsMetrics = {
              drafts: res.drafts,
              sharedOps: res.sharedOps,
              triggeredWakes: res.triggeredWakes,
              stageAdvances: res.stageAdvances,
              hasWakeRules: res.hasWakeRules,
            };
          }
        }
      }

      const allCodes = [...mergedCodes];
      const hasSecurityOrOriginViolation =
        allCodes.includes("ORIGIN_DENIED") ||
        allCodes.includes("TAG_BLOCKED") ||
        allCodes.includes("RESOURCE_BLOCKED");

      const renderOk = qjs.renderOk && allMounted && !hasSecurityOrOriginViolation;
      const layoutContrastOk = allMounted && contrastFailures.length === 0 && overflowFailures.length === 0;
      const commsRes = evaluateComms(comms, commsMetrics, browserOriginDeniedCount);
      const needsAction = !qjs.renderOk || !allMounted || requiresDiagnosticAction(allCodes);
      const allPassed =
        qjs.compileOk &&
        renderOk &&
        !needsAction &&
        !hasSecurityOrOriginViolation &&
        interactiveOk &&
        layoutContrastOk &&
        commsRes.ok;

      return {
        mode: "chromium",
        compileOk: qjs.compileOk,
        renderOk,
        interactiveOk,
        layoutContrastOk,
        commsOk: commsRes.ok,
        needsAction,
        allPassed,
        diagnosticText: qjs.diagnosticText,
        diagnosticCodes: allCodes,
        contrastFailures,
        overflowFailures,
        interactionDetail,
        commsDetail: commsRes.detail,
      };
    };

    const next = this.queue.then(runBrowser, runBrowser);
    this.queue = next.catch(() => {});
    return next;
  }

  async close(): Promise<void> {
    if (this.page) await this.page.close().catch(() => {});
    if (this.browser) await this.browser.close().catch(() => {});
    if (this.server) await new Promise<void>((r) => this.server!.close(() => r()));
    this.page = null;
    this.browser = null;
    this.server = null;
  }
}

/**
 * Lightweight QuickJS-only V2 verifier for fast offline tests (`--no-chromium`).
 * Explicitly reports `interactiveOk = null` and `layoutContrastOk = null` (rendered as `n/a`).
 */
export class QuickJSSurfaceVerifier implements SurfaceVerifier {
  readonly mode: VerifierMode = "quickjs-only";

  async verify(
    source: string,
    opts: { useRaftCatalog?: boolean; comms?: CommsExpectation } = {},
  ): Promise<SurfaceVerificationResult> {
    const qjs = await verifyQuickJS(source, {
      componentNames: opts.useRaftCatalog ? EVAL_RAFT_COMPONENT_NAMES : [],
    });
    const comms = opts.comms ?? "none";
    const hasOriginDenied = qjs.diagnosticCodes.includes("ORIGIN_DENIED");
    const hasSecurityStrip =
      qjs.diagnosticCodes.includes("TAG_BLOCKED") || qjs.diagnosticCodes.includes("RESOURCE_BLOCKED");

    const decl = qjs.declaration;
    const sharedSpecs = decl ? Object.values(decl.shared) : [];
    const hasShared = sharedSpecs.length > 0 && /\buseShared\s*\(/.test(source);
    const hasStage = sharedSpecs.some((s) => s.kind === "stage");
    const hasWake = (decl?.wake?.length ?? 0) > 0;

    const commsOk = hasOriginDenied
      ? false
      : comms === "none"
        ? true
        : comms === "draft_only"
          ? /host\.chat\.draft\s*\(/.test(source) && !hasWake
          : comms === "shared_quiet"
            ? hasShared && !hasWake
            : comms === "shared_and_wake"
              ? hasShared && hasWake
              : hasShared && hasStage && hasWake;

    const renderOk = qjs.renderOk && !hasOriginDenied && !hasSecurityStrip;
    const allPassed = qjs.compileOk && renderOk && !qjs.needsAction && commsOk;
    return {
      mode: "quickjs-only",
      compileOk: qjs.compileOk,
      renderOk,
      interactiveOk: null,
      layoutContrastOk: null,
      commsOk,
      needsAction: qjs.needsAction,
      allPassed,
      diagnosticText: qjs.diagnosticText,
      diagnosticCodes: qjs.diagnosticCodes,
      contrastFailures: [],
      overflowFailures: [],
      interactionDetail: "n/a (quickjs-only)",
      commsDetail: hasOriginDenied ? "originDenied=1" : commsOk ? "static-match" : "static-mismatch",
    };
  }

  async close(): Promise<void> {}
}
