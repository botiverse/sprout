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

const NON_TEXT_INPUT_TYPES = new Set([
  "number",
  "range",
  "checkbox",
  "radio",
  "color",
  "date",
  "time",
  "datetime-local",
  "month",
  "week",
  "file",
  "hidden",
  "button",
  "submit",
  "reset",
]);

interface ProbeTextInput {
  readonly handlerId: string;
  readonly eventKey: "updateValue" | "valueChange" | "change" | "input";
}

function collectEmptyTextInputs(nodes: readonly VNode[], out: ProbeTextInput[], limit: number): void {
  for (const node of nodes) {
    if (out.length >= limit) return;
    if (typeof node === "string") continue;
    const el = node as VElement;
    const isTextInputTag = el.tag === "input" || el.tag === "textarea" || el.tag === "Input";
    if (isTextInputTag && !el.props?.disabled && !el.props?.readOnly) {
      const rawType = typeof el.props?.type === "string" ? el.props.type.toLowerCase() : "text";
      const curVal = el.props?.value;
      const isEmpty = curVal === undefined || curVal === null || curVal === "";
      if (!NON_TEXT_INPUT_TYPES.has(rawType) && isEmpty && el.events) {
        const key = el.events.updateValue
          ? "updateValue"
          : el.events.valueChange
            ? "valueChange"
            : el.events.change
              ? "change"
              : el.events.input
                ? "input"
                : null;
        if (key && el.events[key] && !out.some((x) => x.handlerId === el.events![key])) {
          out.push({ handlerId: el.events[key]!, eventKey: key });
        }
      }
    }
    if (el.slots) {
      for (const slotList of Object.values(el.slots)) {
        collectEmptyTextInputs(slotList, out, limit);
      }
    }
    if (el.children) {
      collectEmptyTextInputs(el.children, out, limit);
    }
  }
}

interface ProbeActionHandler {
  readonly handlerId: string;
  readonly eventType: "click" | "submit" | "pointerDown" | "pointerMove";
}

