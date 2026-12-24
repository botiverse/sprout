import { StreamCompiler } from "@sprout-build/compiler";
import type { ImportDescriptor } from "@sprout-build/compiler";
import { projectOptimisticSnapshot } from "@sprout-build/protocol";
import type {
  ActorIdentity,
  ComponentRegistryPolicy,
  LocalPendingOp,
  OpConflictDetail,
  OptimisticProjection,
  SproutDeclaration,
  SproutOpRejectCode,
  ViewerSnapshot,
} from "@sprout-build/protocol";
import type { HostManifest } from "../ax.js";
import type { ModulePolicy } from "../modules.js";
import { getDefaultSandboxPool } from "../pool.js";
import type { SandboxPool } from "../pool.js";
import type { ResourcePolicy } from "../resources.js";
import type { Sandbox } from "../sandbox.js";
import type { Diagnostic, ResolveResource } from "../types.js";
import { SPROUT_WORKLOAD_LIMITS } from "../limits.js";
import type { V2SurfaceFrame } from "../vnodeSanitize.js";
import {
  DEFAULT_MAX_DRAFTS_PER_DISPATCH,
  DEFAULT_MAX_HOST_ACTIONS_PER_DISPATCH,
  DEFAULT_MAX_OPEN_LINKS_PER_DISPATCH,
  DEFAULT_MAX_OPS_PER_DISPATCH,
  allocatePoolKey,
  allocateScopeId,
  emptySnapshot,
  frameFingerprint,
} from "./types.js";
import type {
  DispatchRollbackLog,
  SproutRuntimeCallbacks,
  SproutRuntimeOptions,
} from "./types.js";

export interface RuntimeState {
  readonly messageId: string;
  readonly scopeId: string;
  /** Internal monotonic unique pool slot key, never derived from `scopeId` or snapshot content. */
  readonly poolKey: string;
  readonly components: ComponentRegistryPolicy;
  readonly componentNames: readonly string[];
  readonly manifest?: HostManifest;
  readonly modulePolicy?: ModulePolicy;
  allowImports: boolean;
  readonly actor: ActorIdentity;
  readonly callbacks: SproutRuntimeCallbacks;
  readonly pool: SandboxPool | null;
  readonly streamCompiler: StreamCompiler;
  readonly now: () => number;
  readonly opIdGen: () => string;
  readonly maxSharedOpsPerDispatch: number;
  readonly maxOpenLinksPerDispatch: number;
  readonly maxDraftsPerDispatch: number;
  readonly maxHostActionsPerDispatch: number;
  readonly delayedRemoveMs: number;
  readonly minRafIntervalMs: number;
  readonly requireTrustedEvents: boolean;
  readonly sandboxOpts: {
    isolated?: boolean;
    memoryLimit?: number;
    maxStackSize?: number;
    maxInterruptTicks?: number;
    budgetMs?: number;
  };
  readonly resolveResource?: ResolveResource;
  readonly resourcePolicy?: ResourcePolicy;
  readonly limits: {
    maxNodes?: number;
    maxDepth?: number;
    maxTextLength?: number;
    maxFrameTextChars?: number;
  };

  standaloneSandbox: Sandbox | null;
  pendingStandaloneDispose: boolean;
  sandboxDepth: number;
  flushCallbackDepth: number;
  inDispatch: boolean;
  suppressAutoDeferredSync: boolean;
  deferredSyncPending: boolean;
  deferredEnvSyncPending: boolean;
  stagedEffects: Array<() => void> | null;
  activeDispatchRollback: DispatchRollbackLog | null;
  deferredDisposeEffects: Array<() => void>;

  isHydrated: boolean;
  compiledCode: string | null;
  strictSource: string | undefined;
  strictSourceHash: string | undefined;
  lastImports: readonly ImportDescriptor[];
  registeredModules: Record<string, string>;
  virtualModules: Record<string, readonly string[]>;
  streaming: boolean;
  paused: boolean;
  lastRafTickAt: number;
  disposed: boolean;

  currentDeclaration: SproutDeclaration;
  hasExternalSnapshot: boolean;
  confirmedSnapshot: ViewerSnapshot;
  pendingOps: LocalPendingOp[];
  readonly delayedRemoveOpIds: Set<string>;
  readonly aheadConflictOpIds: Set<string>;
  lastErrors: Record<string, SproutOpRejectCode>;
  conflicts: Record<string, OpConflictDetail>;
  knownConflictSeqs: Record<string, number>;
  projection: OptimisticProjection;

