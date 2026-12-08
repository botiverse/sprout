/**
 * Phase 1E Pre-Send Self-Check Tool (`selfCheckSprout`):
 * Lets an authoring Agent verify a Sprout TSX component before sending it to users:
 * - Static header extraction & strict compile (`@sprout/compiler`)
 * - Optional parallel Multi-CDN / Local Mirror module prefetch
 * - Isolated QuickJS sandbox execution & strict VNode sanitization
 * - Optional interactive click probe (verifying controls are live, not dead mockups)
 * - Same-source `SemanticView` preview + structured `formatDiagnosticsForAgent` output
 * - Deterministic workload telemetry (node count, tree depth, memory bytes, render ms)
 * - Optional host-provided visual screenshot hook (e.g. headless Chromium 390px/780px PNGs)
 */
import { compileSprout } from "@sprout/compiler";
import type { ImportDescriptor } from "@sprout/compiler";
import type {
  ActorIdentity,
  SproutDeclaration,
  VElement,
  VNode,
  VNodeCatalogPolicy,
  ViewerSnapshot,
} from "@sprout/protocol";
import {
  formatDiagnosticsForAgent,
  formatSemanticView,
  requiresDiagnosticAction,
} from "./ax";
import type { HostManifest, SemanticView } from "./ax";
import type { ModulePolicy, ModuleResolver } from "./modules";
import { SproutRuntime } from "./runtime";
import { initEngine } from "./sandbox";
import type { Diagnostic } from "./types";
import type { V2SurfaceFrame } from "./vnodeSanitize";

export interface SelfCheckVisualArtifact {
  readonly viewport: string;
  readonly colorScheme: "light" | "dark";
  readonly mimeType: "image/png" | "image/webp";
  readonly data: Uint8Array | string;
  readonly overflowX?: boolean;
  readonly contrastIssues?: readonly string[];
}

export interface SelfCheckSproutOptions {
  readonly source: string;
  readonly manifest?: HostManifest;
  readonly catalog?: VNodeCatalogPolicy;
  readonly catalogVersion?: string;
  readonly actor?: ActorIdentity;
  readonly snapshot?: ViewerSnapshot;
  readonly modulePolicy?: ModulePolicy;
  readonly moduleResolver?: ModuleResolver;
  /** Click up to `maxProbeClicks` buttons/interactive elements to verify live state changes. Default: true. */
  readonly probeInteractions?: boolean;
  readonly maxProbeClicks?: number;
  readonly docsHint?: string;
  readonly resubmitHint?: string;
  /** Optional host visual renderer (e.g. Playwright/Chromium) returning compact PNG/WebP captures. */
  readonly captureVisuals?: (
    frame: V2SurfaceFrame,
    meta: { readonly declaration: SproutDeclaration; readonly source: string },
  ) => Promise<readonly SelfCheckVisualArtifact[]>;
}

export interface SelfCheckInteractionReport {
  readonly probedCount: number;
  readonly changedFrameCount: number;
  readonly sharedOpsEmitted: number;
  readonly hostActionsEmitted: number;
  readonly errors: readonly Diagnostic[];
}

export interface SelfCheckResult {
  readonly ok: boolean;
  readonly rendered: boolean;
  readonly needsAction: boolean;
  readonly frame: V2SurfaceFrame | null;
  readonly declaration: SproutDeclaration;
  readonly imports: readonly ImportDescriptor[];
  readonly diagnostics: readonly Diagnostic[];
  readonly diagnosticText: string;
  readonly semanticView: SemanticView;
  readonly semanticText: string;
  readonly interaction: SelfCheckInteractionReport;
  readonly visuals?: readonly SelfCheckVisualArtifact[];
  readonly metrics: {
    readonly renderMs: number;
    readonly nodes: number;
    readonly maxDepth: number;
    readonly memoryUsedBytes: number;
    readonly memoryLimitBytes: number;
  };
}

const DEFAULT_SELF_CHECK_ACTOR: ActorIdentity = {
  actorId: "self_check_author",
  isAuthor: true,
  isAgent: true,
  isChannelMember: true,
};

function collectClickableHandlerIds(nodes: readonly VNode[], out: string[], limit: number): void {
  for (const node of nodes) {
    if (out.length >= limit) return;
    if (typeof node === "string") continue;
    const el = node as VElement;
    if (el.events?.click && !out.includes(el.events.click)) {
      out.push(el.events.click);
    }
    if (el.slots) {
      for (const slotList of Object.values(el.slots)) {
        collectClickableHandlerIds(slotList, out, limit);
      }
    }
    if (el.children) {
      collectClickableHandlerIds(el.children, out, limit);
    }
  }
}

