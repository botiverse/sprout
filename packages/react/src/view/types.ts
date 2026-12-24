/**
 * Public and internal types for `<SproutView>` and its modular hooks.
 */
import type { CSSProperties, Dispatch, MutableRefObject, ReactNode, SetStateAction } from "react";
import type {
  ActorIdentity,
  AnonymityMode,
  OpConflictDetail,
  VNode as ProtocolVNode,
  SharedOpRequest,
  SproutDeclaration,
  SproutOpRejectCode,
  StaticTreeSnapshot,
  ViewerSnapshot,
} from "@sprout-build/protocol";
import type {
  Diagnostic,
  HostManifest,
  LocalOpMeta,
  ModulePolicy,
  ResolveResource,
  ResourcePolicy,
  SandboxPool,
  SproutRuntime,
  V2SurfaceFrame,
} from "@sprout-build/core";
import type { SproutTheme } from "../SproutFrame.js";
import type { SlowCardEvent } from "../SproutStaticView.js";
import type {
  HostChromeRenderProps,
  HostConflictNotice,
  HostDelayedRemoveItem,
  HostPendingStageConfirm,
  HostRuleRejectionNotice,
  HostTransportFailureNotice,
  HostWakeLogEntry,
  SharedOpAck,
  SproutComponentRegistry,
  SproutLocale,
} from "../staticTypes.js";

export interface SproutCoreModule {
  readonly initEngine: typeof import("@sprout-build/core").initEngine;
  readonly getEngine: typeof import("@sprout-build/core").getEngine;
  readonly SproutRuntime: typeof import("@sprout-build/core").SproutRuntime;
  readonly toStaticTreeSnapshot: typeof import("@sprout-build/core").toStaticTreeSnapshot;
  readonly ModuleResolver?: typeof import("@sprout-build/core").ModuleResolver;
}

export interface SproutViewHandle {
  confirmSharedOp(opId: string, nextConfirmedSnapshot?: ViewerSnapshot): void;
  rejectSharedOp(
    opId: string,
    code: SproutOpRejectCode,
    message?: string,
    conflict?: OpConflictDetail,
  ): void;
  failSharedOpTransport(opId: string, message?: string): void;
  setViewerSnapshot(snapshot: ViewerSnapshot): void;
  getStaticSnapshot(): StaticTreeSnapshot | null;
  renderPlainTextFallback(): string;
}

