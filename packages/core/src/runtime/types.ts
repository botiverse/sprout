import type { ImportDescriptor } from "@sprout-build/compiler";
import {
  PROTOCOL_VERSION,
  createInitialSnapshot,
  projectSnapshotForViewer,
} from "@sprout-build/protocol";
import type {
  ActorIdentity,
  ComponentRegistryPolicy,
  LocalPendingOp,
  OpConflictDetail,
  OptimisticProjection,
  RejectedLocalOp,
  SharedOpRequest,
  SproutDeclaration,
  SproutOpRejectCode,
  ViewerSnapshot,
} from "@sprout-build/protocol";
import type { HostManifest } from "../ax.js";
import type { ModulePolicy } from "../modules.js";
import type { SandboxPool } from "../pool.js";
import type { ResourcePolicy } from "../resources.js";
import { SandboxError } from "../sandbox.js";
import type { Diagnostic, ResolveResource } from "../types.js";
import type { V2SurfaceFrame } from "../vnodeSanitize.js";

export interface LocalOpMeta {
  readonly localOp: LocalPendingOp;
  readonly isIrreversibleStageTransition: boolean;
  readonly delayedRemove: boolean;
}

export type DelayedRemoveCancelReason = "stage_locked" | "undone" | "schema_changed";

export type HostOpSubmitResult =
  | {
      readonly ok: true;
      readonly wireOp: SharedOpRequest;
      readonly meta: LocalOpMeta;
      readonly frame: V2SurfaceFrame | null;
    }
  | {
      readonly ok: false;
      readonly rejection: RejectedLocalOp;
      readonly frame: V2SurfaceFrame | null;
    };

export interface SproutRuntimeCallbacks {
  /** Called with a protocol-clean wire op (never contains `sourceNodeId` or local metadata). */
  onSharedOp?(wireOp: SharedOpRequest, meta: LocalOpMeta): void;
  /** Called when a local op is rejected immediately by `@sprout-build/protocol` optimistic validation. */
  onLocalOpRejected?(rejection: RejectedLocalOp, sourceNodeId?: string): void;
  /** Called when a `list.remove` op enters the local 5s undo window before wire send. */
  onDelayedRemoveQueued?(localOp: LocalPendingOp): void;
  /** Called when a held delayed `list.remove` is cancelled (stage lock, undo, or schema change). */
  onDelayedRemoveCancelled?(localOp: LocalPendingOp, reason: DelayedRemoveCancelReason): void;
  /** Called by `host.chat.draft(text)` inside a user event handler. */
  onDraft?(text: string): void;
  /** Called by `host.openLink(url)` inside a user event handler (verified http/https). */
  onOpenLink?(url: string): void;
  /**
   * Called by `host.invoke(action, params)` inside a user event handler (Reverse Host Manifest
   * actions), after manifest validation and per-event rate limits. The return value (or the
   * settled value of a returned promise) is delivered to the guest as `{ ok: true, value }`
   * (JSON); a throw/rejection becomes `{ ok: false, error: message }`. Returning nothing keeps
   * fire-and-forget behavior (`{ ok: true }`).
   */
  onHostAction?(action: string, params: unknown): unknown;
  /**
   * Called with a frame rendered outside a host-initiated call, e.g. when guest code resumed after
   * a `host.invoke()` result and changed state. Hosts should render it like any returned frame.
   */
  onAsyncFrame?(frame: V2SurfaceFrame): void;
  /** Called by `console.*` inside QuickJS. */
  onLog?(level: string, message: string): void;
  /** Called when the LRU `SandboxPool` evicts this surface's QuickJS context (useful for `/static` caching). */
  onEvict?(lastFrame: V2SurfaceFrame | null): void;
}