export async function selfCheckSprout(
  options: SelfCheckSproutOptions,
): Promise<SelfCheckResult> {
  await initEngine();

  const catalog: VNodeCatalogPolicy =
    options.catalog ?? options.manifest?.catalogPolicy ?? {};
  const catalogVersion =
    options.catalogVersion ?? options.manifest?.catalogVersion ?? "open@1";
  const actor = options.actor ?? DEFAULT_SELF_CHECK_ACTOR;

  let sharedOpsEmitted = 0;
  let hostActionsEmitted = 0;

  const runtime = new SproutRuntime({
    messageId: "self_check",
    scopeId: "sc_",
    catalog,
    catalogVersion,
    manifest: options.manifest,
    modulePolicy: options.modulePolicy,
    actor,
    snapshot: options.snapshot,
    pool: null,
    isolated: true,
    callbacks: {
      onSharedOp: () => {
        sharedOpsEmitted++;
      },
      onHostAction: () => {
        hostActionsEmitted++;
      },
      onDraft: () => {
        hostActionsEmitted++;
      },
      onOpenLink: () => {
        hostActionsEmitted++;
      },
    },
  });

  try {
    const prefetchDiags: Diagnostic[] = [];
    const precompiled = compileSprout(options.source);
    const precompiledImports = precompiled.imports ?? [];
    if (
      precompiledImports.length > 0 &&
      (options.moduleResolver || options.modulePolicy)
    ) {
      const prefetched = await runtime.prefetchModules(
        options.moduleResolver ?? options.modulePolicy,
        precompiledImports,
      );
      prefetchDiags.push(...prefetched.diagnostics);
    }

    const t0 = performance.now();
    const res = runtime.updateSource(options.source);
    const renderMs = performance.now() - t0;
    const mem = runtime.memory();

    const interactionErrors: Diagnostic[] = [];
    let probedCount = 0;
    let changedFrameCount = 0;

    if (res.frame && !res.error && options.probeInteractions !== false) {
      const maxClicks = Math.max(0, options.maxProbeClicks ?? 6);
      const clickHandlers: string[] = [];
      collectClickableHandlerIds(res.frame.root, clickHandlers, maxClicks);
      let prevRootJson = JSON.stringify(res.frame.root);
      for (const hid of clickHandlers) {
        probedCount++;
        const clickRes = runtime.dispatch(hid, [{ $event: { isTrusted: true } }]);
        if (clickRes.error) {
          interactionErrors.push({
            code: clickRes.error.code,
            message: clickRes.error.message,
            ...(clickRes.error.line !== undefined
              ? { line: clickRes.error.line, column: clickRes.error.column }
              : {}),
          });
        }
        for (const d of clickRes.diagnostics) {
          if (d.code === "ORIGIN_DENIED" || d.code === "RUNTIME_ERROR" || d.code === "INTERRUPTED") {
            interactionErrors.push(d);
          }
        }
        if (clickRes.frame) {
          const nextJson = JSON.stringify(clickRes.frame.root);
          if (nextJson !== prevRootJson) {
            changedFrameCount++;
            prevRootJson = nextJson;
          }
        }
      }
    }

    const allDiagnostics: Diagnostic[] = [
      ...prefetchDiags,
      ...res.diagnostics,
      ...interactionErrors,
    ];
    const componentNames = Object.keys(catalog);
    const sharedNames = Object.keys(res.declaration.shared);
    const diagnosticText = formatDiagnosticsForAgent(
      {
        rendered: Boolean(res.frame && !res.error),
        frame: res.frame,
        error: res.error,
        diagnostics: allDiagnostics,
      },
      {
        source: options.source,
        componentNames,
        catalogPolicy: catalog,
        sharedNames,
        docsHint: options.docsHint,
        resubmitHint: options.resubmitHint,
      },
    );

    const semanticView = runtime.getSemanticView({ mode: "passive_context" });
    const semanticText = formatSemanticView(semanticView);

    let visuals: readonly SelfCheckVisualArtifact[] | undefined;
    if (res.frame && !res.error && options.captureVisuals) {
      visuals = await options.captureVisuals(res.frame, {
        declaration: res.declaration,
        source: options.source,
      });
    }

    const rendered = Boolean(res.frame && !res.error);
    const needsAction =
      !rendered ||
      requiresDiagnosticAction(allDiagnostics.map((d) => d.code));

    return {
      ok: rendered && !needsAction && interactionErrors.length === 0,
      rendered,
      needsAction,
      frame: res.frame,
      declaration: res.declaration,
      imports: res.imports ?? precompiledImports,
      diagnostics: allDiagnostics,
      diagnosticText,
      semanticView,
      semanticText,
      interaction: {
        probedCount,
        changedFrameCount,
        sharedOpsEmitted,
        hostActionsEmitted,
        errors: interactionErrors,
      },
      ...(visuals ? { visuals } : {}),
      metrics: {
        renderMs,
        nodes: res.frame?.stats.nodes ?? 0,
        maxDepth: res.frame?.stats.maxDepth ?? 0,
        memoryUsedBytes: mem.used,
        memoryLimitBytes: mem.limit,
      },
    };
  } finally {
    runtime.dispose();
  }
}
