/**
 * SproutRuntime: V2 Tier 1 host controller gluing `@sprout/compiler` (`compileSprout`),
 * `@sprout/protocol` (`projectOptimisticSnapshot`, `toWireOp`, `validateVNodeTree`),
 * QuickJS WASM + bounded LRU `SandboxPool`, and the TS-compiled Guest Runtime.
 *
 * Core security & architecture invariants:
 * 1. SINGLE SOURCE OF TRUTH: `declaration` (`shared`, `wake`, `fallbackTemplate`,
 *    `catalogVersion`) comes EXCLUSIVELY from static header extraction (`compileSprout`).
 *    Executed QuickJS `exports.*` are NEVER read for these four fields.
 * 2. Author preview DX: advisory diagnostics such as `DECLARATION_AFTER_HEADER` are
 *    preserved on every rendered `V2SurfaceFrame` so authors immediately see misplaced exports.
 * 3. Wire hygiene & transactional dispatch: side effects (`onSharedOp`, `onDraft`,
 *    `onOpenLink`, `onLocalOpRejected`, `onDelayedRemoveQueued`) are staged during QuickJS
 *    execution and emitted ONLY after `sandbox.dispatch()` returns cleanly; any failure or
 *    CPU interrupt discards all staged ops and rolls back host state atomically.
 * 4. Defense-in-depth origin check: the host independently verifies `inDispatch` and
 *    `!streaming` before accepting any guest write or host action.
 * 5. Safe LRU click replay: clicks on an evicted surface re-hydrate and render first; if
 *    shared state changed while evicted, local state was lost, or the re-hydrated tree
 *    differs from the frame the user saw, the click is NOT replayed and the fresh frame
 *    is returned instead (`replayed: false, staleFrame: true`).
 * 6. Zero-rerun theme switching: `setColorScheme()` does 0 QuickJS calls unless the
 *    component explicitly called `useColorScheme()`.
 */
import {
  StreamCompiler,
  compileSprout,
  extractSproutDeclaration,
  sourcePositionOf,
} from "@sprout/compiler";
import type { ImportDescriptor } from "@sprout/compiler";
import {
  PROTOCOL_VERSION,
  canWrite,
  computeSourceHash,
  createInitialSnapshot,
  isTransitionIrreversible,
  projectOptimisticSnapshot,
  projectSnapshotForViewer,
  renderPlainTextFallback,
  toWireOp,
} from "@sprout/protocol";
import type {
  ActorIdentity,
  FallbackOptions,
  LocalPendingOp,
  OpConflictDetail,
  OptimisticProjection,
  RejectedLocalOp,
  SharedOpAction,
  SharedOpRequest,
  SproutDeclaration,
  SproutOpRejectCode,
  StaticTreeSnapshot,
  VNodeCatalogPolicy,
  ViewerFieldState,
  ViewerSnapshot,
  ViewerStageState,
} from "@sprout/protocol";
import { extractSemanticView } from "./ax";
import type { ExtractSemanticViewOptions, HostManifest, SemanticView } from "./ax";
import { ModuleResolver, classifyDomApiError } from "./modules";
import type { ModulePolicy, PrefetchResult } from "./modules";
import { getDefaultSandboxPool } from "./pool";
import type { SandboxPool } from "./pool";
import type { ResourcePolicy } from "./resources";
import { SandboxError, createSandbox } from "./sandbox";
import type { GuestSharedOpIntent, RawGuestFrame, Sandbox, ScheduleInfo } from "./sandbox";
import type { Diagnostic, ResolveResource } from "./types";
import { isSafeHttpUrl } from "./types";
import { sanitizeV2Frame, toStaticTreeSnapshot } from "./vnodeSanitize";
import type { V2SurfaceFrame } from "./vnodeSanitize";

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
  /** Called when a local op is rejected immediately by `@sprout/protocol` optimistic validation. */
  onLocalOpRejected?(rejection: RejectedLocalOp, sourceNodeId?: string): void;
  /** Called when a `list.remove` op enters the local 5s undo window before wire send. */
  onDelayedRemoveQueued?(localOp: LocalPendingOp): void;
  /** Called when a held delayed `list.remove` is cancelled (stage lock, undo, or schema change). */
  onDelayedRemoveCancelled?(localOp: LocalPendingOp, reason: DelayedRemoveCancelReason): void;
  /** Called by `host.chat.draft(text)` inside a user event handler. */
  onDraft?(text: string): void;
  /** Called by `host.openLink(url)` inside a user event handler (verified http/https). */
  onOpenLink?(url: string): void;
  /** Called by `host.invoke(action, params)` inside a user event handler (Reverse Host Manifest actions). */
  onHostAction?(action: string, params: unknown): void;
  /** Called by `console.*` inside QuickJS. */
  onLog?(level: string, message: string): void;
  /** Called when the LRU `SandboxPool` evicts this surface's QuickJS context (useful for `/static` caching). */
  onEvict?(lastFrame: V2SurfaceFrame | null): void;
}

export interface SproutRuntimeOptions {
  /** Message ID attached to outgoing `SharedOpRequest` envelopes. */
  messageId: string;
  /** Mandatory Tier 1 component catalog policy (`ComponentName -> prop schemas`). */
  catalog: VNodeCatalogPolicy;
  /** Active host catalog version (default `"open@1"`, or `manifest.catalogVersion`). */
  catalogVersion?: string;
  /** Optional Reverse Host Manifest declaring actions, limits, and catalog conventions. */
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
  readonly error?: {
    readonly code: Diagnostic["code"];
    readonly message: string;
    readonly line?: number;
    readonly column?: number;
  };
  readonly diagnostics: readonly Diagnostic[];
}

const DEFAULT_CATALOG_VERSION = "open@1";
const DEFAULT_MAX_OPS_PER_DISPATCH = 16;
const DEFAULT_MAX_OPEN_LINKS_PER_DISPATCH = 1;
const DEFAULT_MAX_DRAFTS_PER_DISPATCH = 1;
const DEFAULT_MAX_HOST_ACTIONS_PER_DISPATCH = 4;

let nextV2ScopeNum = 1;

function isSandboxError(err: unknown): err is SandboxError {
  try {
    return err instanceof SandboxError;
  } catch {
    // Guard against exotic thrown Proxies whose `getPrototypeOf` trap throws.
    return false;
  }
}

function isInterruptedSandboxError(err: unknown): boolean {
  if (!isSandboxError(err)) return false;
  try {
    return err.interrupted === true;
  } catch {
    return false;
  }
}

function emptySnapshot(): ViewerSnapshot {
  return {
    protocolVersion: PROTOCOL_VERSION,
    seq: 0,
    lockedStates: [],
    states: {},
  };
}

function buildInitialViewerSnapshot(declaration: SproutDeclaration, actor: ActorIdentity): ViewerSnapshot {
  const stored = createInitialSnapshot(declaration.shared);
  return projectSnapshotForViewer(declaration.shared, stored, {
    viewerId: actor.actorId,
    isAuthor: actor.isAuthor,
    isAgent: actor.isAgent,
  });
}

function cloneNullMap<T>(src: Record<string, T>): Record<string, T> {
  return Object.assign(Object.create(null), src) as Record<string, T>;
}

function frameFingerprint(frame: V2SurfaceFrame): string {
  return JSON.stringify(frame.root);
}