function collectClickableHandlerIds(nodes: readonly VNode[], out: ProbeActionHandler[], limit: number): void {
  for (const node of nodes) {
    if (out.length >= limit) return;
    if (typeof node === "string") continue;
    const el = node as VElement;
    if (el.events?.click && !el.props?.disabled && !out.some((x) => x.handlerId === el.events!.click)) {
      out.push({ handlerId: el.events.click, eventType: "click" });
    }
    if (el.events?.submit && !out.some((x) => x.handlerId === el.events!.submit)) {
      out.push({ handlerId: el.events.submit, eventType: "submit" });
    }
    if (
      el.events?.pointerDown &&
      !el.events.click &&
      !el.props?.disabled &&
      !out.some((x) => x.handlerId === el.events!.pointerDown)
    ) {
      out.push({ handlerId: el.events.pointerDown, eventType: "pointerDown" });
      if (el.events.pointerMove && !out.some((x) => x.handlerId === el.events!.pointerMove)) {
        out.push({ handlerId: el.events.pointerMove, eventType: "pointerMove" });
      }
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

function collectVisibleText(nodes: readonly VNode[], out: string[]): void {
  for (const node of nodes) {
    if (typeof node === "string") {
      out.push(node);
      continue;
    }
    const el = node as VElement;
    if (el.props) {
      for (const k of ["label", "title", "value", "aria-label"]) {
        const v = el.props[k];
        if (typeof v === "string" && v.trim()) out.push(v);
      }
    }
    if (el.slots) {
      for (const slotList of Object.values(el.slots)) {
        collectVisibleText(slotList, out);
      }
    }
    if (el.children) {
      collectVisibleText(el.children, out);
    }
  }
}

function extractAppendDisplayStrings(item: unknown): string[] {
  if (typeof item === "string") {
    const t = item.trim();
    return t.length >= 3 ? [t] : [];
  }
  if (item && typeof item === "object" && !Array.isArray(item)) {
    const out: string[] = [];
    for (const [k, v] of Object.entries(item as Record<string, unknown>)) {
      if (k === "id" || k === "owner" || k === "status" || k === "column" || k === "stage") continue;
      if (typeof v === "string") {
        const t = v.trim();
        if (t.length >= 3) out.push(t);
      }
    }
    return out;
  }
  return [];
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
  const interactionErrors: Diagnostic[] = [];
  const stepSharedOps: Array<{ readonly state: string; readonly opType: string; readonly item?: unknown }> = [];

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
      onSharedOp: (wireOp) => {
        sharedOpsEmitted++;
        stepSharedOps.push({
          state: wireOp.state,
          opType: wireOp.op.type,
          ...(wireOp.op.type === "append" ? { item: wireOp.op.item } : {}),
        });
      },
      onLocalOpRejected: (rejection) => {
        interactionErrors.push({
          code: "RUNTIME_ERROR",
          message: `Shared op on "${rejection.state}" rejected (${rejection.code}): ${rejection.message}`,
        });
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
      onLog: (level, message) => {
        if (level === "error" && /timer|tick|runtime|error|typeerror|referenceerror/i.test(message)) {
          interactionErrors.push({
            code: "RUNTIME_ERROR",
            message,
          });
        }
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

    let probedCount = 0;
    let changedFrameCount = 0;

    if (res.frame && !res.error && options.probeInteractions !== false) {
      const maxClicks = Math.max(0, options.maxProbeClicks ?? 6);
      const initialClickable: ProbeActionHandler[] = [];
      collectClickableHandlerIds(res.frame.root, initialClickable, maxClicks * 2);

      // Probe up to 2 empty text inputs first so disabled "Add / Submit" buttons unlock before clicking.
      let activeFrame = res.frame;
      const textInputs: ProbeTextInput[] = [];
      collectEmptyTextInputs(activeFrame.root, textInputs, 2);
      for (const inp of textInputs) {
        const probeText = "Sample item";
        const args =
          inp.eventKey === "updateValue" || inp.eventKey === "valueChange"
            ? [probeText]
            : [{ $event: { isTrusted: true, type: inp.eventKey, value: probeText } }];
        const inputRes = runtime.dispatch(inp.handlerId, args);
        if (inputRes.frame) activeFrame = inputRes.frame;
        if (inputRes.error) {
          interactionErrors.push({
            code: inputRes.error.code,
            message: inputRes.error.message,
            ...(inputRes.error.line !== undefined
              ? { line: inputRes.error.line, column: inputRes.error.column }
              : {}),
          });
        }
      }

      const afterInputClickable: ProbeActionHandler[] = [];
      collectClickableHandlerIds(activeFrame.root, afterInputClickable, maxClicks * 2);
      const initialSet = new Set(initialClickable.map((x) => x.handlerId));
      const newlyEnabled = afterInputClickable.filter((x) => !initialSet.has(x.handlerId));
      const submitHandlers = afterInputClickable.filter(
        (x) => initialSet.has(x.handlerId) && x.eventType === "submit",
      );
      const remainingClicks = afterInputClickable.filter(
        (x) => initialSet.has(x.handlerId) && x.eventType !== "submit",
      );
      const clickHandlers = [...newlyEnabled, ...submitHandlers, ...remainingClicks].slice(0, maxClicks);

      let prevRootJson = JSON.stringify(activeFrame.root);
      let prevSharedJson = JSON.stringify(runtime.getSemanticView({ mode: "passive_context" }).states);
      const probedHandlerIds = new Set<string>();
      const queue = [...clickHandlers];

      while (queue.length > 0 && probedCount < maxClicks) {
        const action = queue.shift()!;
        if (probedHandlerIds.has(action.handlerId)) continue;
        probedHandlerIds.add(action.handlerId);

        stepSharedOps.length = 0;
        probedCount++;
        const beforeButtons = new Set(
          (() => {
            const b: ProbeActionHandler[] = [];
            collectClickableHandlerIds(activeFrame.root, b, maxClicks * 2);
            return b.map((x) => x.handlerId);
          })(),
        );

        const probeEvent =
          action.eventType === "pointerDown" || action.eventType === "pointerMove"
            ? {
                $event: {
                  isTrusted: true,
                  type: action.eventType.toLowerCase(),
                  button: 0,
                  buttons: 1,
                  clientX: action.eventType === "pointerMove" ? 290 : 260,
                  clientY: action.eventType === "pointerMove" ? 170 : 150,
                  offsetX: action.eventType === "pointerMove" ? 290 : 260,
                  offsetY: action.eventType === "pointerMove" ? 170 : 150,
                  rectLeft: 0,
                  rectTop: 0,
                  rectWidth: 520,
                  rectHeight: 300,
                },
              }
            : { $event: { isTrusted: true, type: action.eventType } };
        const clickRes = runtime.dispatch(action.handlerId, [probeEvent]);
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
        const nextSharedJson = JSON.stringify(runtime.getSemanticView({ mode: "passive_context" }).states);
        const sharedMutated = nextSharedJson !== prevSharedJson;
        prevSharedJson = nextSharedJson;

        if (clickRes.frame) {
          activeFrame = clickRes.frame;
          const nextJson = JSON.stringify(clickRes.frame.root);
          const rootChanged = nextJson !== prevRootJson;
          if (rootChanged) {
            changedFrameCount++;
            prevRootJson = nextJson;
          }
          if (stepSharedOps.length > 0 && sharedMutated) {
            let reportedListSilentDrop = false;
            const visibleParts: string[] = [];
            collectVisibleText(clickRes.frame.root, visibleParts);
            const visibleJoined = visibleParts.join(" ").toLowerCase();
            for (const op of stepSharedOps) {
              if (op.opType !== "append") continue;
              const needles = extractAppendDisplayStrings(op.item);
              if (
                needles.length > 0 &&
                !needles.some((s) => visibleJoined.includes(s.slice(0, 16).toLowerCase()))
              ) {
                reportedListSilentDrop = true;
                interactionErrors.push({
                  code: "RUNTIME_ERROR",
                  message:
                    `Shared list "${op.state}" accepted append(${JSON.stringify(op.item)}), ` +
                    `but the new item did not appear in the rendered UI. Each element of ` +
                    `useShared("${op.state}").items is { id, value, owner } — read fields via ` +
                    `item.value (e.g. item.value.text), not item.text.`,
                });
              }
            }
            if (!rootChanged && !reportedListSilentDrop) {
              const states = [...new Set(stepSharedOps.map((o) => o.state))].join(", ");
              interactionErrors.push({
                code: "RUNTIME_ERROR",
                message:
                  `Shared state "${states}" changed after user interaction, but the rendered UI did not update. ` +
                  `Read live handle properties: list -> .items (entries {id,value,owner}, read it.value), ` +
                  `set -> .items/.has, perUser -> .mine/.counts/.total, field/counter/stage -> .value.`,
              });
            }
            // If an append added new item controls (e.g. Move / Toggle / Delete on a Kanban task), probe one of them too.
            if (!reportedListSilentDrop && stepSharedOps.some((o) => o.opType === "append")) {
              const afterButtons: ProbeActionHandler[] = [];
              collectClickableHandlerIds(clickRes.frame.root, afterButtons, maxClicks * 2);
              const freshItemBtn = afterButtons.find(
                (x) => x.eventType === "click" && !beforeButtons.has(x.handlerId) && !probedHandlerIds.has(x.handlerId),
              );
              if (freshItemBtn) queue.unshift(freshItemBtn);
            }
          }
        }
      }
      // Advance one bounded timer/rAF tick if the card scheduled animations so timer crashes surface before send.
      const sched = runtime.schedule();
      if (sched.raf || sched.nextAt !== null) {
        const targetNow = sched.nextAt !== null ? Math.max(Date.now() + 50, sched.nextAt + 1) : Date.now() + 50;
        const tickOut = runtime.tick(targetNow);
        if (tickOut.frame && tickOut.frame.diagnostics) {
          for (const d of tickOut.frame.diagnostics) {
            if (d.code === "RUNTIME_ERROR" || d.code === "INTERRUPTED" || d.code === "TAG_BLOCKED") {
              interactionErrors.push(d);
            }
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
    const hasBlockedTag = allDiagnostics.some((d) => d.code === "TAG_BLOCKED");
    const needsAction =
      !rendered ||
      hasBlockedTag ||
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