  chatContext: string | null;
  /** Serialized host data JSON (`null` when unset or rejected). */
  hostDataJson: string | null;
  /** Incremented per fresh sandbox so `host.invoke()` results never reach a replaced guest. */
  sandboxEpoch: number;
  hostInvokeSeq: number;
  readonly maxHostDataChars: number;
  deferredHostDataPending: boolean;
  reducedMotion: boolean;
  colorScheme: "light" | "dark";
  usesColorScheme: boolean;
  hadTouchedLocalState: boolean;
  userInteracted: boolean;
  sandboxRanAfterInitialRender: boolean;
  staleWhileEvicted: boolean;
  frameStaleAfterRenderError: boolean;
  lastFrameFingerprint: string | null;
  hostRevision: number;

  compileDiagnostics: Diagnostic[];
  pendingDiagnostics: Diagnostic[];
  sharedOpsInDispatch: number;
  rateLimitedInDispatch: boolean;
  openLinksInDispatch: number;
  openLinkRateLimitedInDispatch: boolean;
  draftsInDispatch: number;
  draftRateLimitedInDispatch: boolean;
  hostActionsInDispatch: number;
  hostActionCountsInDispatch: Record<string, number>;
  hostActionRateLimitedInDispatch: boolean;
  lastDispatchStoppedPropagation: boolean;
  lastDispatchDefaultPrevented: boolean;
  lastFrame: V2SurfaceFrame | null;
}

export function createRuntimeState(options: SproutRuntimeOptions): RuntimeState {
  const components = options.components ?? options.manifest?.components ?? {};
  const virtualModules: Record<string, readonly string[]> = Object.create(null);
  if (options.modulePolicy?.virtualModules) {
    for (const [spec, names] of Object.entries(options.modulePolicy.virtualModules)) {
      virtualModules[spec] = [...names];
    }
  }
  let localOpCounter = 0;
  const maxHostDataChars =
    typeof options.maxHostDataChars === "number" && options.maxHostDataChars > 0
      ? options.maxHostDataChars
      : SPROUT_WORKLOAD_LIMITS.maxHostDataChars;
  const initialHostData = serializeHostData(options.hostData, maxHostDataChars);
  const currentDeclaration: SproutDeclaration = { shared: {} };
  const confirmedSnapshot = options.snapshot ?? emptySnapshot();
  const pendingOps: LocalPendingOp[] = [];
  const projection = projectOptimisticSnapshot(
    currentDeclaration.shared,
    confirmedSnapshot,
    pendingOps,
    options.actor,
  );

  return {
    messageId: options.messageId,
    scopeId: options.scopeId ?? allocateScopeId(),
    poolKey: allocatePoolKey(),
    components,
    componentNames: Object.keys(components),
    manifest: options.manifest,
    modulePolicy: options.modulePolicy,
    allowImports:
      options.allowImports === true ||
      options.manifest?.allowImports === true ||
      options.modulePolicy !== undefined,
    actor: options.actor,
    callbacks: options.callbacks ?? {},
    pool: options.pool === undefined ? getDefaultSandboxPool() : options.pool,
    streamCompiler: new StreamCompiler(),
    now: options.now ?? (() => Date.now()),
    opIdGen:
      options.nextOpId ??
      (() => `op_${++localOpCounter}_${Math.random().toString(36).slice(2, 8)}`),
    maxSharedOpsPerDispatch: options.maxSharedOpsPerDispatch ?? DEFAULT_MAX_OPS_PER_DISPATCH,
    maxOpenLinksPerDispatch: options.maxOpenLinksPerDispatch ?? DEFAULT_MAX_OPEN_LINKS_PER_DISPATCH,
    maxDraftsPerDispatch: options.maxDraftsPerDispatch ?? DEFAULT_MAX_DRAFTS_PER_DISPATCH,
    maxHostActionsPerDispatch:
      options.maxHostActionsPerDispatch ?? DEFAULT_MAX_HOST_ACTIONS_PER_DISPATCH,
    delayedRemoveMs: Math.max(0, options.delayedRemoveMs ?? 0),
    minRafIntervalMs: Math.max(0, options.minRafIntervalMs ?? 0),
    requireTrustedEvents: options.requireTrustedEvents === true,
    sandboxOpts: {
      isolated: options.isolated,
      memoryLimit: options.memoryLimit,
      maxStackSize: options.maxStackSize,
      maxInterruptTicks: options.maxInterruptTicks,
      budgetMs: options.budgetMs,
    },
    resolveResource: options.resolveResource,
    resourcePolicy: options.resourcePolicy,
    limits: {
      maxNodes: options.maxNodes,
      maxDepth: options.maxDepth,
      maxTextLength: options.maxTextLength,
      maxFrameTextChars: options.maxFrameTextChars,
    },

    standaloneSandbox: null,
    pendingStandaloneDispose: false,
    sandboxDepth: 0,
    flushCallbackDepth: 0,
    inDispatch: false,
    suppressAutoDeferredSync: false,
    deferredSyncPending: false,
    deferredEnvSyncPending: false,
    stagedEffects: null,
    activeDispatchRollback: null,
    deferredDisposeEffects: [],

    isHydrated: false,
    compiledCode: null,
    strictSource: undefined,
    strictSourceHash: undefined,
    lastImports: [],
    registeredModules: Object.create(null),
    virtualModules,
    streaming: false,
    paused: false,
    lastRafTickAt: Number.NEGATIVE_INFINITY,
    disposed: false,

    currentDeclaration,
    hasExternalSnapshot: options.snapshot !== undefined,
    confirmedSnapshot,
    pendingOps,
    delayedRemoveOpIds: new Set(),
    aheadConflictOpIds: new Set(),
    lastErrors: Object.create(null),
    conflicts: Object.create(null),
    knownConflictSeqs: Object.create(null),
    projection,

    chatContext: options.chatContext ?? null,
    hostDataJson: initialHostData.json,
    sandboxEpoch: 0,
    hostInvokeSeq: 0,
    maxHostDataChars,
    deferredHostDataPending: false,
    reducedMotion: options.reducedMotion === true,
    colorScheme: options.colorScheme ?? "light",
    usesColorScheme: false,
    hadTouchedLocalState: false,
    userInteracted: false,
    sandboxRanAfterInitialRender: false,
    staleWhileEvicted: false,
    frameStaleAfterRenderError: false,
    lastFrameFingerprint: null,
    hostRevision: 0,

    compileDiagnostics: [],
    pendingDiagnostics: initialHostData.error ? [{ code: "RESOURCE_BLOCKED", message: initialHostData.error }] : [],
    sharedOpsInDispatch: 0,
    rateLimitedInDispatch: false,
    openLinksInDispatch: 0,
    openLinkRateLimitedInDispatch: false,
    draftsInDispatch: 0,
    draftRateLimitedInDispatch: false,
    hostActionsInDispatch: 0,
    hostActionCountsInDispatch: Object.create(null),
    hostActionRateLimitedInDispatch: false,
    lastDispatchStoppedPropagation: false,
    lastDispatchDefaultPrevented: false,
    lastFrame: null,
  };
}