export interface SproutRuntimeOptions {
  /** Message ID attached to outgoing `SharedOpRequest` envelopes. */
  messageId: string;
  /** Optional host component registry rules (`ComponentName -> HostComponentRules`). Omit for pure HTML/CSS/SVG. */
  components?: ComponentRegistryPolicy;
  /** Optional Reverse Host Manifest declaring actions, limits, and registered host components. */
  manifest?: HostManifest;
  /** Optional Multi-CDN / Local Mirror module policy for `import` resolution. */
  modulePolicy?: ModulePolicy;
  /** Enable virtual `react` / `react/jsx-runtime` / host module `import`s (default: auto-enabled when `modulePolicy`, `manifest.allowImports`, or `registerModules` is used). */
  allowImports?: boolean;
  /** Current viewer/actor identity used for `canWrite` and `projectOptimisticSnapshot`. */
  actor: ActorIdentity;
  /** Authoritative server-confirmed viewer snapshot (if omitted, initialized from extracted `shared`). */
  snapshot?: ViewerSnapshot;
  /** Optional shared LRU VM pool (defaults to process-wide pool with maxActive=8; pass `null` to disable pooling). */
  pool?: SandboxPool | null;
  /** Per-surface SVG ID scoping prefix (default auto-generated, e.g. `"spv2_1_"`). */
  scopeId?: string;
  callbacks?: SproutRuntimeCallbacks;
  chatContext?: string | null;
  /**
   * Host-provided JSON data readable by guest code via `useHostData()` / `host.data` (default
   * `null`). Update with `setHostData()`: changes re-render without recompiling the source.
   */
  hostData?: unknown;
  /** Max serialized JSON chars accepted for `hostData` (default `SPROUT_WORKLOAD_LIMITS.maxHostDataChars`). */
  maxHostDataChars?: number;
  reducedMotion?: boolean;
  colorScheme?: "light" | "dark";
  /** Per-card isolated `QuickJSRuntime` (default `true`). */
  isolated?: boolean;
  /** Per-card QuickJS heap limit in bytes (default 32 MiB). */
  memoryLimit?: number;
  /** Per-card QuickJS call-stack cap in bytes (default 256 KiB). */
  maxStackSize?: number;
  /** Deterministic CPU budget in QuickJS interrupt ticks (~10k VM ops/tick). */
  maxInterruptTicks?: number;
  /** Optional wall-clock CPU budget (ms). */
  budgetMs?: number;
  /** Minimum interval (ms) between rAF ticks when pacing animations (default 0 = unthrottled). */
  minRafIntervalMs?: number;
  /**
   * When true, downgrades synthetic events carrying `$event.isTrusted === false` to passive UI
   * origin (blocking `useShared` and `host.*`). Default `false` so automated tests and host
   * accessibility relays work seamlessly; browser hosts may opt in for strict gesture gating.
   */
  requireTrustedEvents?: boolean;
  now?: () => number;
  /** Optional host resolver for remote http(s) images (default: only bounded inline PNG/JPEG/WebP). */
  resolveResource?: ResolveResource;
  resourcePolicy?: ResourcePolicy;
  /** Optional custom opId generator for deterministic testing. */
  nextOpId?: () => string;
  /** Max `useShared` op attempts (accepted or locally rejected) allowed in a single user event dispatch (default 16). */
  maxSharedOpsPerDispatch?: number;
  /** Max `host.openLink` calls allowed in a single user event dispatch (default 1). */
  maxOpenLinksPerDispatch?: number;
  /** Max `host.chat.draft` calls allowed in a single user event dispatch (default 1). */
  maxDraftsPerDispatch?: number;
  /** Max `host.invoke` calls allowed in a single user event dispatch (default 4). */
  maxHostActionsPerDispatch?: number;
  /**
   * Local delay window (ms) for `list.remove` before wire emission (default `0` = send immediately;
   * pass `5000` in UI hosts to enable the 5s undo window + stage-lock auto-cancel).
   */
  delayedRemoveMs?: number;
  maxNodes?: number;
  maxDepth?: number;
  maxTextLength?: number;
  maxFrameTextChars?: number;
}

export interface DispatchOptions {
  /** Optional frame revision the user clicked on; mismatch refuses blind replay. */
  readonly expectedRevision?: number;
}

