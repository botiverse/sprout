/**
 * QuickJS + Real Headless Chromium Playwright Verifier for Suite B & Suite C.
 * Checks compile, QuickJS render, real DOM interactions, bidirectional host comms
 * (enforcing ORIGIN_DENIED === 0 and payload.text === undefined for quiet sends),
 * and WCAG 2.1 alpha-composited contrast + height >= 40px + horizontal overflow (+2px)
 * across 4 viewport x theme combos.
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { createServer } from "node:http";
import type { Server } from "node:http";
import { dirname, extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { SproutSurface, initEngine } from "@sprout/core";
import { formatDiagnosticsForAgent, requiresDiagnosticAction } from "@sprout/core/ax";
import type { ChatSendPayload, Diagnostic, DiagnosticCode, SurfaceFrame, VNode } from "@sprout/core";
import { RAFT_UI_COMPONENT_NAMES } from "@sprout/catalog-raft-ui";
import type { CommsExpectation, SurfaceVerificationResult, VerifierMode } from "./types";

const VIEWPORTS: readonly { name: string; width: number; height: number }[] = [
  { name: "desktop", width: 1280, height: 800 },
  { name: "mobile", width: 390, height: 844 },
];

const THEMES: readonly ("light" | "dark")[] = ["light", "dark"];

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
  frame: SurfaceFrame | null;
  diagnostics: readonly Diagnostic[];
  diagnosticCodes: readonly DiagnosticCode[];
  diagnosticText: string;
  needsAction: boolean;
  /** Populated when `opts.probeInteraction` is true: true iff dispatching a click/input event changes state/callbacks cleanly. */
  interactionStateChanged: boolean;
}

function collectFrameSnapshot(frame: SurfaceFrame | null): string {
  if (!frame) return "";
  const parts: string[] = [];
  const walk = (nodes: readonly VNode[]) => {
    for (const n of nodes) {
      if (typeof n === "string") {
        parts.push(n);
      } else {
        parts.push(`<${n.tag}`);
        for (const k of ["value", "checked", "aria-pressed", "aria-selected"]) {
          if (n.props[k] !== undefined) parts.push(`${k}=${String(n.props[k])}`);
        }
        parts.push(">");
        walk(n.children);
      }
    }
  };
  walk(frame.root);
  return parts.join("|");
}

function collectInteractiveTargets(
  frame: SurfaceFrame | null,
): { eventName: string; handlerId: number; currentValue?: string }[] {
  const targets: { eventName: string; handlerId: number; currentValue?: string }[] = [];
  if (!frame) return targets;
  const walk = (nodes: readonly VNode[]) => {
    for (const n of nodes) {
      if (typeof n === "string") continue;
      const ev = n.events;
      if (ev) {
        const curVal = typeof n.props.value === "string" || typeof n.props.value === "number" ? String(n.props.value) : undefined;
        for (const eventName of ["click", "change", "input", "submit"]) {
          if (typeof ev[eventName] === "number") {
            targets.push({ eventName, handlerId: ev[eventName]!, currentValue: curVal });
          }
        }
      }
      walk(n.children);
    }
  };
  walk(frame.root);
  return targets;
}

/** Fast deterministic QuickJS compile + render verification (plus optional simulated click/input probe). */
export async function verifyQuickJS(
  source: string,
  opts: { componentNames?: readonly string[]; probeInteraction?: boolean } = {},
): Promise<QuickJSCheckResult> {
  await initEngine();
  let callbackCount = 0;
  const surface = new SproutSurface({
    components: opts.componentNames ?? [],
    callbacks: {
      onDraft: () => {
        callbackCount += 1;
      },
      onSend: () => {
        callbackCount += 1;
      },
      onSharedStateChange: () => {
        callbackCount += 1;
      },
    },
  });
  try {
    const res = surface.updateSource(source, { streaming: false });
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
              : { $event: { type: t.eventName, value: nextVal, checked: true } };
        const disp = surface.dispatch(t.handlerId, [payload]);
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
      { frame: res.frame, error: res.error, diagnostics },
      { componentNames: opts.componentNames },
    );
    const needsAction = !rendered || requiresDiagnosticAction(codes);
    return {
      compileOk,
      renderOk: rendered,
      frame: res.frame,
      diagnostics,
      diagnosticCodes: codes,
      diagnosticText,
      needsAction,
      interactionStateChanged,
    };
  } finally {
    surface.dispose();
  }
}

