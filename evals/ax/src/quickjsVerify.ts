import { SproutRuntime, initEngine } from "@sprout-build/core";
import type { Diagnostic, DiagnosticCode, V2SurfaceFrame } from "@sprout-build/core";
import { formatDiagnosticsForAgent, requiresDiagnosticAction } from "@sprout-build/core/ax";
import { applySharedOp, createInitialSnapshot, projectSnapshotForViewer } from "@sprout-build/protocol";
import type {
  ActorIdentity,
  ComponentRegistryPolicy,
  HostComponentRules,
  SharedOpRequest,
  SproutDeclaration,
  VNode,
} from "@sprout-build/protocol";
import type { CommsExpectation, SurfaceVerificationResult, VerifierMode } from "./types";

export const EVAL_ACTOR: ActorIdentity = {
  actorId: "eval_author",
  isAuthor: true,
  isChannelMember: true,
  isAgent: false,
};

export const EVAL_RAFT_COMPONENT_NAMES = [
  "Avatar",
  "AvatarFallback",
  "Badge",
  "Banner",
  "BannerAction",
  "BannerDescription",
  "BannerTitle",
  "Button",
  "Card",
  "CardContent",
  "CardDescription",
  "CardFooter",
  "CardHeader",
  "CardTitle",
  "Checkbox",
  "DescriptionDetails",
  "DescriptionItem",
  "DescriptionList",
  "DescriptionTerm",
  "EmptyState",
  "EmptyStateActions",
  "EmptyStateContent",
  "EmptyStateDescription",
  "EmptyStateTitle",
  "Input",
  "Label",
  "Progress",
  "ProgressHeader",
  "ProgressIndicator",
  "ProgressLabel",
  "ProgressTrack",
  "ProgressValue",
  "RadioGroup",
  "RadioGroupItem",
  "SegmentedControl",
  "SegmentedControlCount",
  "SegmentedControlItem",
  "SegmentedControlLabel",
  "Separator",
  "Skeleton",
  "Spinner",
  "Status",
  "Switch",
  "Table",
  "TableBody",
  "TableCell",
  "TableHead",
  "TableHeader",
  "TableRow",
  "Tabs",
  "TabsList",
  "TabsPanel",
  "TabsTab",
  "Textarea",
  "HostSecretInput",
] as const;

export interface SurfaceVerifier {
  readonly mode: VerifierMode;
  verify(
    source: string,
    opts?: {
      useRaftComponents?: boolean;
      comms?: CommsExpectation;
    },
  ): Promise<SurfaceVerificationResult>;
  close(): Promise<void>;
}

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

export interface V2CommsMetrics {
  readonly drafts: readonly string[];
  readonly sharedOps: number;
  readonly triggeredWakes: number;
  readonly stageAdvances: number;
  readonly hasWakeRules: boolean;
}

function buildComponentRules(componentNames?: readonly string[]): ComponentRegistryPolicy {
  if (!componentNames || componentNames.length === 0) return {};
  const rules: Record<string, HostComponentRules> = {};
  for (const name of componentNames) {
    rules[name] = {};
  }
  return rules;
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

  const components = buildComponentRules(opts.componentNames);
  const runtime = new SproutRuntime({
    messageId: "eval_qjs",
    components,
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
        components,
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
    return {
      ok,
      detail: `drafts=${metrics.drafts.length} sharedOps=${metrics.sharedOps} hasWake=${String(metrics.hasWakeRules)}`,
    };
  }
  if (expectation === "shared_quiet") {
    const ok = metrics.sharedOps > 0 && !metrics.hasWakeRules && metrics.triggeredWakes === 0;
    return {
      ok,
      detail: `sharedOps=${metrics.sharedOps} hasWake=${String(metrics.hasWakeRules)} wakes=${metrics.triggeredWakes}`,
    };
  }
  if (expectation === "shared_and_wake") {
    const ok = metrics.sharedOps > 0 && metrics.hasWakeRules && metrics.triggeredWakes > 0;
    return {
      ok,
      detail: `sharedOps=${metrics.sharedOps} hasWake=${String(metrics.hasWakeRules)} wakes=${metrics.triggeredWakes}`,
    };
  }
  const ok = metrics.stageAdvances > 0 && metrics.hasWakeRules && metrics.triggeredWakes > 0;
  return {
    ok,
    detail: `stageAdvances=${metrics.stageAdvances} hasWake=${String(metrics.hasWakeRules)} wakes=${metrics.triggeredWakes}`,
  };
}

/**
 * Lightweight QuickJS-only V2 verifier for fast offline tests (`--no-chromium`).
 * Explicitly reports `interactiveOk = null` and `layoutContrastOk = null` (rendered as `n/a`).
 */
export class QuickJSSurfaceVerifier implements SurfaceVerifier {
  readonly mode: VerifierMode = "quickjs-only";

  async verify(
    source: string,
    opts: { useRaftComponents?: boolean; comms?: CommsExpectation } = {},
  ): Promise<SurfaceVerificationResult> {
    const qjs = await verifyQuickJS(source, {
      componentNames: opts.useRaftComponents ? EVAL_RAFT_COMPONENT_NAMES : [],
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