export interface SproutRuntimeUpdateResult {
  readonly frame: V2SurfaceFrame | null;
  readonly declaration: SproutDeclaration;
  /** Structured `ImportDescriptor[]` discovered in the compiled source for parallel Multi-CDN prefetch. */
  readonly imports?: readonly ImportDescriptor[];
  /** False when a click on an evicted/stale frame was NOT replayed (fresh frame returned instead). */
  readonly replayed?: boolean;
  /** True when the frame shown to the user was stale after eviction or revision mismatch. */
  readonly staleFrame?: boolean;
  /** True when the guest handler invoked `e.stopPropagation()` during this dispatch. */
  readonly stoppedPropagation?: boolean;
  /** True when the guest handler invoked `e.preventDefault()` during this dispatch. */
  readonly defaultPrevented?: boolean;
  readonly error?: {
    readonly code: Diagnostic["code"];
    readonly message: string;
    readonly line?: number;
    readonly column?: number;
  };
  readonly diagnostics: readonly Diagnostic[];
}

export interface SharedHostSnapshot {
  pendingOps: LocalPendingOp[];
  delayedRemoveOpIds: Set<string>;
  aheadConflictOpIds: Set<string>;
  lastErrors: Record<string, SproutOpRejectCode>;
  conflicts: Record<string, OpConflictDetail>;
  knownConflictSeqs: Record<string, number>;
  projection: OptimisticProjection;
}

export interface DispatchRollbackLog {
  readonly addedOpIds: Set<string>;
  readonly touchedErrorStates: Map<string, SproutOpRejectCode | undefined>;
  readonly touchedConflictStates: Map<string, OpConflictDetail | undefined>;
}

export const DEFAULT_MAX_OPS_PER_DISPATCH = 16;
export const DEFAULT_MAX_OPEN_LINKS_PER_DISPATCH = 1;
export const DEFAULT_MAX_DRAFTS_PER_DISPATCH = 1;
export const DEFAULT_MAX_HOST_ACTIONS_PER_DISPATCH = 4;
/** Max serialized JSON chars of a host action result delivered back to guest code. */
export const MAX_HOST_ACTION_RESULT_CHARS = 65_536;

let nextV2ScopeNum = 1;
export function allocateScopeId(): string {
  return `spv2_${nextV2ScopeNum++}_`;
}

let nextPoolKeyNum = 1;
/**
 * Allocates a private, per-runtime-instance `SandboxPool` slot key completely decoupled from
 * `scopeId` and any caller/snapshot-controlled input so two `SproutRuntime` instances can never
 * share a pooled QuickJS context (even across duplicate bundled copies of `@sprout-build/core`).
 */
export function allocatePoolKey(): string {
  const rand =
    typeof globalThis.crypto?.randomUUID === "function"
      ? globalThis.crypto.randomUUID()
      : `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
  return `rt_pool_${nextPoolKeyNum++}_${rand}`;
}

export function isSandboxError(err: unknown): err is SandboxError {
  try {
    return err instanceof SandboxError;
  } catch {
    // Guard against exotic thrown Proxies whose `getPrototypeOf` trap throws.
    return false;
  }
}

export function isInterruptedSandboxError(err: unknown): boolean {
  if (!isSandboxError(err)) return false;
  try {
    return err.interrupted === true;
  } catch {
    return false;
  }
}

export function emptySnapshot(): ViewerSnapshot {
  return {
    protocolVersion: PROTOCOL_VERSION,
    seq: 0,
    lockedStates: [],
    states: {},
  };
}

export function buildInitialViewerSnapshot(
  declaration: SproutDeclaration,
  actor: ActorIdentity,
): ViewerSnapshot {
  const stored = createInitialSnapshot(declaration.shared);
  return projectSnapshotForViewer(declaration.shared, stored, {
    viewerId: actor.actorId,
    isAuthor: actor.isAuthor,
    isAgent: actor.isAgent,
  });
}

export function cloneNullMap<T>(src: Record<string, T>): Record<string, T> {
  return Object.assign(Object.create(null), src) as Record<string, T>;
}

export function frameFingerprint(frame: V2SurfaceFrame): string {
  return JSON.stringify(frame.root);
}

export function safeErrorMessage(err: unknown): string {
  if (typeof err === "string") return err;
  try {
    if (err instanceof Error) {
      const msg = err.message;
      if (typeof msg === "string") return msg;
    }
  } catch {
    // Fall through (e.g. throwing `getPrototypeOf` Proxy or throwing `message` getter).
  }
  try {
    return String(err);
  } catch {
    try {
      return Object.prototype.toString.call(err);
    } catch {
      return `<unprintable ${typeof err}>`;
    }
  }
}