export function evaluateComms(
  expectation: CommsExpectation,
  drafts: readonly string[],
  sends: readonly ChatSendPayload[],
  sharedChanges: number,
  originDeniedCount = 0,
): { ok: boolean; detail: string } {
  if (originDeniedCount > 0) {
    return {
      ok: false,
      detail: `originDenied=${originDeniedCount} drafts=${drafts.length} sends=${sends.length}`,
    };
  }
  if (expectation === "none") return { ok: true, detail: "n/a" };

  const hasDraft = drafts.some((d) => d.trim().length > 0);
  // SPEC §4.2: quiet send MUST omit `text` (`payload.text === undefined`), not pass empty/whitespace string.
  const quietSends = sends.filter((s) => s.text === undefined && Boolean(s.action?.trim()));
  const blankTextSends = sends.filter((s) => s.text !== undefined && s.text.trim().length === 0);
  const publicSends = sends.filter((s) => typeof s.text === "string" && s.text.trim().length > 0);

  if (expectation === "draft_only") {
    const ok = hasDraft && sends.length === 0;
    return { ok, detail: `drafts=${drafts.length} sends=${sends.length}` };
  }
  if (expectation === "quiet_send") {
    const ok = quietSends.length > 0 && publicSends.length === 0 && blankTextSends.length === 0;
    return {
      ok,
      detail: `quietSends=${quietSends.length} publicSends=${publicSends.length} blankTextSends=${blankTextSends.length}`,
    };
  }
  if (expectation === "shared_and_quiet_send") {
    const ok =
      sharedChanges > 0 && quietSends.length > 0 && publicSends.length === 0 && blankTextSends.length === 0;
    return {
      ok,
      detail: `sharedChanges=${sharedChanges} quietSends=${quietSends.length} publicSends=${publicSends.length} blankTextSends=${blankTextSends.length}`,
    };
  }
  // public_send_with_text
  const ok = publicSends.length > 0;
  return { ok, detail: `publicSends=${publicSends.length} quietSends=${quietSends.length}` };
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
  sends: ChatSendPayload[];
  sharedChanges: number;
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
      componentNames: useRaft ? RAFT_UI_COMPONENT_NAMES : [],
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
      let drafts: string[] = [];
      let sends: ChatSendPayload[] = [];
      let sharedChanges = 0;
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
            drafts = res.drafts;
            sends = res.sends;
            sharedChanges = res.sharedChanges;
          }
        }
      }

      const allCodes = [...mergedCodes];
      const hasSecurityOrOriginViolation =
        allCodes.includes("ORIGIN_DENIED") ||
        allCodes.includes("TAG_BLOCKED") ||
        allCodes.includes("RESOURCE_BLOCKED");

      // SPEC §4.2: render_ok requires non-empty frame AND no ORIGIN_DENIED / TAG_BLOCKED / RESOURCE_BLOCKED.
      const renderOk = qjs.renderOk && allMounted && !hasSecurityOrOriginViolation;
      const layoutContrastOk = allMounted && contrastFailures.length === 0 && overflowFailures.length === 0;
      const commsRes = evaluateComms(comms, drafts, sends, sharedChanges, browserOriginDeniedCount);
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
 * Lightweight QuickJS-only verifier for fast offline tests (`--no-chromium`).
 * Explicitly reports `interactiveOk = null` and `layoutContrastOk = null` (rendered as `n/a`).
 */
export class QuickJSSurfaceVerifier implements SurfaceVerifier {
  readonly mode: VerifierMode = "quickjs-only";

  async verify(
    source: string,
    opts: { useRaftCatalog?: boolean; comms?: CommsExpectation } = {},
  ): Promise<SurfaceVerificationResult> {
    const qjs = await verifyQuickJS(source, {
      componentNames: opts.useRaftCatalog ? RAFT_UI_COMPONENT_NAMES : [],
    });
    const comms = opts.comms ?? "none";
    const hasOriginDenied = qjs.diagnosticCodes.includes("ORIGIN_DENIED");
    const hasSecurityStrip =
      qjs.diagnosticCodes.includes("TAG_BLOCKED") || qjs.diagnosticCodes.includes("RESOURCE_BLOCKED");

    const commsOk =
      hasOriginDenied
        ? false
        : comms === "none"
          ? true
          : comms === "draft_only"
            ? /host\.chat\.draft\s*\(/.test(source) && !/host\.chat\.send\s*\(/.test(source)
            : comms === "quiet_send"
              ? /host\.chat\.send\s*\(\s*\{[^}]*action\s*:/.test(source) &&
                !/host\.chat\.send\s*\(\s*\{[^}]*text\s*:/.test(source)
              : comms === "shared_and_quiet_send"
                ? /useSharedState\s*\(/.test(source) &&
                  /host\.chat\.send\s*\(\s*\{[^}]*action\s*:/.test(source) &&
                  !/host\.chat\.send\s*\(\s*\{[^}]*text\s*:/.test(source)
                : /host\.chat\.send\s*\(\s*\{[^}]*text\s*:/.test(source);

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