export function isRuntimeHydrated(s: RuntimeState): boolean {
  return s.pool ? s.pool.has(s.poolKey) && s.isHydrated : s.standaloneSandbox !== null && s.isHydrated;
}

/**
 * Serializes host data for the guest: JSON only, bounded by `max` chars (separate from the source
 * budget). `undefined`/`null` clear it; unserializable or oversized values are rejected (`json: null`).
 */
export function serializeHostData(
  value: unknown,
  max: number,
): { readonly json: string | null; readonly error?: string } {
  if (value === undefined || value === null) return { json: null };
  let json: string | undefined;
  try {
    json = JSON.stringify(value);
  } catch (err) {
    return { json: null, error: `hostData is not JSON-serializable (${err instanceof Error ? err.message : String(err)})` };
  }
  if (json === undefined) return { json: null, error: "hostData is not JSON-serializable" };
  if (json.length > max) {
    return { json: null, error: `hostData exceeds ${max} serialized JSON characters (${json.length})` };
  }
  return { json };
}

export function pushDiag(s: RuntimeState, code: Diagnostic["code"], message: string): void {
  if (s.pendingDiagnostics.length < 32) {
    s.pendingDiagnostics.push({ code, message });
  }
}

export function flushPendingDiagnostics(s: RuntimeState): Diagnostic[] {
  const out = s.pendingDiagnostics;
  s.pendingDiagnostics = [];
  return out;
}

export function ensureLastFrameFingerprint(s: RuntimeState): string | null {
  if (s.lastFrameFingerprint === null && s.lastFrame !== null) {
    s.lastFrameFingerprint = frameFingerprint(s.lastFrame);
  }
  return s.lastFrameFingerprint;
}

export function stageOrInvoke(s: RuntimeState, effect: () => void): void {
  if (s.stagedEffects !== null) {
    s.stagedEffects.push(effect);
  } else {
    effect();
  }
}
