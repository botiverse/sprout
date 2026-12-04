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
 * 3. Wire hygiene: `sourceNodeId` stays local on `LocalPendingOp` and is stripped via
 *    `toWireOp()` before invoking `callbacks.onSharedOp`.
 * 4. Zero-rerun theme switching: `setColorScheme()` does 0 QuickJS calls unless the
 *    component explicitly called `useColorScheme()`.
 * 5. Bounded memory: integrates with `SandboxPool` (default max 8 active VMs), evicting
 *    LRU idle surfaces cleanly and transparently re-hydrating + replaying clicks on demand.
 */
import {
  StreamCompiler,
  compileSprout,
  extractSproutDeclaration,
  sourcePositionOf,
} from "@sprout/compiler";
import {
  PROTOCOL_VERSION,
  canWrite,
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
import { getDefaultSandboxPool } from "./pool";
import type { SandboxPool } from "./pool";
import { SandboxError, createSandbox } from "./sandbox";
import type { GuestSharedOpIntent, RawGuestFrame, Sandbox, ScheduleInfo } from "./sandbox";
import type { Diagnostic } from "./types";
import { isSafeHttpUrl } from "./types";
import { sanitizeV2Frame, toStaticTreeSnapshot } from "./vnodeSanitize";
import type { V2SurfaceFrame } from "./vnodeSanitize";

export interface LocalOpMeta {
  readonly localOp: LocalPendingOp;
  readonly isIrreversibleStageTransition: boolean;
  readonly delayedRemove: boolean;
}

export interface SproutRuntimeCallbacks {
  /** Called with a protocol-clean wire op (never contains `sourceNodeId` or local metadata). */
  onSharedOp?(wireOp: SharedOpRequest, meta: LocalOpMeta): void;
  /** Called when a local op is rejected immediately by `@sprout/protocol` optimistic validation. */
  onLocalOpRejected?(rejection: RejectedLocalOp, sourceNodeId?: string): void;
  /** Called when a `list.remove` op enters the local 5s undo window before wire send. */
  onDelayedRemoveQueued?(localOp: LocalPendingOp): void;
  /** Called when a held delayed `list.remove` is auto-cancelled (e.g. stage locked before flush). */
  onDelayedRemoveCancelled?(localOp: LocalPendingOp, reason: "stage_locked" | "undone"): void;
  /** Called by `host.chat.draft(text)` inside a user event handler. */
  onDraft?(text: string): void;
  /** Called by `host.openLink(url)` inside a user event handler (verified http/https). */
  onOpenLink?(url: string): void;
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
  /** Active host catalog version (default `"raft-ui@1"`). */
  catalogVersion?: string;
  /** Current viewer/actor identity used for `canWrite` and `projectOptimisticSnapshot`. */
  actor: ActorIdentity;
  /** Authoritative server-confirmed viewer snapshot (if omitted, initialized from extracted `shared`). */
  snapshot?: ViewerSnapshot;
  /** Optional shared LRU VM pool (defaults to process-wide pool with maxActive=8; pass `null` to disable pooling). */
  pool?: SandboxPool | null;
  /** Per-surface SVG ID scoping prefix (default auto-generated, e.g. `"sp1_"`). */
  scopeId?: string;
  callbacks?: SproutRuntimeCallbacks;
  chatContext?: string | null;
  reducedMotion?: boolean;
  colorScheme?: "light" | "dark";
  isolated?: boolean;
  budgetMs?: number;
  now?: () => number;
  /** Optional custom opId generator for deterministic testing. */
  nextOpId?: () => string;
  /** Max `useShared` ops allowed in a single user event dispatch (default 16). */
  maxSharedOpsPerDispatch?: number;
  /**
   * Local delay window (ms) for `list.remove` before wire emission (default `0` = send immediately;
   * pass `5000` in UI hosts to enable Kirby's 5s undo window + stage-lock auto-cancel).
   */
  delayedRemoveMs?: number;
  maxNodes?: number;
  maxDepth?: number;
}

export interface SproutRuntimeUpdateResult {
  readonly frame: V2SurfaceFrame | null;
  readonly declaration: SproutDeclaration;
  readonly error?: {
    readonly code: Diagnostic["code"];
    readonly message: string;
    readonly line?: number;
    readonly column?: number;
  };
  readonly diagnostics: readonly Diagnostic[];
}

const DEFAULT_CATALOG_VERSION = "raft-ui@1";
const DEFAULT_MAX_OPS_PER_DISPATCH = 16;

let nextV2ScopeNum = 1;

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

export class SproutRuntime {
  readonly messageId: string;
  readonly scopeId: string;
  readonly catalogVersion: string;

  private readonly catalog: VNodeCatalogPolicy;
  private readonly componentNames: readonly string[];
  private readonly actor: ActorIdentity;
  private readonly callbacks: SproutRuntimeCallbacks;
  private readonly pool: SandboxPool | null;
  private readonly streamCompiler: StreamCompiler;
  private readonly now: () => number;
  private readonly opIdGen: () => string;
  private readonly maxSharedOpsPerDispatch: number;
  private readonly delayedRemoveMs: number;
  private readonly sandboxOpts: { isolated?: boolean; budgetMs?: number };
  private readonly limits: { maxNodes?: number; maxDepth?: number };

  private standaloneSandbox: Sandbox | null = null;
  private isHydrated = false;
  private compiledCode: string | null = null;
  private strictSource: string | undefined;
  private streaming = false;
  private disposed = false;

  private currentDeclaration: SproutDeclaration = { shared: {} };
  private hasExternalSnapshot: boolean;
  private confirmedSnapshot: ViewerSnapshot;
  private pendingOps: LocalPendingOp[] = [];
  private readonly delayedRemoveOpIds = new Set<string>();
  private lastErrors: Record<string, SproutOpRejectCode> = Object.create(null);
  private conflicts: Record<string, OpConflictDetail> = Object.create(null);
  private projection: OptimisticProjection;

  private chatContext: string | null;
  private reducedMotion: boolean;
  private colorScheme: "light" | "dark";
  private usesColorScheme = false;

  private compileDiagnostics: Diagnostic[] = [];
  private pendingDiagnostics: Diagnostic[] = [];
  private sharedOpsInDispatch = 0;
  private lastFrame: V2SurfaceFrame | null = null;
  private localOpCounter = 0;

  constructor(options: SproutRuntimeOptions) {
    this.messageId = options.messageId;
    this.scopeId = options.scopeId ?? `spv2_${nextV2ScopeNum++}_`;
    this.catalog = options.catalog;
    this.catalogVersion = options.catalogVersion ?? DEFAULT_CATALOG_VERSION;
    this.componentNames = Object.keys(options.catalog);
    this.actor = options.actor;
    this.callbacks = options.callbacks ?? {};
    this.pool = options.pool === undefined ? getDefaultSandboxPool() : options.pool;
    this.streamCompiler = new StreamCompiler();
    this.now = options.now ?? (() => Date.now());
    this.opIdGen =
      options.nextOpId ??
      (() => `op_${++this.localOpCounter}_${Math.random().toString(36).slice(2, 8)}`);
    this.maxSharedOpsPerDispatch = options.maxSharedOpsPerDispatch ?? DEFAULT_MAX_OPS_PER_DISPATCH;
    this.delayedRemoveMs = Math.max(0, options.delayedRemoveMs ?? 0);
    this.sandboxOpts = { isolated: options.isolated, budgetMs: options.budgetMs };
    this.limits = { maxNodes: options.maxNodes, maxDepth: options.maxDepth };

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
    return this.pool ? this.pool.has(this.scopeId) && this.isHydrated : this.standaloneSandbox !== null && this.isHydrated;
  }

  /** Current optimistically projected `ViewerSnapshot`. */
  get projectedSnapshot(): ViewerSnapshot {
    return this.projection.snapshot;
  }

  getPendingOps(): readonly LocalPendingOp[] {
    return [...this.pendingOps];
  }

  getStaticSnapshot(): StaticTreeSnapshot | null {
    return this.lastFrame ? toStaticTreeSnapshot(this.lastFrame) : null;
  }

  renderPlainTextFallback(opts?: FallbackOptions): string {
    return renderPlainTextFallback(
      this.currentDeclaration.shared,
      this.projection.snapshot,
      {
        ...(this.currentDeclaration.fallbackTemplate !== undefined
          ? { template: this.currentDeclaration.fallbackTemplate }
          : {}),
        ...opts,
      },
    );
  }

  /**
   * Compiles and executes Sprout V2 TSX source.
   * Strict mode (`streaming: false`, default) uses `compileSprout` (header-only static extraction
   * + strict Sucrase compilation) and surfaces `DECLARATION_AFTER_HEADER` / `SHARED_SCHEMA_ERROR`.
   */
  updateSource(source: string, opts: { streaming?: boolean } = {}): SproutRuntimeUpdateResult {
    if (this.disposed) {
      return { frame: null, declaration: this.currentDeclaration, diagnostics: [] };
    }
    this.streaming = opts.streaming === true;
    this.pendingDiagnostics = [];

    if (this.streaming) {
      const extracted = extractSproutDeclaration(source);
      if (extracted.ok) {
        this.applyDeclaration(extracted.declaration, []);
      }
      const compiled = this.streamCompiler.update(source);
      if (!compiled.hasDefault || !compiled.code) {
        return {
          frame: this.lastFrame,
          declaration: this.currentDeclaration,
          diagnostics: this.flushPendingDiagnostics(),
        };
      }
      const prevCompiledCode = this.compiledCode;
      const prevStrictSource = this.strictSource;
      this.compiledCode = compiled.code;
      this.strictSource = undefined;
      try {
        const frame = this.withActiveSandbox(
          (sandbox) => {
            sandbox.setSharedV2(this.buildGuestSharedPayloadJson(), false);
            sandbox.load(compiled.code, true);
            return this.finalizeFrame(sandbox.render());
          },
          true,
        );
        return {
          frame,
          declaration: this.currentDeclaration,
          diagnostics: frame.diagnostics ?? [],
        };
      } catch (err) {
        this.compiledCode = prevCompiledCode;
        this.strictSource = prevStrictSource;
        if (err instanceof SandboxError && err.interrupted) {
          this.invalidateSandbox();
        }
        const error = this.errorFrom(err);
        return {
          frame: this.lastFrame,
          declaration: this.currentDeclaration,
          error,
          diagnostics: [...this.flushPendingDiagnostics(), { code: error.code, message: error.message }],
        };
      }
    }

    // Strict V2 build: header extraction is the single source of truth.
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
            }))
          : [{ code: errInfo.code, message: errInfo.message }];
      return {
        frame: this.lastFrame,
        declaration: this.currentDeclaration,
        error: errInfo,
        diagnostics: diags,
      };
    }

    const advisoryDiags: Diagnostic[] = compiled.diagnostics.map((d) => ({
      code: d.code === "DECLARATION_AFTER_HEADER" ? "DECLARATION_AFTER_HEADER" : "SHARED_SCHEMA_ERROR",
      message: d.message,
    }));

    // Snapshot previous committed state so a failed load/render rolls back cleanly
    // without corrupting the surviving `lastFrame` or its shared-state declaration.
    const prevState = {
      declaration: this.currentDeclaration,
      compileDiagnostics: this.compileDiagnostics,
      compiledCode: this.compiledCode,
      strictSource: this.strictSource,
      confirmedSnapshot: this.confirmedSnapshot,
      pendingOps: this.pendingOps,
      delayedRemoveOpIds: new Set(this.delayedRemoveOpIds),
      lastErrors: Object.assign(Object.create(null), this.lastErrors) as Record<string, SproutOpRejectCode>,
      conflicts: Object.assign(Object.create(null), this.conflicts) as Record<string, OpConflictDetail>,
      projection: this.projection,
    };

    this.applyDeclaration(compiled.declaration, advisoryDiags);
    this.compiledCode = compiled.code;
    this.strictSource = source;

    try {
      const frame = this.withActiveSandbox(
        (sandbox) => {
          sandbox.setSharedV2(this.buildGuestSharedPayloadJson(), false);
          sandbox.load(compiled.code!, false);
          return this.finalizeFrame(sandbox.render());
        },
        true,
      );
      return {
        frame,
        declaration: this.currentDeclaration,
        diagnostics: frame.diagnostics ?? [],
      };
    } catch (err) {
      const error = this.errorFrom(err, source);
      const failedDiags: Diagnostic[] = [
        ...this.compileDiagnostics,
        ...this.flushPendingDiagnostics(),
        { code: error.code, message: error.message },
      ];
      // Roll back committed host state; if QuickJS was interrupted (which skips guest
      // try/finally blocks), dispose the dirty context so the next interaction re-hydrates clean.
      this.currentDeclaration = prevState.declaration;
      this.compileDiagnostics = prevState.compileDiagnostics;
      this.compiledCode = prevState.compiledCode;
      this.strictSource = prevState.strictSource;
      this.confirmedSnapshot = prevState.confirmedSnapshot;
      this.pendingOps = prevState.pendingOps;
      this.delayedRemoveOpIds.clear();
      for (const id of prevState.delayedRemoveOpIds) this.delayedRemoveOpIds.add(id);
      this.lastErrors = prevState.lastErrors;
      this.conflicts = prevState.conflicts;
      this.projection = prevState.projection;
      if (err instanceof SandboxError && err.interrupted) {
        this.invalidateSandbox();
      } else if (this.hydrated) {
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
      return {
        frame: this.lastFrame,
        declaration: this.currentDeclaration,
        error,
        diagnostics: failedDiags,
      };
    }
  }

  /**
   * Dispatches a user event handler by its deterministic string `handlerId`.
   * If this surface was evicted from the LRU `SandboxPool`, transparently re-hydrates
   * its QuickJS context, rebuilds handler bindings, and replays the click in one call.
   */
  dispatch(handlerId: string, args: readonly unknown[] = []): SproutRuntimeUpdateResult {
    if (this.disposed || !this.compiledCode) {
      return { frame: null, declaration: this.currentDeclaration, diagnostics: [] };
    }
    this.sharedOpsInDispatch = 0;
    this.pendingDiagnostics = [];
    try {
      let rehydratedFrame: RawGuestFrame | null = null;
      const raw = this.withActiveSandbox((sandbox, didRehydrate) => {
        if (didRehydrate) {
          rehydratedFrame = sandbox.render();
        }
        return sandbox.dispatch(handlerId, args);
      });
      const chosen = raw ?? rehydratedFrame;
      if (!chosen) {
        return {
          frame: null,
          declaration: this.currentDeclaration,
          diagnostics: this.flushPendingDiagnostics(),
        };
      }
      const frame = this.finalizeFrame(chosen);
      return {
        frame,
        declaration: this.currentDeclaration,
        diagnostics: frame.diagnostics ?? [],
      };
    } catch (err) {
      if (err instanceof SandboxError && err.interrupted) {
        this.invalidateSandbox();
      }
      const error = this.errorFrom(err, this.strictSource);
      return {
        frame: this.lastFrame,
        declaration: this.currentDeclaration,
        error,
        diagnostics: [
          ...this.compileDiagnostics,
          ...this.flushPendingDiagnostics(),
          { code: error.code, message: error.message },
        ],
      };
    } finally {
      this.sharedOpsInDispatch = 0;
    }
  }

  /** Updates the authoritative server-confirmed snapshot and reconciles pending ops. */
  setViewerSnapshot(snapshot: ViewerSnapshot): V2SurfaceFrame | null {
    if (this.disposed) return null;
    this.hasExternalSnapshot = true;
    this.reconcileConfirmedSnapshot(snapshot);
    return this.syncSharedToSandboxAndRender();
  }

  /** Confirms a pending operation by `opId` (and optionally applies the authoritative next snapshot). */
  confirmSharedOp(opId: string, nextConfirmedSnapshot?: ViewerSnapshot): V2SurfaceFrame | null {
    if (this.disposed) return null;
    this.pendingOps = this.pendingOps.filter((op) => op.opId !== opId);
    this.delayedRemoveOpIds.delete(opId);
    if (nextConfirmedSnapshot) {
      this.hasExternalSnapshot = true;
      this.reconcileConfirmedSnapshot(nextConfirmedSnapshot);
    } else {
      this.recomputeProjection();
    }
    return this.syncSharedToSandboxAndRender();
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
    if (target) {
      this.lastErrors[target.state] = code;
      if (conflict) {
        this.conflicts[target.state] = conflict;
      }
    }
    this.recomputeProjection();
    return this.syncSharedToSandboxAndRender();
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
      this.callbacks.onDelayedRemoveCancelled?.(localOp, "stage_locked");
      this.syncSharedToSandboxAndRender();
      return null;
    }

    const wireOp = toWireOp(localOp);
    this.callbacks.onSharedOp?.(wireOp, {
      localOp,
      isIrreversibleStageTransition: false,
      delayedRemove: false,
    });
    return wireOp;
  }

  /** Cancels a held delayed `list.remove` op within the undo window, restoring the item immediately. */
  undoDelayedRemove(opId: string): V2SurfaceFrame | null {
    if (this.disposed || !this.delayedRemoveOpIds.has(opId)) return null;
    const localOp = this.pendingOps.find((op) => op.opId === opId);
    this.delayedRemoveOpIds.delete(opId);
    this.pendingOps = this.pendingOps.filter((op) => op.opId !== opId);
    if (localOp) {
      this.callbacks.onDelayedRemoveCancelled?.(localOp, "undone");
    }
    this.recomputeProjection();
    return this.syncSharedToSandboxAndRender();
  }

  /**
   * Switches light/dark scheme with ZERO QuickJS executions unless the loaded component
   * explicitly called `useColorScheme()`.
   */
  setColorScheme(scheme: "light" | "dark"): V2SurfaceFrame | null {
    if (this.disposed || this.colorScheme === scheme) return null;
    this.colorScheme = scheme;
    if (!this.usesColorScheme || !this.compiledCode || !this.hydrated) return null;
    const raw = this.withActiveSandbox((sandbox) => sandbox.setColorScheme(scheme));
    return raw ? this.finalizeFrame(raw) : null;
  }

  setChatContext(text: string | null): V2SurfaceFrame | null {
    if (this.disposed) return null;
    this.chatContext = text;
    if (!this.compiledCode || !this.hydrated) return null;
    const raw = this.withActiveSandbox((sandbox) => sandbox.setChatContext(text));
    return raw ? this.finalizeFrame(raw) : null;
  }

  setReducedMotion(reduce: boolean): V2SurfaceFrame | null {
    if (this.disposed) return null;
    this.reducedMotion = reduce;
    if (!this.compiledCode || !this.hydrated) return null;
    const raw = this.withActiveSandbox((sandbox) => sandbox.setReducedMotion(reduce));
    return raw ? this.finalizeFrame(raw) : null;
  }

  tick(nowMs: number): { frame: V2SurfaceFrame | null; nextAt: number | null; raf: boolean } {
    if (this.disposed || !this.compiledCode || !this.hydrated) {
      return { frame: null, nextAt: null, raf: false };
    }
    try {
      const out = this.withActiveSandbox((sandbox) => sandbox.tick(nowMs));
      const frame = out.frame ? this.finalizeFrame(out.frame) : null;
      return { frame, nextAt: out.nextAt, raf: out.raf };
    } catch (err) {
      if (err instanceof SandboxError && err.interrupted) {
        this.invalidateSandbox();
      }
      return { frame: null, nextAt: null, raf: false };
    }
  }

  schedule(): ScheduleInfo {
    if (this.disposed || !this.compiledCode || !this.hydrated) {
      return { raf: false, nextAt: null, count: 0 };
    }
    return this.withActiveSandbox((sandbox) => sandbox.schedule());
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.isHydrated = false;
    if (this.pool) {
      this.pool.release(this.scopeId);
    } else if (this.standaloneSandbox) {
      this.standaloneSandbox.dispose();
      this.standaloneSandbox = null;
    }
  }

  // ---- internals ------------------------------------------------------------

  private applyDeclaration(declaration: SproutDeclaration, advisoryDiags: Diagnostic[]): void {
    const prevSchemaJson = JSON.stringify(this.currentDeclaration.shared);
    const nextSchemaJson = JSON.stringify(declaration.shared);
    this.currentDeclaration = declaration;
    this.compileDiagnostics = advisoryDiags;

    if (!this.hasExternalSnapshot && (prevSchemaJson !== nextSchemaJson || Object.keys(this.confirmedSnapshot.states).length === 0)) {
      this.confirmedSnapshot = buildInitialViewerSnapshot(declaration, this.actor);
      this.pendingOps = [];
      this.delayedRemoveOpIds.clear();
      this.lastErrors = Object.create(null);
      this.conflicts = Object.create(null);
    }
    this.recomputeProjection();
  }

  private reconcileConfirmedSnapshot(nextSnapshot: ViewerSnapshot): void {
    this.confirmedSnapshot = nextSnapshot;
    const locked = new Set(nextSnapshot.lockedStates);

    if (this.delayedRemoveOpIds.size > 0) {
      const kept: LocalPendingOp[] = [];
      for (const op of this.pendingOps) {
        if (this.delayedRemoveOpIds.has(op.opId) && locked.has(op.state)) {
          this.delayedRemoveOpIds.delete(op.opId);
          this.callbacks.onDelayedRemoveCancelled?.(op, "stage_locked");
          continue;
        }
        kept.push(op);
      }
      this.pendingOps = kept;
    }

    this.recomputeProjection();
  }

  private recomputeProjection(): void {
    this.projection = projectOptimisticSnapshot(
      this.currentDeclaration.shared,
      this.confirmedSnapshot,
      this.pendingOps,
      this.actor,
    );
  }

  private buildGuestSharedPayloadJson(): string {
    const kinds: Record<string, string> = {};
    const writableStates: string[] = [];
    const advanceableTargets: Record<string, string[]> = {};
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

  private handleGuestSharedOp(intent: GuestSharedOpIntent): string {
    if (this.streaming) {
      this.pushDiag("ORIGIN_DENIED", "Shared state writes are disabled while streaming");
      return "";
    }
    if (this.sharedOpsInDispatch >= this.maxSharedOpsPerDispatch) {
      this.pushDiag(
        "RATE_LIMITED",
        `At most ${this.maxSharedOpsPerDispatch} shared state ops per user event`,
      );
      return "";
    }

    const stateName = typeof intent.state === "string" ? intent.state : "";
    const schema = this.currentDeclaration.shared;
    if (!Object.hasOwn(schema, stateName)) {
      const rej: RejectedLocalOp = {
        opId: "",
        state: stateName,
        code: "validation_failed",
        message: `Unknown shared state "${stateName}".`,
      };
      this.callbacks.onLocalOpRejected?.(rej, intent.sourceNodeId);
      return "";
    }

    const spec = schema[stateName]!;
    const rawOp = intent.op as SharedOpAction;
    const opId = this.opIdGen();

    // Auto-attach `ifSeq` for `field` specs configured with `conflictMode: "ifSeq"` unless caller explicitly opted out (`null`).
    let ifSeq: number | undefined;
    if (typeof intent.ifSeq === "number" && Number.isSafeInteger(intent.ifSeq)) {
      ifSeq = intent.ifSeq;
    } else if (intent.ifSeq === undefined && spec.kind === "field" && spec.conflictMode === "ifSeq") {
      const confirmedField = this.confirmedSnapshot.states[stateName] as ViewerFieldState | undefined;
      if (confirmedField && confirmedField.redacted !== true) {
        const pendingFieldOps = this.pendingOps.filter((p) => p.state === stateName).length;
        ifSeq = confirmedField.seq + pendingFieldOps;
      }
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
      nextPending,
      this.actor,
    );

    const localRejection = nextProj.rejectedLocalOps.find((r) => r.opId === opId);
    if (localRejection) {
      this.lastErrors[stateName] = localRejection.code;
      this.callbacks.onLocalOpRejected?.(localRejection, intent.sourceNodeId);
      return this.buildGuestSharedPayloadJson();
    }

    this.sharedOpsInDispatch++;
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
      this.callbacks.onDelayedRemoveQueued?.(localOp);
    } else {
      this.callbacks.onSharedOp?.(toWireOp(localOp), {
        localOp,
        isIrreversibleStageTransition: isIrreversible,
        delayedRemove: false,
      });
    }

    return this.buildGuestSharedPayloadJson();
  }

  private createFreshSandbox(): Sandbox {
    const sb = createSandbox(
      {
        onLog: (level, msg) => this.callbacks.onLog?.(level, msg),
        onDraft: (text) => {
          if (this.streaming) {
            this.pushDiag("ORIGIN_DENIED", "host.chat.draft is disabled while streaming");
            return;
          }
          this.callbacks.onDraft?.(text);
        },
        onOpenLink: (url) => {
          if (this.streaming) {
            this.pushDiag("ORIGIN_DENIED", "host.openLink is disabled while streaming");
            return;
          }
          if (!isSafeHttpUrl(url)) {
            this.pushDiag("RESOURCE_BLOCKED", "host.openLink requires a valid http(s) URL");
            return;
          }
          this.callbacks.onOpenLink?.(url);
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
        mode: "v2",
        now: this.now,
        isolated: this.sandboxOpts.isolated,
        budgetMs: this.sandboxOpts.budgetMs,
      },
    );

    if (this.componentNames.length > 0) sb.defineComponents(this.componentNames);
    if (this.chatContext !== null) sb.setChatContext(this.chatContext);
    if (this.reducedMotion) sb.setReducedMotion(true);
    if (this.colorScheme !== "light") sb.setColorScheme(this.colorScheme);
    sb.setSharedV2(this.buildGuestSharedPayloadJson(), false);
    return sb;
  }

  private invalidateSandbox(): void {
    this.isHydrated = false;
    if (this.pool) {
      this.pool.release(this.scopeId);
    } else if (this.standaloneSandbox) {
      this.standaloneSandbox.dispose();
      this.standaloneSandbox = null;
    }
  }

  private withActiveSandbox<T>(
    fn: (sandbox: Sandbox, didRehydrate: boolean) => T,
    skipAutoLoad = false,
  ): T {
    const hydrateIfNeeded = (sb: Sandbox, rehydratedFromPool: boolean): T => {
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
    };

    if (this.pool) {
      return this.pool.withSandbox(
        this.scopeId,
        () => {
          this.isHydrated = false;
          return this.createFreshSandbox();
        },
        () => {
          this.isHydrated = false;
          this.callbacks.onEvict?.(this.lastFrame);
        },
        (sb, rehydrated) => hydrateIfNeeded(sb, rehydrated),
      );
    }

    if (!this.standaloneSandbox) {
      this.isHydrated = false;
      this.standaloneSandbox = this.createFreshSandbox();
    }
    return hydrateIfNeeded(this.standaloneSandbox, false);
  }

  private syncSharedToSandboxAndRender(): V2SurfaceFrame | null {
    if (!this.compiledCode) return null;
    if (!this.hydrated) return null;
    const raw = this.withActiveSandbox((sandbox) =>
      sandbox.setSharedV2(this.buildGuestSharedPayloadJson()),
    );
    return raw ? this.finalizeFrame(raw) : null;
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

  private finalizeFrame(raw: RawGuestFrame): V2SurfaceFrame {
    this.usesColorScheme = raw.usesColorScheme === true;
    const extra = [...this.compileDiagnostics, ...this.flushPendingDiagnostics()];
    const frame = sanitizeV2Frame(raw, {
      catalog: this.catalog,
      catalogVersion: this.currentDeclaration.catalogVersion ?? this.catalogVersion,
      stateSeq: this.projection.snapshot.seq,
      scopeId: this.scopeId,
      pendingStates: this.projection.pendingStates,
      pendingNodeIds: this.projection.pendingNodeIds,
      lockedStates: this.projection.snapshot.lockedStates,
      maxNodes: this.limits.maxNodes,
      maxDepth: this.limits.maxDepth,
    });

    const mergedDiagnostics =
      extra.length > 0 ? [...extra, ...(frame.diagnostics ?? [])] : frame.diagnostics;
    const finalFrame: V2SurfaceFrame = mergedDiagnostics
      ? { ...frame, diagnostics: mergedDiagnostics }
      : frame;
    this.lastFrame = finalFrame;
    return finalFrame;
  }

  private errorFrom(
    err: unknown,
    strictSource?: string,
  ): { code: Diagnostic["code"]; message: string; line?: number; column?: number } {
    if (err instanceof SandboxError) {
      const code: Diagnostic["code"] = err.interrupted ? "INTERRUPTED" : "RUNTIME_ERROR";
      if (strictSource && err.at) {
        const mapped = sourcePositionOf(strictSource, err.at.line, err.at.column);
        if (mapped) return { code, message: err.message, line: mapped.line, column: mapped.column };
      }
      return { code, message: err.message };
    }
    return { code: "RUNTIME_ERROR", message: err instanceof Error ? err.message : String(err) };
  }
}
