/**
 * Real Headless Chromium Playwright Verifier for Suite B & Suite C (Sprout V2).
 * Serves `evals/ax/dist/harness.html` and runs `<SproutView>` across 4 viewport × theme combos.
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { createServer } from "node:http";
import type { Server } from "node:http";
import { dirname, extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Diagnostic, DiagnosticCode } from "@sprout-build/core";
import { requiresDiagnosticAction } from "@sprout-build/core/ax";
import {
  EVAL_RAFT_COMPONENT_NAMES,
  QuickJSSurfaceVerifier,
  evaluateComms,
  verifyQuickJS,
} from "./quickjsVerify";
import type { QuickJSCheckResult, SurfaceVerifier, V2CommsMetrics } from "./quickjsVerify";
import type { CommsExpectation, SurfaceVerificationResult, VerifierMode } from "./types";

export { QuickJSSurfaceVerifier, evaluateComms, verifyQuickJS };
export type { QuickJSCheckResult, SurfaceVerifier, V2CommsMetrics };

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
        `Harness not built at ${join(this.distDir, "harness.html")}. Run \`pnpm --filter @sprout-build/eval-ax build\` first.`,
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
    opts: { useRaftComponents?: boolean; comms?: CommsExpectation } = {},
  ): Promise<SurfaceVerificationResult> {
    const useRaft = Boolean(opts.useRaftComponents);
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
              useRaftComponents: boolean;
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
              useRaftComponents: useRaft,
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