export interface SproutViewProps {
  readonly messageId: string;
  readonly source: string;
  readonly streaming?: boolean;
  /** Optional host component registry (`rules` + `components`). Omit for pure HTML/SVG cards. */
  readonly components?: SproutComponentRegistry;
  readonly actor: ActorIdentity;
  readonly snapshot?: ViewerSnapshot;
  /** Optional local/server cached static tree for Path A zero-JS first paint. */
  readonly initialSnapshot?: StaticTreeSnapshot | null;
  /** Optional pre-extracted static declaration (enables Path A/B header badge & transparency pre-hydration). */
  readonly declaration?: SproutDeclaration | null;
  /** Deterministic plain-text fallback for Path B cold first paint. */
  readonly fallbackText?: string;
  readonly pool?: SandboxPool | null;
  readonly chatContext?: string | null;
  /**
   * Live JSON data for guest code, read via `useHostData()` (or `host.data`). Changes re-render the
   * card in place (local state kept) without recompiling `source`; values are compared by their
   * serialized JSON, so a new object with equal content is free. Bounded by its own limit
   * (`SPROUT_WORKLOAD_LIMITS.maxHostDataChars`, 1 MiB of JSON by default), separate from the source
   * budget; oversized or unserializable values are dropped with a `RESOURCE_BLOCKED` diagnostic.
   */
  readonly hostData?: unknown;
  readonly online?: boolean;
  readonly readOnly?: boolean;
  readonly reducedMotion?: boolean;
  readonly theme?: SproutTheme | "light" | "dark";
  readonly locale?: SproutLocale;
  readonly anonymityMode?: AnonymityMode;
  readonly authorName?: string;
  readonly agentName?: string;
  /** Display name of the card's sender/source (used in overlay `sourceFooter` & as transparency fallback). */
  readonly sourceName?: string;
  /** Optional host-drawn app/sender icon rendered in overlay `sourceFooter`. */
  readonly sourceIcon?: ReactNode;
  readonly wakeLogs?: readonly HostWakeLogEntry[];
  readonly label?: ReactNode;
  readonly footer?: ReactNode;
  readonly maxHeight?: string | number;
  /**
   * Render the built-in card frame chrome (border, padding, label header) around the content
   * (default `true`). With `framed={false}` only the content box (`[data-sprout-unframed]` >
   * `[data-sprout-content]` > `[data-sprout-root]`) is rendered, still themed and contained, so a
   * host can draw its own card around it. Host status/footer rows (pending, conflicts, undo, stage
   * confirm) still render as unstyled siblings after the content box when they have something to show.
   */
  readonly framed?: boolean;
  /**
   * Opt in to writing each HTML/SVG element's stable VNode id (key path such as `n0:r:n2:k_42`,
   * unchanged across re-renders and reloads of the same source) to the DOM as `data-sprout-node`.
   * Resolve ids with `findSproutNode(container, id)` / `getSproutNodeId(element)`. Default `false`.
   */
  readonly nodeIds?: boolean;
  readonly className?: string;
  readonly style?: CSSProperties;
  readonly confirmIrreversibleStage?: boolean;
  readonly delayedRemoveMs?: number;
  readonly pendingDelayMs?: number;
  readonly offlineReadOnlyDelayMs?: number;
  /** Optional host resolver for remote `<img src>` URLs (default: only bounded inline PNG/JPEG/WebP). */
  readonly resolveResource?: ResolveResource;
  readonly resourcePolicy?: ResourcePolicy;
  /** Optional explicit allowlist of `http(s)://origin` strings permitted on `<img src>` in `<SproutStaticView>`. */
  readonly allowedImageOrigins?: readonly string[];
  readonly hydrateMode?: "auto" | "eager" | "on-interaction";
  readonly renderHostChrome?: (props: HostChromeRenderProps) => ReactNode;
  /** @deprecated All host action rows now render strictly outside `[data-sprout-content]` via `renderHostChrome`. */
  readonly renderInlineRemoved?: (
    item: HostDelayedRemoveItem,
    onUndo: (opId: string) => void,
    locale: SproutLocale,
    readOnly?: boolean,
  ) => ReactNode;
  /** @deprecated All host action rows now render strictly outside `[data-sprout-content]` via `renderHostChrome`. */
  readonly renderInlineConflict?: (
    conflict: HostConflictNotice,
    onUseMine: () => void,
    onUseTheirs: () => void,
    locale: SproutLocale,
    readOnly?: boolean,
  ) => ReactNode;
  readonly loadCore?: () => Promise<SproutCoreModule>;
  /** Optional reverse HostManifest declaring host capabilities & component contract. */
  readonly manifest?: HostManifest;
  /** Optional Multi-CDN / virtual module resolution policy for sandboxed `import`s. */
  readonly modulePolicy?: ModulePolicy;
  /**
   * Optional host handler for guest `host.invoke(action, params)` requests (called only from user
   * events, after `manifest` validation and per-event rate limits). Its return value, or the
   * settled value of a returned promise, resolves the guest's `await host.invoke(...)` as
   * `{ ok: true, value }` (JSON, <= 64 KiB); a throw/rejection resolves `{ ok: false, error }`.
   * Returning nothing keeps fire-and-forget behavior.
   */
  readonly onHostAction?: (action: string, params: unknown) => unknown;
  readonly onSharedOp?: (
    wireOp: SharedOpRequest,
    meta: LocalOpMeta,
  ) => void | Promise<SharedOpAck>;
  readonly onDraft?: (text: string) => void;
  readonly onOpenLink?: (url: string) => void;
  readonly onStaticSnapshot?: (snapshot: StaticTreeSnapshot) => void;
  readonly onDiagnostics?: (diagnostics: readonly Diagnostic[]) => void;
  readonly onFrame?: (frame: V2SurfaceFrame) => void;
  readonly onLog?: (level: string, message: string) => void;
  /** Host slow-card threshold in ms (default `1500`; `<= 0` disables). */
  readonly slowCardMs?: number;
  /** Optional controlled slow-card pause override (defaults to session-scoped persistence per card+source). */
  readonly slowPaused?: boolean;
  /** Invoked when the host slow-card circuit breaker pauses rendering and guest ticking. */
  readonly onSlowCard?: (info: SlowCardEvent) => void;
  /** Invoked when the user clicks Retry on a paused slow card. */
  readonly onSlowResume?: () => void;
}

export type InputArgsKind = "string" | "event" | "value-obj";

export interface InputOpBinding {
  readonly bindsInput: boolean;
  readonly draftText?: string;
  readonly draftKind?: "string" | "number";
  readonly draftHandlerId?: string;
  readonly draftEventKey?: string;
  readonly draftArgsKind?: InputArgsKind;
  readonly fromInputMismatch?: boolean;
}