function safeErrorMessage(err: unknown): string {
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

interface SharedHostSnapshot {
  pendingOps: LocalPendingOp[];
  delayedRemoveOpIds: Set<string>;
  aheadConflictOpIds: Set<string>;
  lastErrors: Record<string, SproutOpRejectCode>;
  conflicts: Record<string, OpConflictDetail>;
  knownConflictSeqs: Record<string, number>;
  projection: OptimisticProjection;
}

interface DispatchRollbackLog {
  readonly addedOpIds: Set<string>;
  readonly touchedErrorStates: Map<string, SproutOpRejectCode | undefined>;
  readonly touchedConflictStates: Map<string, OpConflictDetail | undefined>;
}

export class SproutRuntime {
  readonly messageId: string;
  readonly scopeId: string;
  readonly catalogVersion: string;

  private readonly catalog: VNodeCatalogPolicy;
  private readonly componentNames: readonly string[];
  private readonly manifest?: HostManifest;
  private readonly modulePolicy?: ModulePolicy;
  private allowImports: boolean;
  private readonly actor: ActorIdentity;
  private readonly callbacks: SproutRuntimeCallbacks;
  private readonly pool: SandboxPool | null;
  private readonly streamCompiler: StreamCompiler;
  private readonly now: () => number;
  private readonly opIdGen: () => string;
  private readonly maxSharedOpsPerDispatch: number;
  private readonly maxOpenLinksPerDispatch: number;
  private readonly maxDraftsPerDispatch: number;
  private readonly maxHostActionsPerDispatch: number;
  private readonly delayedRemoveMs: number;
  private readonly minRafIntervalMs: number;
  private readonly requireTrustedEvents: boolean;
  private readonly sandboxOpts: {
    isolated?: boolean;
    memoryLimit?: number;
    maxStackSize?: number;
    maxInterruptTicks?: number;
    budgetMs?: number;
  };
  private readonly resolveResource?: ResolveResource;
  private readonly resourcePolicy?: ResourcePolicy;
  private readonly limits: {
    maxNodes?: number;
    maxDepth?: number;
    maxTextLength?: number;
    maxFrameTextChars?: number;
  };

  private standaloneSandbox: Sandbox | null = null;
  private pendingStandaloneDispose = false;
  private sandboxDepth = 0;
  private flushCallbackDepth = 0;
  private inDispatch = false;
  private suppressAutoDeferredSync = false;
  private deferredSyncPending = false;
  private deferredEnvSyncPending = false;
  private stagedEffects: Array<() => void> | null = null;
  private activeDispatchRollback: DispatchRollbackLog | null = null;
  private deferredDisposeEffects: Array<() => void> = [];

  private isHydrated = false;
  private compiledCode: string | null = null;
  private strictSource: string | undefined;
  private strictSourceHash: string | undefined;
  private lastImports: readonly ImportDescriptor[] = [];
  private registeredModules: Record<string, string> = Object.create(null);
  private virtualModules: Record<string, readonly string[]> = Object.create(null);
  private streaming = false;
  private paused = false;
  private lastRafTickAt = Number.NEGATIVE_INFINITY;
  private disposed = false;

  private currentDeclaration: SproutDeclaration = { shared: {} };
  private hasExternalSnapshot: boolean;
  private confirmedSnapshot: ViewerSnapshot;
  private pendingOps: LocalPendingOp[] = [];
  private readonly delayedRemoveOpIds = new Set<string>();
  private readonly aheadConflictOpIds = new Set<string>();
  private lastErrors: Record<string, SproutOpRejectCode> = Object.create(null);
  private conflicts: Record<string, OpConflictDetail> = Object.create(null);
  private knownConflictSeqs: Record<string, number> = Object.create(null);
  private projection: OptimisticProjection;

  private chatContext: string | null;
  private reducedMotion: boolean;
  private colorScheme: "light" | "dark";
  private usesColorScheme = false;
  private hadTouchedLocalState = false;
  private userInteracted = false;
  private sandboxRanAfterInitialRender = false;
  private staleWhileEvicted = false;
  private frameStaleAfterRenderError = false;
  private lastFrameFingerprint: string | null = null;
  private hostRevision = 0;

  private compileDiagnostics: Diagnostic[] = [];
  private pendingDiagnostics: Diagnostic[] = [];
  private sharedOpsInDispatch = 0;
  private rateLimitedInDispatch = false;
  private openLinksInDispatch = 0;
  private openLinkRateLimitedInDispatch = false;
  private draftsInDispatch = 0;
  private draftRateLimitedInDispatch = false;
  private hostActionsInDispatch = 0;
  private hostActionCountsInDispatch: Record<string, number> = Object.create(null);
  private hostActionRateLimitedInDispatch = false;
  private lastFrame: V2SurfaceFrame | null = null;
  private localOpCounter = 0;

  constructor(options: SproutRuntimeOptions) {
    this.messageId = options.messageId;
    this.scopeId = options.scopeId ?? `spv2_${nextV2ScopeNum++}_`;
    this.catalog = options.catalog;
    this.manifest = options.manifest;
    this.modulePolicy = options.modulePolicy;
    this.allowImports =
      options.allowImports === true ||
      options.manifest?.allowImports === true ||
      options.modulePolicy !== undefined;
    this.catalogVersion =
      options.catalogVersion ?? options.manifest?.catalogVersion ?? DEFAULT_CATALOG_VERSION;
    this.componentNames = Object.keys(options.catalog);
    if (options.modulePolicy?.virtualModules) {
      for (const [spec, names] of Object.entries(options.modulePolicy.virtualModules)) {
        this.virtualModules[spec] = [...names];
      }
    }
    this.actor = options.actor;
    this.callbacks = options.callbacks ?? {};
    this.pool = options.pool === undefined ? getDefaultSandboxPool() : options.pool;
    this.streamCompiler = new StreamCompiler();
    this.now = options.now ?? (() => Date.now());
    this.opIdGen =
      options.nextOpId ??
      (() => `op_${++this.localOpCounter}_${Math.random().toString(36).slice(2, 8)}`);
    this.maxSharedOpsPerDispatch = options.maxSharedOpsPerDispatch ?? DEFAULT_MAX_OPS_PER_DISPATCH;
    this.maxOpenLinksPerDispatch =
      options.maxOpenLinksPerDispatch ?? DEFAULT_MAX_OPEN_LINKS_PER_DISPATCH;
    this.maxDraftsPerDispatch = options.maxDraftsPerDispatch ?? DEFAULT_MAX_DRAFTS_PER_DISPATCH;
    this.maxHostActionsPerDispatch =
      options.maxHostActionsPerDispatch ?? DEFAULT_MAX_HOST_ACTIONS_PER_DISPATCH;
    this.delayedRemoveMs = Math.max(0, options.delayedRemoveMs ?? 0);
    this.minRafIntervalMs = Math.max(0, options.minRafIntervalMs ?? 0);
    this.requireTrustedEvents = options.requireTrustedEvents === true;
    this.sandboxOpts = {
      isolated: options.isolated,
      memoryLimit: options.memoryLimit,
      maxStackSize: options.maxStackSize,
      maxInterruptTicks: options.maxInterruptTicks,
      budgetMs: options.budgetMs,
    };
    this.resolveResource = options.resolveResource;
    this.resourcePolicy = options.resourcePolicy;
    this.limits = {
      maxNodes: options.maxNodes,
      maxDepth: options.maxDepth,
      maxTextLength: options.maxTextLength,
      maxFrameTextChars: options.maxFrameTextChars,
    };

    this.chatContext = options.chatContext ?? null;
    this.reducedMotion = options.reducedMotion === true;
    this.colorScheme = options.colorScheme ?? "light";

    this.hasExternalSnapshot = options.snapshot !== undefined;
    this.confirmedSnapshot = options.snapshot ?? emptySnapshot();
    this.projection = projectOptimisticSnapshot(
      this.currentDeclaration.shared,
      this.confirmedSnapshot,
      this.pendingOps,
      this.actor,
    );
  }

  /** Authoritative static declaration extracted strictly from the file header (never QuickJS `exports`). */
  get declaration(): SproutDeclaration {
    return this.currentDeclaration;
  }

  get frame(): V2SurfaceFrame | null {
    return this.lastFrame;
  }

  get hydrated(): boolean {
    return this.pool
      ? this.pool.has(this.scopeId) && this.isHydrated
      : this.standaloneSandbox !== null && this.isHydrated;
  }

  /** Current optimistically projected `ViewerSnapshot`. */
  get projectedSnapshot(): ViewerSnapshot {
    return this.projection.snapshot;
  }

  /** Latest server-confirmed `ViewerSnapshot` (without optimistic pending overlays). */
  get confirmedViewerSnapshot(): ViewerSnapshot {
    return this.confirmedSnapshot;
  }

  /** True when the latest rendered frame is stale (evicted after state/theme mutation or failed sync re-render). */
  get frameStale(): boolean {
    return this.staleWhileEvicted || this.frameStaleAfterRenderError;
  }

  /** True when a synchronous re-render failed after a state mutation/rollback, leaving `frame` stale. */
  get renderErrorStale(): boolean {
    return this.frameStaleAfterRenderError;
  }

  getPendingOps(): readonly LocalPendingOp[] {
    return [...this.pendingOps];
  }

  /** Structured imports discovered in the latest compiled source (for parallel Multi-CDN prefetch). */
  get imports(): readonly ImportDescriptor[] {
    return this.lastImports;
  }

  /** Whether background timer/rAF ticking is paused (e.g. offscreen or background tab). */
  get isPaused(): boolean {
    return this.paused;
  }

  /** Pauses timer/rAF execution and lowers pool eviction priority while offscreen/hidden. */
  pause(): void {
    this.paused = true;
    this.pool?.setPriority(this.scopeId, "low");
  }

  /** Resumes timer/rAF execution when the card returns to viewport/foreground. */
  resume(): void {
    this.paused = false;
    this.pool?.setPriority(this.scopeId, this.userInteracted ? "interactive" : "normal");
  }

  /** Returns current live QuickJS heap memory usage (or `{ used: 0, limit }` if not hydrated). */
  memory(): { used: number; limit: number } {
    if (this.disposed || !this.hydrated) {
      return { used: 0, limit: this.sandboxOpts.memoryLimit ?? 32 * 1024 * 1024 };
    }
    if (this.pool) {
      const m = this.pool.peekSandbox(this.scopeId, (sb) => sb.memory());
      return m ?? { used: 0, limit: this.sandboxOpts.memoryLimit ?? 32 * 1024 * 1024 };
    }
    return this.standaloneSandbox
      ? this.standaloneSandbox.memory()
      : { used: 0, limit: this.sandboxOpts.memoryLimit ?? 32 * 1024 * 1024 };
  }

  /**
   * Synchronously registers preloaded pure-JS/React module sources (`specifier -> JS code`)
   * for guest `require(spec)` / `import` statements. Applied immediately to a live sandbox
   * and replayed automatically after any LRU re-hydration.
   */
  registerModules(modules: Readonly<Record<string, string>>): void {
    if (this.disposed) return;
    this.allowImports = true;
    for (const [spec, src] of Object.entries(modules)) {
      if (typeof spec === "string" && typeof src === "string") {
        this.registeredModules[spec] = src;
      }
    }
    if (this.hydrated && this.sandboxDepth === 0) {
      if (this.pool) {
        this.pool.peekSandbox(this.scopeId, (sb) => sb.registerModules(this.registeredModules));
      } else {
        this.standaloneSandbox?.registerModules(this.registeredModules);
      }
    }
  }

  /** Registers virtual host component modules (`specifier -> component names[]`). */
  registerVirtualModules(modules: Readonly<Record<string, readonly string[]>>): void {
    if (this.disposed) return;
    this.allowImports = true;
    for (const [spec, names] of Object.entries(modules)) {
      if (typeof spec === "string" && Array.isArray(names)) {
        this.virtualModules[spec] = [...names];
      }
    }
    if (this.hydrated && this.sandboxDepth === 0) {
      if (this.pool) {
        this.pool.peekSandbox(this.scopeId, (sb) => sb.registerVirtualModules(this.virtualModules));
      } else {
        this.standaloneSandbox?.registerVirtualModules(this.virtualModules);
      }
    }
  }

  /**
   * Asynchronously prefetches all modules declared in the latest compiled source (or explicit
   * `imports`) using the configured `ModulePolicy` / `ModuleResolver`, then registers them
   * synchronously into this runtime.
   */
  async prefetchModules(
    resolverOrPolicy?: ModuleResolver | ModulePolicy,
    imports: readonly ImportDescriptor[] = this.lastImports,
  ): Promise<PrefetchResult> {
    const resolver =
      resolverOrPolicy instanceof ModuleResolver
        ? resolverOrPolicy
        : new ModuleResolver(
            resolverOrPolicy ??
              this.modulePolicy ?? {
                providers: [],
                hostComponentNames: this.componentNames,
              },
          );
    const res = await resolver.prefetchImports(imports);
    if (!this.disposed && Object.keys(res.modules).length > 0) {
      this.registerModules(res.modules);
    }
    return res;
  }

  /**
   * Extracts a same-source Semantic View (zero raw JSX, zero internal seq/orderKey noise,
   * decoupled from wake) combining shared state and card-reported `useSemanticValue` entries.
   */
  getSemanticView(opts: ExtractSemanticViewOptions = {}): SemanticView {
    return extractSemanticView(this.currentDeclaration, this.projection.snapshot, {
      id: this.messageId,
      ...(this.lastFrame?.semanticValues ? { semanticValues: this.lastFrame.semanticValues } : {}),
      ...opts,
    });
  }

  getStaticSnapshot(): StaticTreeSnapshot | null {
    if (
      this.streaming ||
      this.staleWhileEvicted ||
      this.frameStaleAfterRenderError ||
      this.pendingOps.length > 0 ||
      this.delayedRemoveOpIds.size > 0
    ) {
      return null;
    }
    return this.lastFrame ? toStaticTreeSnapshot(this.lastFrame) : null;
  }

  /**
   * Re-hydrates an evicted surface (or refreshes a stale frame) so an on-screen card reflects
   * authoritative server state updates immediately without waiting for a click.
   */
  refresh(): V2SurfaceFrame | null {
    if (this.disposed || !this.compiledCode || this.sandboxDepth > 0 || this.flushCallbackDepth > 0) {
      return null;
    }
    if (this.hydrated && !this.staleWhileEvicted) {
      return this.lastFrame;
    }
    try {
      let didRehydrateNow = false;
      const frame = this.withActiveSandbox((sandbox, didRehydrate) => {
        didRehydrateNow = didRehydrate;
        if (!didRehydrate) {
          sandbox.setSharedV2(this.buildGuestSharedPayloadJson(), false);
        }
        return this.finalizeFrame(sandbox.render());
      });
      this.staleWhileEvicted = false;
      if (didRehydrateNow) {
        this.sandboxRanAfterInitialRender = false;
        this.hadTouchedLocalState = false;
      }
      return frame;
    } catch (err) {
      this.frameStaleAfterRenderError = true;
      this.handleUnguardedSandboxError(err);
      return null;
    }
  }

  renderPlainTextFallback(opts?: FallbackOptions): string {
    return renderPlainTextFallback(this.currentDeclaration.shared, this.projection.snapshot, {
      ...(this.currentDeclaration.fallbackTemplate !== undefined
        ? { template: this.currentDeclaration.fallbackTemplate }
        : {}),
      ...opts,
    });
  }

  /**
   * Compiles and executes Sprout V2 TSX source.
   * Strict mode (`streaming: false`, default) uses `compileSprout` (header-only static extraction
   * + strict Sucrase compilation) and surfaces `DECLARATION_AFTER_HEADER` / `SHARED_SCHEMA_ERROR`.
   *
   * If a strict update fails after a streaming update, streaming write-protection stays active
   * so the surviving leniently-compiled frame can never emit shared writes or host actions.
   */
  updateSource(source: string, opts: { streaming?: boolean } = {}): SproutRuntimeUpdateResult {
    if (this.disposed) {
      return { frame: null, declaration: this.currentDeclaration, diagnostics: [] };
    }
    if (this.sandboxDepth > 0) {
      const error = {
        code: "RUNTIME_ERROR" as const,
        message: "Re-entrant updateSource() is not allowed while the sandbox is executing.",
      };
      return {
        frame: this.lastFrame,
        declaration: this.currentDeclaration,
        error,
        diagnostics: [{ code: error.code, message: error.message }],
      };
    }

    this.pendingDiagnostics = [];
    const wantStreaming = opts.streaming === true;

    if (wantStreaming) {
      const prevStreaming = this.streaming;
      const prevDecl = this.currentDeclaration;
      const prevState = {
        declaration: this.currentDeclaration,
        compileDiagnostics: this.compileDiagnostics,
        compiledCode: this.compiledCode,
        strictSource: this.strictSource,
        strictSourceHash: this.strictSourceHash,
        confirmedSnapshot: this.confirmedSnapshot,
        shared: this.snapshotSharedState(),
      };
      this.streaming = true;
      const extracted = extractSproutDeclaration(source);
      const schemaCancelEffects: Array<() => void> = [];
      if (extracted.ok) {
        this.applyDeclaration(extracted.declaration, [], schemaCancelEffects);
      }
      let compiled;
      try {
        compiled = this.streamCompiler.update(source);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        const pos = /\((\d+):(\d+)\)/.exec(message);
        const error = {
          code: "COMPILE_ERROR" as const,
          message,
          ...(pos ? { line: Number(pos[1]), column: Number(pos[2]) } : {}),
        };
        this.currentDeclaration = prevState.declaration;
        this.compileDiagnostics = prevState.compileDiagnostics;
        this.confirmedSnapshot = prevState.confirmedSnapshot;
        this.restoreSharedState(prevState.shared);
        this.streaming = this.compiledCode === null ? true : prevStreaming;
        return {
          frame: this.lastFrame,
          declaration: this.currentDeclaration,
          error,
          diagnostics: [
            ...this.flushPendingDiagnostics(),
            { code: error.code, message: error.message },
          ],
        };
      }
      this.lastImports = compiled.imports ?? [];
      if (!compiled.hasDefault || !compiled.code) {
        this.flushCallbacks(schemaCancelEffects, { stopOnDispose: true });
        return {
          frame: this.lastFrame,
          declaration: this.currentDeclaration,
          imports: compiled.imports,
          diagnostics: this.flushPendingDiagnostics(),
        };
      }
      if (
        prevStreaming &&
        !compiled.changed &&
        this.lastFrame !== null &&
        this.compiledCode === compiled.code &&
        this.currentDeclaration === prevDecl &&
        !this.staleWhileEvicted &&
        schemaCancelEffects.length === 0
      ) {
        return {
          frame: this.lastFrame,
          declaration: this.currentDeclaration,
          imports: compiled.imports,
          diagnostics: this.lastFrame.diagnostics ?? [],
        };
      }
      this.compiledCode = compiled.code;
      this.strictSource = undefined;
      this.strictSourceHash = undefined;
      try {
        const frame = this.withActiveSandbox(
          (sandbox) => {
            sandbox.setSharedV2(this.buildGuestSharedPayloadJson(), false);
            sandbox.load(compiled.code, true);
            return this.finalizeFrame(sandbox.render());
          },
          true,
        );
        this.staleWhileEvicted = false;
        this.sandboxRanAfterInitialRender = false;
        this.deferredSyncPending = false;
        this.flushCallbacks(schemaCancelEffects, { stopOnDispose: true });
        return {
          frame,
          declaration: this.currentDeclaration,
          imports: compiled.imports,
          diagnostics: frame.diagnostics ?? [],
        };
      } catch (err) {
        this.currentDeclaration = prevState.declaration;
        this.compileDiagnostics = prevState.compileDiagnostics;
        this.compiledCode = prevState.compiledCode;
        this.strictSource = prevState.strictSource;
        this.strictSourceHash = prevState.strictSourceHash;
        this.confirmedSnapshot = prevState.confirmedSnapshot;
        this.restoreSharedState(prevState.shared);
        // Keep streaming=true if the previous loaded frame was streaming, else preserve prior flag.
        this.streaming = prevState.compiledCode === null ? true : prevStreaming;
        if (isInterruptedSandboxError(err) || !prevStreaming) {
          // If a failed streaming load ran untrusted module code inside a previously strict sandbox,
          // invalidate the sandbox so failed streaming side effects cannot leak into strict mode.
          this.invalidateSandbox();
        }
        const error = this.errorFrom(err);
        return {
          frame: this.lastFrame,
          declaration: this.currentDeclaration,
          imports: compiled.imports,
          error,
          diagnostics: [
            ...this.flushPendingDiagnostics(),
            {
              code: error.code,
              message: error.message,
              ...(error.line !== undefined ? { line: error.line, column: error.column } : {}),
            },
          ],
        };
      }
    }

    // Strict V2 build: header extraction is the single source of truth.
    // Do NOT clear `this.streaming` until strict compile + load + render all succeed!
    const compiled = compileSprout(source);
    if (!compiled.ok || compiled.code === null) {
      const errInfo = compiled.error ?? {
        code: "COMPILE_ERROR" as const,
        message: "Failed to compile Sprout source.",
      };
      const diags: Diagnostic[] =
        compiled.diagnostics.length > 0
          ? compiled.diagnostics.map((d) => ({
              code: errInfo.code,
              message: `${d.path}: ${d.message}`,
              ...(d.line !== undefined ? { line: d.line, column: d.column } : {}),
            }))
          : [
              {
                code: errInfo.code,
                message: errInfo.message,
                ...(errInfo.line !== undefined ? { line: errInfo.line, column: errInfo.column } : {}),
              },
            ];
      return {
        frame: this.lastFrame,
        declaration: this.currentDeclaration,
        imports: compiled.imports,
        error: errInfo,
        diagnostics: diags,
      };
    }
    this.lastImports = compiled.imports ?? [];

    const advisoryDiags: Diagnostic[] = compiled.diagnostics.map((d) => ({
      code: d.code === "DECLARATION_AFTER_HEADER" ? "DECLARATION_AFTER_HEADER" : "SHARED_SCHEMA_ERROR",
      message: d.message,
      ...(d.line !== undefined ? { line: d.line, column: d.column } : {}),
    }));

    // Snapshot committed host state so failed load/render rolls back atomically.
    const prevState = {
      declaration: this.currentDeclaration,
      compileDiagnostics: this.compileDiagnostics,
      compiledCode: this.compiledCode,
      strictSource: this.strictSource,
      strictSourceHash: this.strictSourceHash,
      confirmedSnapshot: this.confirmedSnapshot,
      shared: this.snapshotSharedState(),
    };

    const schemaCancelEffects: Array<() => void> = [];
    this.applyDeclaration(compiled.declaration, advisoryDiags, schemaCancelEffects);
    this.compiledCode = compiled.code;
    this.strictSource = source;
    this.strictSourceHash = computeSourceHash(source);

    try {
      const frame = this.withActiveSandbox(
        (sandbox) => {
          sandbox.setSharedV2(this.buildGuestSharedPayloadJson(), false);
          sandbox.load(compiled.code!, false);
          return this.finalizeFrame(sandbox.render());
        },
        true,
      );
      this.streaming = false;
      this.staleWhileEvicted = false;
      this.sandboxRanAfterInitialRender = false;
      this.deferredSyncPending = false;
      this.flushCallbacks(schemaCancelEffects, { stopOnDispose: true });
      return {
        frame,
        declaration: this.currentDeclaration,
        imports: compiled.imports,
        diagnostics: frame.diagnostics ?? [],
      };
    } catch (err) {
      const error = this.errorFrom(err, source);
      const failedDiags: Diagnostic[] = [
        ...this.compileDiagnostics,
        ...this.flushPendingDiagnostics(),
        {
          code: error.code,
          message: error.message,
          ...(error.line !== undefined ? { line: error.line, column: error.column } : {}),
        },
      ];
      this.currentDeclaration = prevState.declaration;
      this.compileDiagnostics = prevState.compileDiagnostics;
      this.compiledCode = prevState.compiledCode;
      this.strictSource = prevState.strictSource;
      this.strictSourceHash = prevState.strictSourceHash;
      this.confirmedSnapshot = prevState.confirmedSnapshot;
      this.restoreSharedState(prevState.shared);
      // Issue #33 #1: ALWAYS invalidate the sandbox on failed strict load/render so partially
      // executed untrusted top-level code (e.g. `globalThis.leak = 1000`) can never pollute the
      // surviving live sandbox or diverge from post-eviction replay.
      this.invalidateSandbox();
      return {
        frame: this.lastFrame,
        declaration: this.currentDeclaration,
        imports: compiled.imports,
        error,
        diagnostics: failedDiags,
      };
    }
  }

  /**
   * Dispatches a user event handler by its deterministic string `handlerId`.
   *
   * Per-click CPU budget envelope (Issue #33 #7):
   * - Each phase gets its own independent deterministic op-tick / wall-clock budget:
   *   rehydrate `load` + rehydrate `render` + `dispatch` + up to 1 coalesced post-echo
   *   `render` (at most ~4× per-phase budget on an evicted card with local echo).
   * - All due timers within a single `tick()` share one per-phase budget.
   *
   * Safety guarantees:
   * - If the surface was evicted from the LRU `SandboxPool`, re-hydrates and renders first.
   *   If shared state changed while evicted, local state was lost, or the re-hydrated tree
   *   differs from the frame the user saw, the click is NOT replayed (`replayed: false,
   *   staleFrame: true`) and the up-to-date frame is returned instead.
   * - Transactional side effects: all `onSharedOp` / `onDraft` / `onOpenLink` / `onHostAction` /
   *   rejection callbacks are staged during QuickJS execution and flushed ONLY after
   *   `sandbox.dispatch()` completes cleanly. Any exception or CPU interrupt discards staged ops
   *   and rolls back host state atomically.
   */
  dispatch(
    handlerId: string,
    args: readonly unknown[] = [],
    opts: DispatchOptions = {},
  ): SproutRuntimeUpdateResult {
    if (this.disposed || !this.compiledCode) {
      return { frame: null, declaration: this.currentDeclaration, diagnostics: [] };
    }
    if (this.sandboxDepth > 0) {
      const error = {
        code: "RUNTIME_ERROR" as const,
        message: "Re-entrant dispatch() is not allowed while the sandbox is executing.",
      };
      return {
        frame: this.lastFrame,
        declaration: this.currentDeclaration,
        replayed: false,
        error,
        diagnostics: [{ code: error.code, message: error.message }],
      };
    }

    if (
      opts.expectedRevision !== undefined &&
      this.lastFrame !== null &&
      opts.expectedRevision !== this.lastFrame.revision
    ) {
      return {
        frame: this.lastFrame,
        declaration: this.currentDeclaration,
        replayed: false,
        staleFrame: true,
        diagnostics: [],
      };
    }

    const seenFingerprint = this.ensureLastFrameFingerprint();
    const wasStaleWhileEvicted = this.staleWhileEvicted;
    const wasLocalStateTouched = this.hadTouchedLocalState;
    const wasSandboxRanAfterInitialRender = this.sandboxRanAfterInitialRender;
    const revBefore = this.hostRevision;

    const prevSuppress = this.suppressAutoDeferredSync;
    const prevRollback = this.activeDispatchRollback;
    const prevStaged = this.stagedEffects;

    const dispatchRollback: DispatchRollbackLog = {
      addedOpIds: new Set(),
      touchedErrorStates: new Map(),
      touchedConflictStates: new Map(),
    };
    const staged: Array<() => void> = [];

    this.activeDispatchRollback = dispatchRollback;
    this.stagedEffects = staged;
    this.suppressAutoDeferredSync = true;
    this.sharedOpsInDispatch = 0;
    this.rateLimitedInDispatch = false;
    this.openLinksInDispatch = 0;
    this.openLinkRateLimitedInDispatch = false;
    this.draftsInDispatch = 0;
    this.draftRateLimitedInDispatch = false;
    this.hostActionsInDispatch = 0;
    this.hostActionCountsInDispatch = Object.create(null);
    this.hostActionRateLimitedInDispatch = false;
    this.pendingDiagnostics = [];

    let skippedReplayFrame: V2SurfaceFrame | null = null;
    let frame: V2SurfaceFrame | null = null;
    let dispatchDiags: Diagnostic[] = [];
    const callbackErrors: Diagnostic[] = [];
    let postFlushError: SproutRuntimeUpdateResult["error"] | undefined;
    let postFlushStale = false;

    try {
      try {
        const raw = this.withActiveSandbox((sandbox, didRehydrate) => {
          if (didRehydrate) {
            const rehydratedRaw = sandbox.render();
            const rehydratedFrame = this.finalizeFrame(rehydratedRaw);
            const rehydratedFp = frameFingerprint(rehydratedFrame);
            this.staleWhileEvicted = false;
            const treeMatchesSeen = seenFingerprint !== null && rehydratedFp === seenFingerprint;
            if (
              wasStaleWhileEvicted ||
              wasLocalStateTouched ||
              wasSandboxRanAfterInitialRender ||
              !treeMatchesSeen
            ) {
              // Fresh re-hydration render just completed with nothing else executed yet.
              this.sandboxRanAfterInitialRender = false;
              skippedReplayFrame = rehydratedFrame;
              return null;
            }
          }
          this.inDispatch = true;
          this.sandboxRanAfterInitialRender = true;
          try {
            return sandbox.dispatch(handlerId, args, this.requireTrustedEvents);
          } finally {
            this.inDispatch = false;
          }
        });

        this.stagedEffects = prevStaged;
        this.activeDispatchRollback = prevRollback;

        if (skippedReplayFrame !== null) {
          const freshFrame: V2SurfaceFrame = skippedReplayFrame;
          return {
            frame: freshFrame,
            declaration: this.currentDeclaration,
            replayed: false,
            staleFrame: true,
            diagnostics: freshFrame.diagnostics ?? [],
          };
        }

        dispatchDiags = this.flushPendingDiagnostics();
        if (this.deferredSyncPending) {
          // A snapshot/confirm/reject arrived re-entrantly (e.g. from `onLog`) during dispatch:
          // render the fresh authoritative state once in its own per-phase budget.
          this.deferredSyncPending = false;
          frame = this.syncSharedToSandboxAndRenderStrict(dispatchDiags);
        } else if (raw !== null) {
          frame = this.finalizeFrame(raw, dispatchDiags);
        }
        if (!this.paused) {
          this.userInteracted = true;
          this.pool?.setPriority(this.scopeId, "interactive");
        }
      } catch (err) {
        this.inDispatch = false;
        this.stagedEffects = prevStaged;
        this.activeDispatchRollback = prevRollback;

        // Scoped rollback: undo ONLY ops & error/conflict entries created by THIS dispatch.
        // Never clobber authoritative `confirmedSnapshot`, `confirmSharedOp`, or `rejectSharedOp`
        // updates delivered by the host (e.g. from `onLog`) while this dispatch was running.
        const hadAddedOps = dispatchRollback.addedOpIds.size > 0;
        if (hadAddedOps) {
          this.pendingOps = this.pendingOps.filter((op) => !dispatchRollback.addedOpIds.has(op.opId));
          for (const id of dispatchRollback.addedOpIds) {
            this.delayedRemoveOpIds.delete(id);
          }
        }
        for (const [state, prevCode] of dispatchRollback.touchedErrorStates) {
          if (prevCode === undefined) delete this.lastErrors[state];
          else this.lastErrors[state] = prevCode;
        }
        for (const [state, prevConflict] of dispatchRollback.touchedConflictStates) {
          if (prevConflict === undefined) delete this.conflicts[state];
          else this.conflicts[state] = prevConflict;
        }
        this.recomputeProjection();

        const hadDeferredHostSync = this.deferredSyncPending;
        this.deferredSyncPending = false;
        const preErrorDiags = this.flushPendingDiagnostics();
        const error = this.errorFrom(err, this.strictSource);

        if (isInterruptedSandboxError(err)) {
          this.invalidateSandbox();
          if (hadDeferredHostSync) {
            this.staleWhileEvicted = true;
          }
        } else if (this.hydrated && !this.disposed) {
          if (hadDeferredHostSync) {
            // Host delivered an authoritative snapshot/confirm/reject during the failing dispatch:
            // re-render the surviving sandbox so `this.lastFrame` reflects the authoritative state.
            this.syncSharedToSandboxAndRender();
          } else if (hadAddedOps || dispatchRollback.touchedErrorStates.size > 0) {
            try {
              this.withActiveSandbox(
                (sandbox) => {
                  sandbox.setSharedV2(this.buildGuestSharedPayloadJson(), false);
                },
                true,
              );
            } catch {
              this.invalidateSandbox();
            }
          }
        }

        return {
          frame: this.lastFrame,
          declaration: this.currentDeclaration,
          replayed: false,
          error,
          diagnostics: [
            ...this.compileDiagnostics,
            ...preErrorDiags,
            {
              code: error.code,
              message: error.message,
              ...(error.line !== undefined ? { line: error.line, column: error.column } : {}),
            },
          ],
        };
      }

      // Flush staged side-effect callbacks OUTSIDE the rollback `try/catch` AFTER QuickJS has
      // exited and host state is committed. Each callback is isolated in its own `try/catch`,
      // stops immediately if an earlier callback called `dispose()`, and coalesces synchronous
      // local-echo `confirmSharedOp` / `setViewerSnapshot` / `rejectSharedOp` calls into a single
      // post-flush re-render (each phase independently bounded).
      if (!this.disposed) {
        this.flushCallbacks(staged, { stopOnDispose: true, collectErrors: callbackErrors });
      }

      if (
        this.deferredSyncPending &&
        !this.disposed &&
        this.flushCallbackDepth === 0 &&
        this.sandboxDepth === 0
      ) {
        this.deferredSyncPending = false;
        if (this.hydrated) {
          try {
            const synced = this.syncSharedToSandboxAndRenderStrict();
            if (synced !== null) frame = synced;
          } catch (syncErr) {
            if (isInterruptedSandboxError(syncErr)) {
              this.invalidateSandbox();
              this.staleWhileEvicted = true;
            }
            postFlushError = this.errorFrom(syncErr, this.strictSource);
            callbackErrors.push({
              code: postFlushError.code,
              message: postFlushError.message,
              ...(postFlushError.line !== undefined
                ? { line: postFlushError.line, column: postFlushError.column }
                : {}),
            });
          }
        } else {
          // Surface was evicted during callback flush after a confirmed/snapshot update arrived:
          // clear the pending flag, mark the cached frame stale for next re-hydration, and surface `staleFrame`.
          this.staleWhileEvicted = true;
          postFlushStale = true;
        }
      }

      // Issue #33 #4: make `staleFrame: true` independent of callback order when eviction happens
      // BEFORE confirm/snapshot in the same callback flush (`confirmSharedOp` set `staleWhileEvicted`
      // without setting `deferredSyncPending` because `!hydrated`).
      if (!this.disposed && !this.hydrated && this.staleWhileEvicted) {
        postFlushStale = true;
      }

      const frameUpdated = frame !== null || this.hostRevision !== revBefore;
      const finalFrame = this.disposed ? frame : (frameUpdated ? this.lastFrame : null);
      const baseDiagnostics = finalFrame?.diagnostics ?? dispatchDiags;
      const diagnostics =
        callbackErrors.length > 0 ? [...baseDiagnostics, ...callbackErrors] : baseDiagnostics;
      return {
        frame: finalFrame,
        declaration: this.currentDeclaration,
        replayed: true,
        ...(postFlushStale ? { staleFrame: true } : {}),
        ...(postFlushError ? { error: postFlushError } : {}),
        diagnostics,
      };
    } finally {
      this.inDispatch = false;
      this.suppressAutoDeferredSync = prevSuppress;
      this.stagedEffects = prevStaged;
      this.activeDispatchRollback = prevRollback;
      this.sharedOpsInDispatch = 0;
      this.rateLimitedInDispatch = false;
      this.openLinksInDispatch = 0;
      this.openLinkRateLimitedInDispatch = false;
      this.draftsInDispatch = 0;
      this.draftRateLimitedInDispatch = false;
      this.hostActionsInDispatch = 0;
      this.hostActionCountsInDispatch = Object.create(null);
      this.hostActionRateLimitedInDispatch = false;
    }
  }

  /** Updates the authoritative server-confirmed snapshot and reconciles pending ops. */
  setViewerSnapshot(snapshot: ViewerSnapshot): V2SurfaceFrame | null {
    if (this.disposed) return null;
    this.hasExternalSnapshot = true;
    const cancelEffects = this.reconcileConfirmedSnapshot(snapshot);
    if (!this.hydrated) {
      this.staleWhileEvicted = true;
      this.flushCallbacks(cancelEffects);
      return null;
    }
    if (this.sandboxDepth > 0 || this.flushCallbackDepth > 0) {
      this.deferredSyncPending = true;
      this.flushCallbacks(cancelEffects, { stopOnDispose: true });
      return null;
    }
    const frame = this.syncSharedToSandboxAndRender();
    this.flushCallbacks(cancelEffects, { stopOnDispose: true });
    return frame;
  }

  /** Confirms a pending operation by `opId` (and optionally applies the authoritative next snapshot). */
  confirmSharedOp(opId: string, nextConfirmedSnapshot?: ViewerSnapshot): V2SurfaceFrame | null {
    if (this.disposed) return null;
    this.pendingOps = this.pendingOps.filter((op) => op.opId !== opId);
    this.delayedRemoveOpIds.delete(opId);
    this.aheadConflictOpIds.delete(opId);
    let cancelEffects: Array<() => void> = [];
    if (nextConfirmedSnapshot) {
      this.hasExternalSnapshot = true;
      cancelEffects = this.reconcileConfirmedSnapshot(nextConfirmedSnapshot);
    } else {
      this.recomputeProjection();
    }
    if (!this.hydrated) {
      this.staleWhileEvicted = true;
      this.flushCallbacks(cancelEffects, { stopOnDispose: true });
      return null;
    }
    if (this.sandboxDepth > 0 || this.flushCallbackDepth > 0) {
      this.deferredSyncPending = true;
      this.flushCallbacks(cancelEffects, { stopOnDispose: true });
      return null;
    }
    const frame = this.syncSharedToSandboxAndRender();
    this.flushCallbacks(cancelEffects, { stopOnDispose: true });
    return frame;
  }

  /** Rolls back a rejected operation, records its `SproutOpRejectCode` (and optional conflict), and re-renders. */
  rejectSharedOp(
    opId: string,
    code: SproutOpRejectCode,
    _message?: string,
    conflict?: OpConflictDetail,
  ): V2SurfaceFrame | null {
    if (this.disposed) return null;
    const target = this.pendingOps.find((op) => op.opId === opId);
    this.pendingOps = this.pendingOps.filter((op) => op.opId !== opId);
    this.delayedRemoveOpIds.delete(opId);
    this.aheadConflictOpIds.delete(opId);
    if (target) {
      this.lastErrors[target.state] = code;
      this.activeDispatchRollback?.touchedErrorStates.delete(target.state);
      if (conflict) {
        this.conflicts[target.state] = conflict;
        this.knownConflictSeqs[target.state] = Math.max(
          this.knownConflictSeqs[target.state] ?? 0,
          conflict.currentSeq,
        );
        this.activeDispatchRollback?.touchedConflictStates.delete(target.state);
      }
    }
    this.recomputeProjection();
    if (!this.hydrated) {
      this.staleWhileEvicted = true;
      return null;
    }
    if (this.sandboxDepth > 0 || this.flushCallbackDepth > 0) {
      this.deferredSyncPending = true;
      return null;
    }
    return this.syncSharedToSandboxAndRender();
  }

  /**
   * Cancels an unconfirmed pending operation cleanly WITHOUT recording a rule rejection error.
   * Used when the user cancels an irreversible `stage.advance` confirmation prompt or when a
   * transport/network failure rolls back optimistic state while the host shows a Retry bar.
   */
  cancelPendingOp(opId: string): V2SurfaceFrame | null {
    if (this.disposed) return null;
    const existed = this.pendingOps.some((op) => op.opId === opId);
    if (!existed) return null;
    this.pendingOps = this.pendingOps.filter((op) => op.opId !== opId);
    this.delayedRemoveOpIds.delete(opId);
    this.aheadConflictOpIds.delete(opId);
    this.recomputeProjection();
    if (!this.hydrated) {
      this.staleWhileEvicted = true;
      return null;
    }
    if (this.sandboxDepth > 0 || this.flushCallbackDepth > 0) {
      this.deferredSyncPending = true;
      return null;
    }
    return this.syncSharedToSandboxAndRender();
  }

  /** Clears recorded `lastError` and `conflict` feedback for a state (e.g. "Use theirs" dismissal). */
  clearStateFeedback(state: string): V2SurfaceFrame | null {
    if (this.disposed) return null;
    const hadError = Object.hasOwn(this.lastErrors, state);
    const hadConflict = Object.hasOwn(this.conflicts, state);
    delete this.knownConflictSeqs[state];
    if (!hadError && !hadConflict) return null;
    delete this.lastErrors[state];
    delete this.conflicts[state];
    if (!this.hydrated) {
      this.staleWhileEvicted = true;
      return null;
    }
    if (this.sandboxDepth > 0 || this.flushCallbackDepth > 0) {
      this.deferredSyncPending = true;
      return null;
    }
    return this.syncSharedToSandboxAndRender();
  }

  /**
   * Host-only submission path for retrying a transport-failed op (preserving its original `opId`)
   * or resolving an `ifSeq` conflict ("Keep mine" with a fresh `opId` and updated `ifSeq`).
   * Validates strictly through `@sprout/protocol`'s `projectOptimisticSnapshot` against the
   * current authoritative snapshot and locks; never exposed to guest code.
   */
  submitHostOp(
    request: SharedOpRequest,
    opts: { sourceNodeId?: string; opId?: string } = {},
  ): HostOpSubmitResult {
    const stateName = typeof request.state === "string" ? request.state : "";
    if (this.disposed || this.streaming || this.sandboxDepth > 0) {
      return {
        ok: false,
        rejection: {
          opId: opts.opId ?? request.opId,
          state: stateName,
          code: "validation_failed",
          message: "Host op submission is unavailable while disposed, streaming, or executing.",
        },
        frame: this.lastFrame,
      };
    }

    const schema = this.currentDeclaration.shared;
    if (!Object.hasOwn(schema, stateName)) {
      return {
        ok: false,
        rejection: {
          opId: opts.opId ?? request.opId,
          state: stateName,
          code: "validation_failed",
          message: `Unknown shared state "${stateName}".`,
        },
        frame: this.lastFrame,
      };
    }

    const spec = schema[stateName]!;
    const opId = opts.opId ?? request.opId ?? this.opIdGen();
    const isListAppend = spec.kind === "list" && request.op.type === "append";

    const localOp: LocalPendingOp = {
      messageId: this.messageId,
      state: stateName,
      op: request.op,
      opId,
      ...(request.ifSeq !== undefined ? { ifSeq: request.ifSeq } : {}),
      ...(opts.sourceNodeId ? { sourceNodeId: opts.sourceNodeId } : {}),
      enqueuedAt: this.now(),
      ...(isListAppend ? { provisionalItemId: `pending_${opId}` } : {}),
    };

    // If the host is resolving a server-reported conflict (`Keep mine` with `ifSeq === conflict.currentSeq`)
    // before the corresponding WebSocket snapshot has caught up to `conflict.currentSeq`, validate schema,
    // locks, and permissions locally without falsely rejecting `ifSeq` against the older cached seq — while
    // STILL sending the exact `ifSeq` over the wire and STILL rejecting if `confirmedSnapshot` already moved past it.
    const confirmedState = this.confirmedSnapshot.states[stateName];
    const confirmedSeq =
      confirmedState && "seq" in confirmedState && typeof confirmedState.seq === "number"
        ? confirmedState.seq
        : 0;
    const resolvingAheadConflict =
      request.ifSeq !== undefined &&
      (this.conflicts[stateName]?.currentSeq === request.ifSeq ||
        this.knownConflictSeqs[stateName] === request.ifSeq) &&
      confirmedSeq < request.ifSeq;

    const nextPending = [...this.pendingOps.filter((p) => p.opId !== opId), localOp];
    const nextProj = projectOptimisticSnapshot(
      schema,
      this.confirmedSnapshot,
      this.toProjectionOps(nextPending, resolvingAheadConflict ? opId : undefined),
      this.actor,
    );
    const localRejection = nextProj.rejectedLocalOps.find((r) => r.opId === opId);
    if (localRejection) {
      this.lastErrors[stateName] = localRejection.code;
      const frame =
        this.hydrated && this.flushCallbackDepth === 0
          ? this.syncSharedToSandboxAndRender()
          : ((this.staleWhileEvicted = !this.hydrated || this.staleWhileEvicted),
            (this.deferredSyncPending = this.hydrated || this.deferredSyncPending),
            this.lastFrame);
      return { ok: false, rejection: localRejection, frame };
    }

    this.pendingOps = nextPending;
    if (resolvingAheadConflict) {
      this.aheadConflictOpIds.add(opId);
    } else {
      this.aheadConflictOpIds.delete(opId);
    }
    this.projection = nextProj;
    delete this.lastErrors[stateName];
    delete this.conflicts[stateName];

    let isIrreversible = false;
    if (spec.kind === "stage" && request.op.type === "advance") {
      const stageState = this.confirmedSnapshot.states[stateName] as ViewerStageState | undefined;
      const currentStage = stageState?.current ?? spec.initial ?? spec.stages[0] ?? "";
      isIrreversible = isTransitionIrreversible(spec, currentStage, request.op.to);
    }

    let frame: V2SurfaceFrame | null = null;
    if (!this.hydrated) {
      this.staleWhileEvicted = true;
    } else if (this.flushCallbackDepth > 0) {
      this.deferredSyncPending = true;
    } else {
      frame = this.syncSharedToSandboxAndRender();
    }

    const wireOp = toWireOp(localOp);
    const meta: LocalOpMeta = {
      localOp,
      isIrreversibleStageTransition: isIrreversible,
      delayedRemove: false,
    };
    return { ok: true, wireOp, meta, frame };
  }

  /**
   * Flushes a held delayed `list.remove` op to `callbacks.onSharedOp` (called after the 5s undo timer).
   * Returns the emitted wire op, or `null` if already undone or auto-cancelled by stage lock.
   */
  flushDelayedRemove(opId: string): SharedOpRequest | null {
    if (this.disposed || !this.delayedRemoveOpIds.has(opId)) return null;
    const localOp = this.pendingOps.find((op) => op.opId === opId);
    this.delayedRemoveOpIds.delete(opId);
    if (!localOp) return null;

    if (this.confirmedSnapshot.lockedStates.includes(localOp.state)) {
      this.pendingOps = this.pendingOps.filter((op) => op.opId !== opId);
      this.recomputeProjection();
      if (!this.hydrated) this.staleWhileEvicted = true;
      else if (this.sandboxDepth === 0 && this.flushCallbackDepth === 0) this.syncSharedToSandboxAndRender();
      else this.deferredSyncPending = true;
      // Issue #33 #5: route delayed-remove callbacks through `flushCallbacks` for exception isolation.
      this.flushCallbacks(
        [() => this.callbacks.onDelayedRemoveCancelled?.(localOp, "stage_locked")],
        { stopOnDispose: true },
      );
      return null;
    }

    // Move the flushed op to the tail of `pendingOps` in actual wire transmission order so
    // global `snapshot.seq` / auto-`ifSeq` prediction matches server execution order.
    const wireLocalOp: LocalPendingOp = { ...localOp, delayedRemove: false };
    this.pendingOps = [...this.pendingOps.filter((p) => p.opId !== opId), wireLocalOp];
    this.recomputeProjection();
    const wireOp = toWireOp(wireLocalOp);
    this.flushCallbacks(
      [
        () =>
          this.callbacks.onSharedOp?.(wireOp, {
            localOp: wireLocalOp,
            isIrreversibleStageTransition: false,
            delayedRemove: false,
          }),
      ],
      { stopOnDispose: true },
    );
    return wireOp;
  }

  /** Cancels a held delayed `list.remove` op within the undo window, restoring the item immediately. */
  undoDelayedRemove(opId: string): V2SurfaceFrame | null {
    if (this.disposed || !this.delayedRemoveOpIds.has(opId)) return null;
    const localOp = this.pendingOps.find((op) => op.opId === opId);
    this.delayedRemoveOpIds.delete(opId);
    this.pendingOps = this.pendingOps.filter((op) => op.opId !== opId);
    this.recomputeProjection();
    let frame: V2SurfaceFrame | null = null;
    if (!this.hydrated) {
      this.staleWhileEvicted = true;
    } else if (this.sandboxDepth > 0 || this.flushCallbackDepth > 0) {
      this.deferredSyncPending = true;
    } else {
      frame = this.syncSharedToSandboxAndRender();
    }
    if (localOp) {
      this.flushCallbacks(
        [() => this.callbacks.onDelayedRemoveCancelled?.(localOp, "undone")],
        { stopOnDispose: true },
      );
    }
    return frame;
  }

  /**
   * Switches light/dark scheme with ZERO QuickJS executions unless the loaded component
   * explicitly called `useColorScheme()`.
   */
  setColorScheme(scheme: "light" | "dark"): V2SurfaceFrame | null {
    if (this.disposed || this.colorScheme === scheme) return null;
    this.colorScheme = scheme;
    if (this.sandboxDepth > 0) {
      this.deferredEnvSyncPending = true;
      return null;
    }
    if (!this.usesColorScheme) return null;
    if (!this.hydrated) {
      this.staleWhileEvicted = true;
      return null;
    }
    if (!this.compiledCode) return null;
    return this.runGuardedRender((sandbox) => sandbox.setColorScheme(scheme));
  }

  setChatContext(text: string | null): V2SurfaceFrame | null {
    if (this.disposed) return null;
    this.chatContext = text;
    if (!this.hydrated) {
      this.staleWhileEvicted = true;
      return null;
    }
    if (!this.compiledCode) return null;
    if (this.sandboxDepth > 0) {
      this.deferredEnvSyncPending = true;
      return null;
    }
    return this.runGuardedRender((sandbox) => sandbox.setChatContext(text));
  }

  setReducedMotion(reduce: boolean): V2SurfaceFrame | null {
    if (this.disposed) return null;
    this.reducedMotion = reduce;
    if (!this.hydrated) {
      this.staleWhileEvicted = true;
      return null;
    }
    if (!this.compiledCode) return null;
    if (this.sandboxDepth > 0) {
      this.deferredEnvSyncPending = true;
      return null;
    }
    return this.runGuardedRender((sandbox) => sandbox.setReducedMotion(reduce));
  }

  tick(nowMs: number): { frame: V2SurfaceFrame | null; nextAt: number | null; raf: boolean } {
    if (this.disposed || this.paused || !this.compiledCode || !this.hydrated || this.sandboxDepth > 0) {
      return { frame: null, nextAt: null, raf: false };
    }
    if (this.minRafIntervalMs > 0) {
      const sched = this.schedule();
      if (sched.raf && (sched.nextAt === null || sched.nextAt > nowMs)) {
        if (nowMs - this.lastRafTickAt < this.minRafIntervalMs) {
          return { frame: null, nextAt: sched.nextAt, raf: true };
        }
      }
    }
    try {
      // Non-touching peek so background timers/animations cannot evict user-interacted cards.
      const out = this.withActiveSandbox((sandbox) => sandbox.tick(nowMs), false, false);
      if (out.ranTimer || out.frame !== null) {
        this.sandboxRanAfterInitialRender = true;
        this.lastRafTickAt = nowMs;
      }
      const frame = out.frame ? this.finalizeFrame(out.frame) : null;
      return { frame, nextAt: out.nextAt, raf: out.raf };
    } catch (err) {
      this.sandboxRanAfterInitialRender = true;
      this.handleUnguardedSandboxError(err);
      return { frame: null, nextAt: null, raf: false };
    }
  }

  schedule(): ScheduleInfo {
    if (this.disposed || this.paused || !this.compiledCode || !this.hydrated || this.sandboxDepth > 0) {
      return { raf: false, nextAt: null, count: 0 };
    }
    try {
      return this.withActiveSandbox((sandbox) => sandbox.schedule(), false, false);
    } catch (err) {
      this.handleUnguardedSandboxError(err);
      return { raf: false, nextAt: null, count: 0 };
    }
  }

  /**
   * Disposes this surface cleanly:
   * - Any committed held delayed `list.remove` ops in the 5s undo window are flushed to `onSharedOp`
   *   (or cancelled with `"stage_locked"` if already locked), excluding ops staged inside an active
   *   uncommitted dispatch (which may still roll back on throw — Issue #33 #6).
   * - If called while a sandbox call is actively pinned on the stack (e.g. from `onLog`),
   *   defers actual QuickJS context disposal until the enclosing call exits cleanly.
   */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.isHydrated = false;

    const rollbackExcluded = this.activeDispatchRollback?.addedOpIds;
    const finalizeDelayed: Array<() => void> = [];
    if (this.delayedRemoveOpIds.size > 0) {
      const locked = new Set(this.confirmedSnapshot.lockedStates);
      for (const op of this.pendingOps) {
        if (!this.delayedRemoveOpIds.has(op.opId)) continue;
        if (rollbackExcluded?.has(op.opId)) continue;
        if (locked.has(op.state)) {
          finalizeDelayed.push(() => this.callbacks.onDelayedRemoveCancelled?.(op, "stage_locked"));
        } else {
          const wireLocalOp: LocalPendingOp = { ...op, delayedRemove: false };
          const wireOp = toWireOp(wireLocalOp);
          finalizeDelayed.push(() =>
            this.callbacks.onSharedOp?.(wireOp, {
              localOp: wireLocalOp,
              isIrreversibleStageTransition: false,
              delayedRemove: false,
            }),
          );
        }
      }
      this.delayedRemoveOpIds.clear();
    }

    if (this.pool) {
      // SandboxPool.release() automatically defers disposal if `pinned > 0`.
      this.pool.release(this.scopeId);
    } else if (this.standaloneSandbox) {
      if (this.sandboxDepth > 0) {
        this.pendingStandaloneDispose = true;
      } else {
        this.standaloneSandbox.unmount();
        this.standaloneSandbox.dispose();
        this.standaloneSandbox = null;
      }
    }

    if (this.sandboxDepth > 0) {
      this.deferredDisposeEffects.push(...finalizeDelayed);
    } else {
      this.flushCallbacks(finalizeDelayed);
    }
  }

  // ---- internals ------------------------------------------------------------

  private snapshotSharedState(): SharedHostSnapshot {
    return {
      pendingOps: [...this.pendingOps],
      delayedRemoveOpIds: new Set(this.delayedRemoveOpIds),
      aheadConflictOpIds: new Set(this.aheadConflictOpIds),
      lastErrors: cloneNullMap(this.lastErrors),
      conflicts: cloneNullMap(this.conflicts),
      knownConflictSeqs: cloneNullMap(this.knownConflictSeqs),
      projection: this.projection,
    };
  }

  private restoreSharedState(snap: SharedHostSnapshot): void {
    this.pendingOps = snap.pendingOps;
    this.delayedRemoveOpIds.clear();
    for (const id of snap.delayedRemoveOpIds) this.delayedRemoveOpIds.add(id);
    this.aheadConflictOpIds.clear();
    for (const id of snap.aheadConflictOpIds) this.aheadConflictOpIds.add(id);
    this.lastErrors = snap.lastErrors;
    this.conflicts = snap.conflicts;
    this.knownConflictSeqs = snap.knownConflictSeqs;
    this.projection = snap.projection;
  }

  private flushCallbacks(
    list: Array<() => void>,
    opts: { stopOnDispose?: boolean; collectErrors?: Diagnostic[] } = {},
  ): void {
    if (list.length === 0) return;
    this.flushCallbackDepth++;
    try {
      for (const fn of list) {
        if (opts.stopOnDispose && this.disposed) break;
        try {
          fn();
        } catch (err) {
          const msg = `Host callback error: ${safeErrorMessage(err)}`;
          opts.collectErrors?.push({ code: "RUNTIME_ERROR", message: msg });
          try {
            this.callbacks.onLog?.("error", msg);
          } catch {
            // Never let a throwing `onLog` abort remaining host callbacks.
          }
        }
      }
    } finally {
      this.flushCallbackDepth--;
      if (
        this.flushCallbackDepth === 0 &&
        this.sandboxDepth === 0 &&
        !this.suppressAutoDeferredSync &&
        this.deferredSyncPending &&
        !this.disposed
      ) {
        this.deferredSyncPending = false;
        if (this.hydrated) {
          this.syncSharedToSandboxAndRender();
        } else {
          this.staleWhileEvicted = true;
        }
      }
    }
  }

  private applyDeclaration(
    declaration: SproutDeclaration,
    advisoryDiags: Diagnostic[],
    cancelEffects: Array<() => void>,
  ): void {
    const prevSchemaJson = JSON.stringify(this.currentDeclaration.shared);
    const nextSchemaJson = JSON.stringify(declaration.shared);
    const schemaChanged = prevSchemaJson !== nextSchemaJson;
    this.currentDeclaration = declaration;
    this.compileDiagnostics = advisoryDiags;

    if (!this.hasExternalSnapshot && (schemaChanged || Object.keys(this.confirmedSnapshot.states).length === 0)) {
      if (this.delayedRemoveOpIds.size > 0) {
        for (const op of this.pendingOps) {
          if (this.delayedRemoveOpIds.has(op.opId)) {
            cancelEffects.push(() => this.callbacks.onDelayedRemoveCancelled?.(op, "schema_changed"));
          }
        }
      }
      this.confirmedSnapshot = buildInitialViewerSnapshot(declaration, this.actor);
      this.pendingOps = [];
      this.delayedRemoveOpIds.clear();
      this.aheadConflictOpIds.clear();
      this.lastErrors = Object.create(null);
      this.conflicts = Object.create(null);
      this.knownConflictSeqs = Object.create(null);
    } else if (schemaChanged && this.delayedRemoveOpIds.size > 0) {
      const kept: LocalPendingOp[] = [];
      for (const op of this.pendingOps) {
        if (this.delayedRemoveOpIds.has(op.opId)) {
          const spec = Object.hasOwn(declaration.shared, op.state) ? declaration.shared[op.state] : undefined;
          if (!spec || spec.kind !== "list") {
            this.delayedRemoveOpIds.delete(op.opId);
            cancelEffects.push(() => this.callbacks.onDelayedRemoveCancelled?.(op, "schema_changed"));
            continue;
          }
        }
        kept.push(op);
      }
      this.pendingOps = kept;
    }

    this.recomputeProjection();
  }

  private reconcileConfirmedSnapshot(nextSnapshot: ViewerSnapshot): Array<() => void> {
    this.confirmedSnapshot = nextSnapshot;
    const locked = new Set(nextSnapshot.lockedStates);
    const cancelEffects: Array<() => void> = [];

    if (this.delayedRemoveOpIds.size > 0) {
      const kept: LocalPendingOp[] = [];
      for (const op of this.pendingOps) {
        if (this.delayedRemoveOpIds.has(op.opId) && locked.has(op.state)) {
          this.delayedRemoveOpIds.delete(op.opId);
          cancelEffects.push(() => this.callbacks.onDelayedRemoveCancelled?.(op, "stage_locked"));
          continue;
        }
        kept.push(op);
      }
      this.pendingOps = kept;
    }

    if (this.aheadConflictOpIds.size > 0) {
      for (const op of this.pendingOps) {
        if (!this.aheadConflictOpIds.has(op.opId) || op.ifSeq === undefined) continue;
        const st = nextSnapshot.states[op.state];
        const confirmedSeq = st && "seq" in st && typeof st.seq === "number" ? st.seq : 0;
        if (confirmedSeq >= op.ifSeq) {
          this.aheadConflictOpIds.delete(op.opId);
        }
      }
    }

    for (const stateName of Object.keys(this.knownConflictSeqs)) {
      const st = nextSnapshot.states[stateName];
      const confirmedSeq = st && "seq" in st && typeof st.seq === "number" ? st.seq : 0;
      if (confirmedSeq >= this.knownConflictSeqs[stateName]! || locked.has(stateName)) {
        delete this.knownConflictSeqs[stateName];
      }
    }

    this.recomputeProjection();
    return cancelEffects;
  }

  private toProjectionOps(ops: readonly LocalPendingOp[], extraAheadOpId?: string): LocalPendingOp[] {
    if (this.aheadConflictOpIds.size === 0 && !extraAheadOpId) return [...ops];
    return ops.map((op) => {
      if (op.ifSeq === undefined) return op;
      if (!this.aheadConflictOpIds.has(op.opId) && op.opId !== extraAheadOpId) return op;
      const confirmedState = this.confirmedSnapshot.states[op.state];
      const confirmedSeq =
        confirmedState && "seq" in confirmedState && typeof confirmedState.seq === "number"
          ? confirmedState.seq
          : 0;
      if (confirmedSeq < op.ifSeq) {
        const { ifSeq: _omitted, ...withoutIfSeq } = op;
        return withoutIfSeq;
      }
      return op;
    });
  }

  private recomputeProjection(): void {
    this.projection = projectOptimisticSnapshot(
      this.currentDeclaration.shared,
      this.confirmedSnapshot,
      this.toProjectionOps(this.pendingOps),
      this.actor,
    );
  }

  /**
   * Computes the expected server `field.seq` for an auto-`ifSeq` write, advancing global seq
   * identically to `@sprout/protocol`'s `applySharedOp` (`nextSeq = snapshot.seq + 1`) and
   * `projectOptimisticSnapshot`.
   */
  private predictFieldSeq(stateName: string): number | undefined {
    const confirmedField = this.confirmedSnapshot.states[stateName] as ViewerFieldState | undefined;
    if (!confirmedField || confirmedField.redacted === true) return undefined;

    let globalSeq = this.confirmedSnapshot.seq;
    let fieldSeq = confirmedField.seq;
    const rejectedIds = new Set(this.projection.rejectedLocalOps.map((r) => r.opId));

    for (const op of this.pendingOps) {
      if (rejectedIds.has(op.opId)) continue;
      if (op.delayedRemove === true && this.delayedRemoveOpIds.has(op.opId)) continue;
      globalSeq += 1;
      if (op.state === stateName && op.op.type === "set") {
        fieldSeq = globalSeq;
      }
    }
    return fieldSeq;
  }

  private buildGuestSharedPayloadJson(): string {
    const kinds: Record<string, string> = Object.create(null);
    const writableStates: string[] = [];
    const advanceableTargets: Record<string, string[]> = Object.create(null);
    const lockedSet = new Set(this.projection.snapshot.lockedStates);

    for (const [name, spec] of Object.entries(this.currentDeclaration.shared)) {
      kinds[name] = spec.kind;
      if (spec.kind === "stage") {
        const curState = this.projection.snapshot.states[name] as ViewerStageState | undefined;
        const current = curState?.current ?? spec.initial ?? spec.stages[0] ?? "";
        const targets: string[] = [];
        for (const [edge, rule] of Object.entries(spec.advance)) {
          const arrow = edge.indexOf("->");
          if (arrow === -1) continue;
          const from = edge.slice(0, arrow);
          const to = edge.slice(arrow + 2);
          if (from === current && canWrite(rule, this.actor)) {
            targets.push(to);
          }
        }
        advanceableTargets[name] = targets;
        if (targets.length > 0 && !lockedSet.has(name)) {
          writableStates.push(name);
        }
      } else if (!lockedSet.has(name) && canWrite(spec.write, this.actor)) {
        writableStates.push(name);
      }
    }

    return JSON.stringify({
      kinds,
      snapshot: this.projection.snapshot,
      pendingStates: this.projection.pendingStates,
      writableStates,
      advanceableTargets,
      lastErrors: this.lastErrors,
      conflicts: this.conflicts,
    });
  }

  private stageOrInvoke(effect: () => void): void {
    if (this.stagedEffects !== null) {
      this.stagedEffects.push(effect);
    } else {
      effect();
    }
  }

  private handleGuestSharedOp(intent: GuestSharedOpIntent): string {
    // Host-side defense-in-depth origin check (does not rely solely on guest runtime).
    if (!this.inDispatch) {
      this.pushDiag("ORIGIN_DENIED", "Shared state writes are only allowed during user event dispatch");
      return "";
    }
    if (this.streaming) {
      this.pushDiag("ORIGIN_DENIED", "Shared state writes are disabled while streaming");
      return "";
    }
    // Count EVERY op attempt (accepted OR locally rejected) toward per-dispatch limit.
    if (this.sharedOpsInDispatch >= this.maxSharedOpsPerDispatch) {
      if (!this.rateLimitedInDispatch) {
        this.rateLimitedInDispatch = true;
        this.pushDiag(
          "RATE_LIMITED",
          `At most ${this.maxSharedOpsPerDispatch} shared state ops per user event`,
        );
      }
      return "";
    }
    this.sharedOpsInDispatch++;

    const stateName = typeof intent.state === "string" ? intent.state : "";
    const schema = this.currentDeclaration.shared;
    if (!Object.hasOwn(schema, stateName)) {
      const rej: RejectedLocalOp = {
        opId: "",
        state: stateName,
        code: "validation_failed",
        message: `Unknown shared state "${stateName}".`,
      };
      this.stageOrInvoke(() => this.callbacks.onLocalOpRejected?.(rej, intent.sourceNodeId));
      return "";
    }

    const spec = schema[stateName]!;
    const rawOp = intent.op as SharedOpAction;
    const opId = this.opIdGen();

    let ifSeq: number | undefined;
    if (typeof intent.ifSeq === "number" && Number.isSafeInteger(intent.ifSeq)) {
      ifSeq = intent.ifSeq;
    } else if (intent.ifSeq === undefined && spec.kind === "field" && spec.conflictMode === "ifSeq") {
      ifSeq = this.predictFieldSeq(stateName);
    }

    const isListAppend = spec.kind === "list" && rawOp && rawOp.type === "append";
    const isDelayedRemove =
      spec.kind === "list" && rawOp && rawOp.type === "remove" && this.delayedRemoveMs > 0;

    const localOp: LocalPendingOp = {
      messageId: this.messageId,
      state: stateName,
      op: rawOp,
      opId,
      ...(ifSeq !== undefined ? { ifSeq } : {}),
      ...(intent.sourceNodeId ? { sourceNodeId: intent.sourceNodeId } : {}),
      enqueuedAt: this.now(),
      ...(isListAppend ? { provisionalItemId: `pending_${opId}` } : {}),
      ...(isDelayedRemove ? { delayedRemove: true } : {}),
    };

    const nextPending = [...this.pendingOps, localOp];
    const nextProj = projectOptimisticSnapshot(
      schema,
      this.confirmedSnapshot,
      this.toProjectionOps(nextPending),
      this.actor,
    );

    const localRejection = nextProj.rejectedLocalOps.find((r) => r.opId === opId);
    if (localRejection) {
      if (this.activeDispatchRollback && !this.activeDispatchRollback.touchedErrorStates.has(stateName)) {
        this.activeDispatchRollback.touchedErrorStates.set(stateName, this.lastErrors[stateName]);
      }
      this.lastErrors[stateName] = localRejection.code;
      this.stageOrInvoke(() => this.callbacks.onLocalOpRejected?.(localRejection, intent.sourceNodeId));
      return this.buildGuestSharedPayloadJson();
    }

    if (this.activeDispatchRollback) {
      this.activeDispatchRollback.addedOpIds.add(opId);
      if (!this.activeDispatchRollback.touchedErrorStates.has(stateName)) {
        this.activeDispatchRollback.touchedErrorStates.set(stateName, this.lastErrors[stateName]);
      }
      if (!this.activeDispatchRollback.touchedConflictStates.has(stateName)) {
        this.activeDispatchRollback.touchedConflictStates.set(stateName, this.conflicts[stateName]);
      }
    }
    this.pendingOps = nextPending;
    this.projection = nextProj;
    delete this.lastErrors[stateName];
    delete this.conflicts[stateName];

    let isIrreversible = false;
    if (spec.kind === "stage" && rawOp.type === "advance") {
      const stageState = this.confirmedSnapshot.states[stateName] as ViewerStageState | undefined;
      const currentStage = stageState?.current ?? spec.initial ?? spec.stages[0] ?? "";
      isIrreversible = isTransitionIrreversible(spec, currentStage, rawOp.to);
    }

    if (isDelayedRemove) {
      this.delayedRemoveOpIds.add(opId);
      this.stageOrInvoke(() => {
        if (!this.disposed) this.callbacks.onDelayedRemoveQueued?.(localOp);
      });
    } else {
      const wireOp = toWireOp(localOp);
      const meta: LocalOpMeta = {
        localOp,
        isIrreversibleStageTransition: isIrreversible,
        delayedRemove: false,
      };
      this.stageOrInvoke(() => this.callbacks.onSharedOp?.(wireOp, meta));
    }

    return this.buildGuestSharedPayloadJson();
  }

  private createFreshSandbox(): Sandbox {
    const sb = createSandbox(
      {
        onLog: (level, msg) => this.callbacks.onLog?.(level, msg),
        onDraft: (text) => {
          if (!this.inDispatch) {
            this.pushDiag("ORIGIN_DENIED", "host.chat.draft is only allowed during user event dispatch");
            return;
          }
          if (this.streaming) {
            this.pushDiag("ORIGIN_DENIED", "host.chat.draft is disabled while streaming");
            return;
          }
          if (this.draftsInDispatch >= this.maxDraftsPerDispatch) {
            if (!this.draftRateLimitedInDispatch) {
              this.draftRateLimitedInDispatch = true;
              this.pushDiag(
                "RATE_LIMITED",
                `At most ${this.maxDraftsPerDispatch} host.chat.draft call(s) per user event`,
              );
            }
            return;
          }
          this.draftsInDispatch++;
          this.stageOrInvoke(() => {
            if (!this.disposed) this.callbacks.onDraft?.(text);
          });
        },
        onOpenLink: (url) => {
          if (!this.inDispatch) {
            this.pushDiag("ORIGIN_DENIED", "host.openLink is only allowed during user event dispatch");
            return;
          }
          if (this.streaming) {
            this.pushDiag("ORIGIN_DENIED", "host.openLink is disabled while streaming");
            return;
          }
          if (!isSafeHttpUrl(url)) {
            this.pushDiag("RESOURCE_BLOCKED", "host.openLink requires a valid http(s) URL");
            return;
          }
          if (this.openLinksInDispatch >= this.maxOpenLinksPerDispatch) {
            if (!this.openLinkRateLimitedInDispatch) {
              this.openLinkRateLimitedInDispatch = true;
              this.pushDiag(
                "RATE_LIMITED",
                `At most ${this.maxOpenLinksPerDispatch} host.openLink call(s) per user event`,
              );
            }
            return;
          }
          this.openLinksInDispatch++;
          this.stageOrInvoke(() => {
            if (!this.disposed) this.callbacks.onOpenLink?.(url);
          });
        },
        onHostInvoke: (action, params) => {
          if (!this.inDispatch) {
            this.pushDiag("ORIGIN_DENIED", `host.invoke("${action}") is only allowed during user event dispatch`);
            return;
          }
          if (this.streaming) {
            this.pushDiag("ORIGIN_DENIED", `host.invoke("${action}") is disabled while streaming`);
            return;
          }
          const manifestActions = this.manifest?.actions;
          if (manifestActions && !Object.hasOwn(manifestActions, action)) {
            this.pushDiag("ORIGIN_DENIED", `host.invoke("${action}") is not declared in HostManifest`);
            return;
          }
          const actionMax = manifestActions?.[action]?.maxPerEvent;
          const prevActionCount = this.hostActionCountsInDispatch[action] ?? 0;
          if (
            this.hostActionsInDispatch >= this.maxHostActionsPerDispatch ||
            (actionMax !== undefined && prevActionCount >= actionMax)
          ) {
            if (!this.hostActionRateLimitedInDispatch) {
              this.hostActionRateLimitedInDispatch = true;
              this.pushDiag(
                "RATE_LIMITED",
                `host.invoke("${action}") exceeded per-event action limit`,
              );
            }
            return;
          }
          this.hostActionsInDispatch++;
          this.hostActionCountsInDispatch[action] = prevActionCount + 1;
          this.stageOrInvoke(() => {
            if (!this.disposed) this.callbacks.onHostAction?.(action, params);
          });
        },
        onEndEvent: () => {
          // Drop host `inDispatch` immediately after event handler returns, BEFORE post-handler
          // `renderTree()` + `flushEffects()` run inside `__dispatch` (defense-in-depth P0-5).
          this.inDispatch = false;
        },
        onSharedOp: (intent) => this.handleGuestSharedOp(intent),
        onDenied: (what, origin, detail) => {
          this.pushDiag(
            "ORIGIN_DENIED",
            `${what} (${detail || "action"}) denied outside user event (origin: ${origin})`,
          );
        },
      },
      {
        now: this.now,
        isolated: this.sandboxOpts.isolated,
        memoryLimit: this.sandboxOpts.memoryLimit,
        maxStackSize: this.sandboxOpts.maxStackSize,
        maxInterruptTicks: this.sandboxOpts.maxInterruptTicks,
        budgetMs: this.sandboxOpts.budgetMs,
      },
    );

    if (this.componentNames.length > 0) sb.defineComponents(this.componentNames);
    if (this.allowImports) sb.setImportsEnabled(true);
    if (Object.keys(this.virtualModules).length > 0) sb.registerVirtualModules(this.virtualModules);
    if (Object.keys(this.registeredModules).length > 0) sb.registerModules(this.registeredModules);
    if (this.chatContext !== null) sb.setChatContext(this.chatContext);
    if (this.reducedMotion) sb.setReducedMotion(true);
    if (this.colorScheme !== "light") sb.setColorScheme(this.colorScheme);
    sb.setSharedV2(this.buildGuestSharedPayloadJson(), false);
    return sb;
  }

  private ensureLastFrameFingerprint(): string | null {
    if (this.lastFrameFingerprint === null && this.lastFrame !== null) {
      this.lastFrameFingerprint = frameFingerprint(this.lastFrame);
    }
    return this.lastFrameFingerprint;
  }

  private invalidateSandbox(): void {
    this.ensureLastFrameFingerprint();
    this.isHydrated = false;
    if (this.pool) {
      this.pool.release(this.scopeId);
    } else if (this.standaloneSandbox) {
      if (this.sandboxDepth > 0) {
        this.pendingStandaloneDispose = true;
      } else {
        this.standaloneSandbox.unmount();
        this.standaloneSandbox.dispose();
        this.standaloneSandbox = null;
      }
    }
  }

  private withActiveSandbox<T>(
    fn: (sandbox: Sandbox, didRehydrate: boolean) => T,
    skipAutoLoad = false,
    touch = true,
  ): T {
    const run = (sb: Sandbox, rehydratedFromPool: boolean): T => {
      this.sandboxDepth++;
      try {
        let didRehydrate = false;
        if (!this.isHydrated) {
          this.isHydrated = true;
          if (!skipAutoLoad && (rehydratedFromPool || this.compiledCode !== null) && this.compiledCode) {
            sb.setSharedV2(this.buildGuestSharedPayloadJson(), false);
            sb.load(this.compiledCode, false);
            didRehydrate = true;
          }
        }
        return fn(sb, didRehydrate);
      } finally {
        this.sandboxDepth--;
        if (this.sandboxDepth === 0) {
          if (this.pendingStandaloneDispose && this.standaloneSandbox) {
            this.pendingStandaloneDispose = false;
            this.standaloneSandbox.unmount();
            this.standaloneSandbox.dispose();
            this.standaloneSandbox = null;
          }
          if (this.deferredDisposeEffects.length > 0) {
            const effects = this.deferredDisposeEffects;
            this.deferredDisposeEffects = [];
            this.flushCallbacks(effects);
          }
          if (
            this.deferredEnvSyncPending &&
            !this.disposed &&
            this.hydrated &&
            this.compiledCode
          ) {
            this.deferredEnvSyncPending = false;
            this.runGuardedRender((sandbox) => {
              const f1 = sandbox.setChatContext(this.chatContext);
              const f2 = sandbox.setReducedMotion(this.reducedMotion);
              const f3 = sandbox.setColorScheme(this.colorScheme);
              return f3 ?? f2 ?? f1;
            });
          }
          if (
            this.deferredSyncPending &&
            !this.suppressAutoDeferredSync &&
            this.flushCallbackDepth === 0 &&
            !this.disposed
          ) {
            this.deferredSyncPending = false;
            if (this.hydrated) {
              this.syncSharedToSandboxAndRender();
            } else {
              this.staleWhileEvicted = true;
            }
          }
        }
      }
    };

    if (this.pool) {
      if (!touch) {
        const peeked = this.pool.peekSandbox(this.scopeId, (sb) => run(sb, false));
        if (peeked !== undefined) return peeked;
      }
      const priority = this.paused
        ? "low"
        : this.userInteracted
          ? "interactive"
          : "normal";
      return this.pool.withSandbox(
        this.scopeId,
        () => {
          this.isHydrated = false;
          return this.createFreshSandbox();
        },
        () => {
          this.ensureLastFrameFingerprint();
          this.isHydrated = false;
          if (this.deferredSyncPending) {
            this.staleWhileEvicted = true;
          }
          this.callbacks.onEvict?.(this.frameStaleAfterRenderError ? null : this.lastFrame);
        },
        (sb, rehydrated) => run(sb, rehydrated),
        { touch, priority },
      );
    }

    if (!this.standaloneSandbox) {
      this.isHydrated = false;
      this.standaloneSandbox = this.createFreshSandbox();
    }
    return run(this.standaloneSandbox, false);
  }

  private handleUnguardedSandboxError(err: unknown): void {
    if (isInterruptedSandboxError(err)) {
      this.invalidateSandbox();
      this.staleWhileEvicted = true;
    }
    const msg = safeErrorMessage(err);
    try {
      this.callbacks.onLog?.("error", msg);
    } catch {
      // Never allow a throwing `onLog` to break sandbox error handling.
    }
  }

  private runGuardedRender(
    fn: (sandbox: Sandbox) => RawGuestFrame | null,
    preflushedDiags?: Diagnostic[],
  ): V2SurfaceFrame | null {
    try {
      this.sandboxRanAfterInitialRender = true;
      const raw = this.withActiveSandbox((sandbox) => fn(sandbox));
      return raw ? this.finalizeFrame(raw, preflushedDiags) : null;
    } catch (err) {
      this.frameStaleAfterRenderError = true;
      this.handleUnguardedSandboxError(err);
      return null;
    }
  }

  private syncSharedToSandboxAndRender(preflushedDiags?: Diagnostic[]): V2SurfaceFrame | null {
    if (!this.compiledCode || !this.hydrated || this.disposed) return null;
    return this.runGuardedRender(
      (sandbox) => sandbox.setSharedV2(this.buildGuestSharedPayloadJson(), true),
      preflushedDiags,
    );
  }

  private syncSharedToSandboxAndRenderStrict(preflushedDiags?: Diagnostic[]): V2SurfaceFrame | null {
    if (!this.compiledCode || !this.hydrated || this.disposed) return null;
    this.sandboxRanAfterInitialRender = true;
    const raw = this.withActiveSandbox((sandbox) =>
      sandbox.setSharedV2(this.buildGuestSharedPayloadJson(), true),
    );
    return raw ? this.finalizeFrame(raw, preflushedDiags) : null;
  }

  private pushDiag(code: Diagnostic["code"], message: string): void {
    if (this.pendingDiagnostics.length < 32) {
      this.pendingDiagnostics.push({ code, message });
    }
  }

  private flushPendingDiagnostics(): Diagnostic[] {
    const out = this.pendingDiagnostics;
    this.pendingDiagnostics = [];
    return out;
  }

  private finalizeFrame(raw: RawGuestFrame, preflushedDiags?: Diagnostic[]): V2SurfaceFrame {
    this.usesColorScheme = raw.usesColorScheme === true;
    this.hadTouchedLocalState = raw.hasTouchedLocalState === true;
    const extra = [
      ...this.compileDiagnostics,
      ...(preflushedDiags ?? this.flushPendingDiagnostics()),
    ];
    // Assign a strictly monotonic host-owned revision so re-hydration never reuses old
    // frame numbers and guest code can never forge revision values.
    const nextRevision = ++this.hostRevision;
    const frame = sanitizeV2Frame(
      { ...raw, revision: nextRevision },
      {
        catalog: this.catalog,
        catalogVersion: this.currentDeclaration.catalogVersion ?? this.catalogVersion,
        stateSeq: this.projection.snapshot.seq,
        scopeId: this.scopeId,
        messageId: this.messageId,
        ...(this.strictSourceHash !== undefined ? { sourceHash: this.strictSourceHash } : {}),
        resolveResource: this.resolveResource,
        resourcePolicy: this.resourcePolicy,
        pendingStates: this.projection.pendingStates,
        pendingNodeIds: this.projection.pendingNodeIds,
        lockedStates: this.projection.snapshot.lockedStates,
        maxNodes: this.limits.maxNodes,
        maxDepth: this.limits.maxDepth,
        maxTextLength: this.limits.maxTextLength,
        maxFrameTextChars: this.limits.maxFrameTextChars,
      },
    );

    const mergedDiagnostics =
      extra.length > 0 ? [...extra, ...(frame.diagnostics ?? [])] : frame.diagnostics;
    const finalFrame: V2SurfaceFrame = mergedDiagnostics
      ? { ...frame, diagnostics: mergedDiagnostics }
      : frame;
    this.frameStaleAfterRenderError = false;
    this.lastFrame = finalFrame;
    // Computed lazily on eviction/invalidation/rehydration instead of serializing every 60fps frame.
    this.lastFrameFingerprint = null;
    return finalFrame;
  }

  private errorFrom(
    err: unknown,
    strictSource?: string,
  ): { code: Diagnostic["code"]; message: string; line?: number; column?: number } {
    if (isSandboxError(err)) {
      const se = err;
      const mapped = strictSource && se.at
        ? sourcePositionOf(strictSource, se.at.line, se.at.column)
        : null;
      const posPart = mapped ? { line: mapped.line, column: mapped.column } : {};
      if (!se.interrupted) {
        const domClass = classifyDomApiError(se.message, se.guestStack, this.componentNames);
        if (domClass) {
          return {
            code: "DOM_API_UNSUPPORTED",
            message: domClass.diagnostic.message,
            ...posPart,
          };
        }
      }
      const code: Diagnostic["code"] = se.interrupted ? "INTERRUPTED" : "RUNTIME_ERROR";
      return { code, message: se.message, ...posPart };
    }
    return { code: "RUNTIME_ERROR", message: safeErrorMessage(err) };
  }
}