export interface ActiveDispatchInput {
  readonly nodeId: string;
  readonly text: string | undefined;
  readonly handlerId: string;
  readonly eventKey?: string;
  readonly argsKind?: InputArgsKind;
  readonly isTextChange: boolean;
}

export interface ConflictProbeCapture {
  readonly targetState: string;
  capturedOp: SharedOpRequest | null;
  readonly probeOpIds: string[];
  readonly probeDelayedRemoveOpIds: string[];
}

export interface InFlightOpRecord extends InputOpBinding {
  readonly opId: string;
  readonly state: string;
  readonly wireOp: SharedOpRequest;
  readonly sourceNodeId?: string;
  readonly isStage: boolean;
  readonly trackPending: boolean;
  visible: boolean;
  timerId: ReturnType<typeof setTimeout> | null;
}

export interface PendingActivationEvent {
  readonly handlerId: string;
  readonly args: readonly unknown[];
  readonly sourceNodeId: string;
  readonly eventKey?: string;
  readonly isTextChange: boolean;
  readonly seenRootJson: string;
  readonly seenSeq: number;
}

export interface ActiveStageConfirm extends HostPendingStageConfirm {
  readonly runtime: SproutRuntime;
}

export interface RuntimeBinding {
  readonly identityKey: string;
  onSharedOp: SproutViewProps["onSharedOp"];
  onHostAction: SproutViewProps["onHostAction"];
  onDraft: SproutViewProps["onDraft"];
  onOpenLink: SproutViewProps["onOpenLink"];
  onStaticSnapshot: SproutViewProps["onStaticSnapshot"];
  onDiagnostics: SproutViewProps["onDiagnostics"];
  onFrame: SproutViewProps["onFrame"];
  onLog: SproutViewProps["onLog"];
}

export interface ViewCallbackBag {
  loadCore: () => Promise<SproutCoreModule>;
  manifest: HostManifest | undefined;
  modulePolicy: ModulePolicy | undefined;
  onHostAction: SproutViewProps["onHostAction"];
  onSharedOp: SproutViewProps["onSharedOp"];
  onDraft: SproutViewProps["onDraft"];
  onOpenLink: SproutViewProps["onOpenLink"];
  onStaticSnapshot: SproutViewProps["onStaticSnapshot"];
  onDiagnostics: SproutViewProps["onDiagnostics"];
  onFrame: SproutViewProps["onFrame"];
  onLog: SproutViewProps["onLog"];
  locale: SproutLocale;
  confirmIrreversibleStage: boolean;
  pendingDelayMs: number;
  delayedRemoveMs: number;
  resolveResource: ResolveResource | undefined;
  resourcePolicy: ResourcePolicy | undefined;
  effectiveReadOnly: boolean;
  streaming: boolean;
}

export interface ViewMutableRefs {
  readonly runtimeRef: MutableRefObject<SproutRuntime | null>;
  readonly syncedRuntimeRef: MutableRefObject<SproutRuntime | null>;
  readonly runtimeBindingsRef: MutableRefObject<WeakMap<SproutRuntime, RuntimeBinding>>;
  readonly tickEpochRef: MutableRefObject<number>;
  readonly tickCancelRef: MutableRefObject<(() => void) | null>;
  readonly tickSuspendRef: MutableRefObject<(() => void) | null>;
  readonly tickArmRef: MutableRefObject<(() => void) | null>;
  readonly committedIdentityRef: MutableRefObject<string>;
  readonly toStaticSnapshotRef: MutableRefObject<SproutCoreModule["toStaticTreeSnapshot"] | null>;
  readonly inViewportRef: MutableRefObject<boolean>;
  readonly evictedNeedsRefreshRef: MutableRefObject<boolean>;
  readonly onlineRef: MutableRefObject<boolean>;
  readonly pendingActivationQueueRef: MutableRefObject<PendingActivationEvent[]>;
  readonly lastStreamSyncAtRef: MutableRefObject<number>;
  readonly moduleResolverCtorRef: MutableRefObject<SproutCoreModule["ModuleResolver"] | null>;
  readonly prefetchedSpecsRef: MutableRefObject<Set<string>>;
  readonly inFlightSpecsRef: MutableRefObject<Set<string>>;
  readonly prefetchDiagnosticsRef: MutableRefObject<Map<string, readonly Diagnostic[]>>;
  readonly activeDispatchInputRef: MutableRefObject<ActiveDispatchInput | null>;
  readonly activeDispatchEmittedOpsRef: MutableRefObject<Map<string, SharedOpRequest> | null>;
  readonly activeDispatchSuppressedOpsRef: MutableRefObject<string[] | null>;
  readonly conflictProbeCaptureRef: MutableRefObject<ConflictProbeCapture | null>;
  readonly slowPausedRef: MutableRefObject<boolean>;
  readonly inFlightOpsRef: MutableRefObject<Map<string, InFlightOpRecord>>;
  readonly delayedTimersRef: MutableRefObject<Map<string, ReturnType<typeof setTimeout>>>;
  readonly pendingStageConfirmRef: MutableRefObject<ActiveStageConfirm | null>;
  readonly conflictNoticesRef: MutableRefObject<readonly HostConflictNotice[]>;
  readonly transportFailuresRef: MutableRefObject<readonly HostTransportFailureNotice[]>;
  readonly retrySeqRef: MutableRefObject<number>;
  readonly lastStaticEmitKeyRef: MutableRefObject<string | null>;
  readonly hadFallbackBeforeHydrateRef: MutableRefObject<boolean>;
  readonly didFadeRef: MutableRefObject<boolean>;
  readonly initialSnapshotPropRef: MutableRefObject<ViewerSnapshot | undefined>;
  readonly lastSyncedSnapshotRef: MutableRefObject<ViewerSnapshot | undefined>;
  readonly lastSyncedColorSchemeRef: MutableRefObject<"light" | "dark">;
  readonly lastSyncedChatContextRef: MutableRefObject<string | null>;
  /** Latest `hostData` prop (read when creating a runtime). */
  readonly hostDataRef: MutableRefObject<unknown>;
  readonly lastSyncedHostDataRef: MutableRefObject<unknown>;
  readonly lastSyncedReducedMotionRef: MutableRefObject<boolean>;
  readonly rejectedInDispatchRef: MutableRefObject<boolean>;
  readonly computedFallbackRef: MutableRefObject<string>;
  readonly preDispatchRootRef: MutableRefObject<readonly ProtocolVNode[] | undefined>;
  readonly lastRenderedRootRef: MutableRefObject<readonly ProtocolVNode[] | undefined>;
  readonly cbRef: MutableRefObject<ViewCallbackBag>;
}

export interface ViewStateSetters {
  readonly setFrame: Dispatch<
    SetStateAction<{ readonly identityKey: string; readonly frame: V2SurfaceFrame } | null>
  >;
  readonly setEvictedSnapshot: Dispatch<
    SetStateAction<{ readonly identityKey: string; readonly snapshot: StaticTreeSnapshot } | null>
  >;
  readonly setDeclaration: Dispatch<SetStateAction<SproutDeclaration | null>>;
  readonly setHostNotice: Dispatch<SetStateAction<string | null>>;
  readonly setShowColdSkeleton: Dispatch<SetStateAction<boolean>>;
  readonly setCompileFailed: Dispatch<SetStateAction<boolean>>;
  readonly setStrictFailAfterStream: Dispatch<SetStateAction<boolean>>;
  readonly setNeedsSourceSync: Dispatch<SetStateAction<boolean>>;
  readonly setActivatingNodeIds: Dispatch<SetStateAction<ReadonlySet<string>>>;
  readonly setInteractionRequested: Dispatch<SetStateAction<boolean>>;
  readonly setHydrationFailed: Dispatch<SetStateAction<boolean>>;
  readonly setHydrationAttempt: Dispatch<SetStateAction<number>>;
  readonly setModuleSyncGen: Dispatch<SetStateAction<number>>;
  readonly setSlowResumeSeq: Dispatch<SetStateAction<number>>;
  readonly setVisiblePendingStates: Dispatch<SetStateAction<ReadonlySet<string>>>;
  readonly setVisiblePendingNodeIds: Dispatch<SetStateAction<ReadonlySet<string>>>;
  readonly setVisibleStagePendingNodeIds: Dispatch<SetStateAction<ReadonlySet<string>>>;
  readonly setRuleRejection: Dispatch<SetStateAction<HostRuleRejectionNotice | null>>;
  readonly setTransportFailures: Dispatch<SetStateAction<readonly HostTransportFailureNotice[]>>;
  readonly setConflictNotices: Dispatch<SetStateAction<readonly HostConflictNotice[]>>;
  readonly setDelayedRemoves: Dispatch<SetStateAction<HostDelayedRemoveItem[]>>;
  readonly setPendingStageConfirm: Dispatch<SetStateAction<ActiveStageConfirm | null>>;
}
