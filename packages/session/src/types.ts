/**
 * The public types of @genui/session. Everything here is plain data or a small host
 * interface; nothing refers to React, the DOM, a socket or a message id.
 */
import type { Catalog, Diagnostic, DiagnosticPhase, JsonValue, PROTOCOL, PrimitivesVersion, Profile, ResourceKind, VNode } from "@genui/protocol";
import type { BlockCallbacks, BlockOptions, EngineOptions, SandboxBlock } from "@genui/runtime";
import type { ResourcePolicy, TreeStats } from "@genui/validator";
import type { SurfaceEvent } from "./eventValidity";
import type { SchedulingPolicy } from "./scheduling";

// ---- diagnostics ---------------------------------------------------------------------

/** A diagnostic of @genui/protocol: the session's codes (SOURCE_*, STALE_*, STATE_*, ...) are in its list. */
export type SessionDiagnostic = Diagnostic;
export type SessionDiagnosticPhase = DiagnosticPhase;
/** Surface.repeatedDiagnostics(). Not a field of a Diagnostic: the protocol's shape is as it was. */
export interface RepeatedDiagnostics {
  /** false: this surface's guest keeps no merged counts (a guest runtime script without
   *  the `__reports` extension, an injected runtime, a disposed surface). `entries` is
   *  then empty because nothing is known, NOT because nothing repeated: such a guest
   *  reports every repeat as a diagnostic of its own. true: the table was read; empty
   *  means nothing was reported. */
  available: boolean;
  /** In the order they were first reported. `count`: how many times so far (1 = only the reported one). */
  entries: { code: SessionDiagnostic["code"]; phase: SessionDiagnosticPhase; message: string; count: number }[];
  suppressed: number;
}

// ---- frames ---------------------------------------------------------------------------

/** The complete envelope: the guest's fields and the ones the session stamps. */
export interface SurfaceEnvelope {
  protocol: typeof PROTOCOL;
  surfaceId: string;
  /** The host's persistent generation of this surface id, echoed (absent when not given). */
  surfaceGeneration?: number;
  /** The catalog the tree was validated against (when the catalog has an identity) and the surface's profile. */
  catalogId?: string;
  catalogVersion?: string;
  profile: Profile;
  /** The revision of the source this tree was rendered from. */
  sourceRevision: number;
  /** The revision of the confirmed shared state the surface held when it rendered. */
  stateRevision: number;
  /** The epoch of the guest instance that rendered the frame. The session assigns it:
   *  1 for the surface's first instance, one more whenever the instance is replaced (a
   *  new source revision, a finished source that starts clean). Streaming does not change it. */
  runtimeEpoch: number;
  /** The guest's frame counter: from 1 for each runtime epoch, growing with every frame,
   *  with gaps (a frame the session did not commit takes a number too). */
  frameRevision: number;
}

export interface SurfaceFrame {
  envelope: SurfaceEnvelope;
  /** Validated against the catalog. Subtrees equal to the previous frame's are the same objects. */
  tree: VNode[];
  stats: TreeStats;
}

export type SurfaceStatus =
  /** No source yet, or none that could be drawn. */
  | "empty"
  /** The source is still arriving; the tree (if any) is of a completed prefix. */
  | "preview"
  /** finishSource succeeded: the tree is the strict program's. */
  | "ready"
  /** finishSource failed: the complete source is not the source that was sent, does not
   *  compile, or could not be loaded / rendered / validated in its new guest instance.
   *  The last valid tree stays as a picture: the surface is inert (FrameResult.inert). */
  | "final-invalid"
  /** The unfinished source's stream was stopped (abandonSource, "cancelled"): terminal
   *  for this revision. The tree, if any, is the last preview: a picture, read-only, NOT
   *  the finished interface. Only a new source revision ends it. */
  | "cancelled"
  /** The same for a stream that failed (abandonSource, "error"). */
  | "error"
  | "disposed";

/**
 * Why the picture is not interactive:
 *  - "final-invalid": finishSource failed. Nothing runs (no tick, a receipt draws nothing)
 *    until a new source revision;
 *  - "frame-rejected": the guest rendered a frame the session did not commit (invalid,
 *    over a quota, or the render after a rollback failed). The guest goes on (timers,
 *    receipts); the next valid frame makes the surface live again. Nothing is retried;
 *  - "source-replaced": a new source revision started; the old picture stays until the
 *    new program's first frame;
 *  - "stale-preview": a streaming preview whose newest text drew nothing (its completion
 *    is an empty tree while the text is not a complete program) keeps the EARLIER
 *    preview's picture, and the guest's handler table is no longer that picture's: the
 *    picture is read-only until the next preview frame is drawn (ruling 7);
 *  - "source-cancelled" / "source-error": the revision's stream ended without a
 *    completion (abandonSource). Nothing runs until a new source revision;
 *  - "disposed".
 */
export type InertReason = "final-invalid" | "frame-rejected" | "source-replaced" | "stale-preview" | "source-cancelled" | "source-error" | "disposed";

export interface FrameResult {
  /** A new frame came out of this call. false: the tree the host holds stays as it is. */
  changed: boolean;
  /** The new frame; null exactly when `changed` is false. */
  frame: SurfaceFrame | null;
  diagnostics: SessionDiagnostic[];
  /** What the guest asked of the host in this call. Data: the session executes none of it. */
  effects: Effect[];
  status: SurfaceStatus;
  /** The tree the host holds is a picture only: none of its events is live (each is
   *  refused as STALE_EVENT; none is replayed later). A renderer shows it as not
   *  interactive, says so, keeps a person's unsent text, and sends no events. Why is
   *  `inertReason`. It ends when a later valid frame is committed (for "final-invalid":
   *  a frame of a new source revision). */
  inert: boolean;
  inertReason?: InertReason;
  /** Status "preview" only: the tree the host holds is of an EARLIER text of this
   *  revision than the one received: the newest preview update drew nothing (an empty
   *  completion tree, or its completion failed). It is an old preview, not the current
   *  frame and not a committed empty one (ruling 7). It ends with the next frame. Whether
   *  the picture still responds is `inert`: it does not when the guest's handler table
   *  is no longer the picture's (`inertReason` "stale-preview"). */
  stalePreview?: boolean;
  /** A shared-state request is out and has no answer (STATE_UNCERTAIN): present on every
   *  result while that lasts, so that a renderer can keep the notice and the retry entry
   *  visible. `withdrawn`: its overlay is gone (a newer state came), it is still unanswered. */
  uncertain?: { operationId: string; attempts: number; withdrawn: boolean };
  /** With a coalescing policy: the source was taken, its frame comes through `host.onFrame`. */
  deferred?: boolean;
  /** Shared-state operations that lost their place in this call (a source switch, a
   *  concurrent state, a conflict, a denial): no longer shown, not sent again. A host may
   *  keep them as an unsaved draft; the session does not recompute or replay them. Each
   *  says why (DroppedOperation.reason). */
  droppedOperations?: DroppedOperation[];
}

/**
 * Why a local edit was withdrawn. Fixed when the session DECIDES to drop it (never worked
 * out afterwards from a diagnostic's text or from the call the entry happens to come back
 * in):
 *  - "source-switched": another source revision started; the edits of the previous
 *    program that were not confirmed are not carried into the new one;
 *  - "concurrent-state": a confirmed state arrived that is not the proven continuation
 *    of this surface's own edits (a snapshot from elsewhere, an action's committed state,
 *    a late receipt, or an `accepted` whose state is not this surface's own next state:
 *    then the LATER edits go, not the accepted one): edits computed on older data are not
 *    put on top of it;
 *  - "conflict": the host answered the edit with `conflict`; it and the edits behind it go;
 *  - "denied": the host answered the edit with `denied`; it and the edits that depended
 *    on it go;
 *  - "source-unbound": the surface has no binding an edit can be committed under (the
 *    host unbound its source, or the same revision went back to being written). Nothing
 *    replaced the program: a consumer must not say "a new version", only that the
 *    interface cannot save now and the change was not sent.
 * The first four are every reason the SESSION itself ever decides (SESSION_DROP_REASONS).
 * "source-unbound" is decided by the host's bridge, which owns the binding, and reaches
 * the session in a `withdrawn` receipt; the session knows what it means and never gives
 * it on its own. An entry can also carry a reason this session does not know: another
 * word a host gave in a `withdrawn` receipt (DroppedReason, below). A consumer tells
 * them apart with `isDropReason`; for a value
 * that fails it, or an entry without a reason (a result made by an older session), it
 * shows a neutral "your local change was withdrawn, for a reason this host does not
 * know" and nothing more specific: in particular it never guesses "replaced by a new
 * version".
 */
export const SESSION_DROP_REASONS = ["source-switched", "concurrent-state", "conflict", "denied"] as const;
export const DROP_REASONS = [...SESSION_DROP_REASONS, "source-unbound"] as const;
export type DropReason = (typeof DROP_REASONS)[number];
/** A reason the session decides itself (drop()): never "source-unbound". */
export type SessionDropReason = (typeof SESSION_DROP_REASONS)[number];
/** Is `value` one of the reasons this session knows the meaning of (DROP_REASONS)? */
export function isDropReason(value: unknown): value is DropReason {
  return typeof value === "string" && (DROP_REASONS as readonly string[]).includes(value);
}

/** The reason of a host-withdrawn edit whose receipt gave none that can be passed on. */
export const UNSPECIFIED_DROP_REASON = "unspecified";

/**
 * What the `reason` of a dropped entry (and of a `withdrawn` receipt) may hold, truthfully:
 *  - one of DROP_REASONS: always, when the session decided the drop; and when a host's
 *    `withdrawn` receipt gave one of them;
 *  - another string, from a `withdrawn` receipt only: the word of a host that knows more
 *    reasons than this session, passed on UNCHANGED when it is a string of 1 to 64
 *    UTF-16 units;
 *  - "unspecified" (UNSPECIFIED_DROP_REASON), from a `withdrawn` receipt only: what the
 *    receipt gave was not such a string (not a string at all, empty, or longer than 64).
 * The type is `string` with the known values kept for completion: a `switch` over it is
 * not exhaustive without a `default` (the compiler says so), which is the branch for
 * "withdrawn, reason not known to this host". Use `isDropReason` to narrow.
 */
export type DroppedReason = DropReason | typeof UNSPECIFIED_DROP_REASON | (string & {});

/** The reason a `withdrawn` receipt gives, as a DroppedReason: validated, never guessed. */
export function droppedReasonOf(given: unknown): DroppedReason {
  return typeof given === "string" && given.length >= 1 && given.length <= 64 ? given : UNSPECIFIED_DROP_REASON;
}

/**
 * One withdrawn local edit: its id, its operations (for the host's unsaved draft) and why
 * the LOCAL EDIT was withdrawn (its overlay is gone and the session will not send it).
 * The reason is not the server's verdict on the request. An entry may be an operation
 * that was already handed to the host as a `proposeState` effect and is still in flight
 * (a source switch or a concurrent state withdraws it while it is unanswered): whether
 * THAT request was saved is said only by its own answer (the receipt for its
 * operationId), which the host still owes and the session still reconciles. "conflict"
 * and "denied" on the answered operation itself are the two cases where the reason and
 * the request's outcome coincide. In-memory only: not part of a persisted snapshot or of
 * the tree protocol.
 */
export interface DroppedOperation {
  operationId: string;
  operations: StateOperation[];
  /** One of DROP_REASONS when the session decided the drop. For an edit the HOST withdrew
   *  (a `withdrawn` receipt) it is the receipt's reason after validation (DroppedReason):
   *  possibly a string outside the list, or "unspecified". `isDropReason(reason)` says
   *  whether it is one whose meaning is known here. */
  reason: DroppedReason;
  /** Only for the operation a `withdrawn` receipt named: the edit as the host kept it
   *  (its own copy of the operations), for offering the person their draft back. The
   *  edits that went with it have their `operations`. */
  draftOperations?: StateOperation[];
}


// ---- effects ---------------------------------------------------------------------------

export interface StateOperation {
  op: "set";
  key: string;
  value: JsonValue;
}

export type Effect =
  /** A useSharedState setter ran in an event handler. `baseRevision`: the confirmed
   *  revision it is sent on. At most one is out per surface: the next one is emitted by the
   *  applyState call that confirms this one. */
  | { type: "proposeState"; surfaceId: string; surfaceGeneration?: number; sourceRevision: number; operationId: string; baseRevision: number; operations: StateOperation[] }
  /** Once after a successful finishSource while the surface holds no saved state (revision
   *  0): a PROPOSAL of the program's useSharedState defaults. Only the trusted host
   *  creates (if absent) and answers with a `snapshot` receipt: the state it created, or
   *  the state that already existed (the surface not having a snapshot does not mean the
   *  server has no state). `schemaVersion` is SurfaceOptions.stateSchemaVersion.
   *  `operationId`: the id of this initialisation request, from the same generator as a
   *  write's (unique across mounts): a host retries with it, and tells this request from
   *  another viewer's or from the proposal of a later source. The answer is still a
   *  snapshot; it may carry the id back. */
  | { type: "initState"; surfaceId: string; surfaceGeneration?: number; sourceRevision: number; operationId: string; expectedRevision: 0; defaults: Record<string, JsonValue>; schemaVersion: number }
  /** raft.reply(text) -> action "reply", payload { text }. */
  | { type: "emitAction"; surfaceId: string; surfaceGeneration?: number; sourceRevision: number; action: string; requestId: string; expectedStateRevision: number; payload: JsonValue }
  /** raft.openLink(url), http(s) only. */
  | { type: "navigate"; surfaceId: string; url: string };

/** The surface a receipt is for. Optional on the Surface object (it is its own identity);
 *  an adapter that routes receipts gives both and the surface refuses a receipt that
 *  names another surface or generation (STALE_RECEIPT). An id is checked inside
 *  (scope, surfaceId, surfaceGeneration); it is never an authorisation. */
export interface ReceiptIdentity {
  surfaceId?: string;
  surfaceGeneration?: number;
}

/** What the host answers a proposeState / initState with, or a state someone else saved. */
export type StateReceipt = ReceiptIdentity &
  (
    | { type: "accepted"; operationId: string; revision: number; state: Record<string, JsonValue> }
    | { type: "conflict"; operationId: string; revision: number; state: Record<string, JsonValue> }
    | {
        type: "denied";
        operationId: string;
        code: string;
        /** True when the host/bridge refused the request locally before handing it to external transport; omitted means provenance is undeclared (never infer "sent to server" from omission). */
        local?: boolean;
      }
    /** NO ANSWER (ruling 5): the transport's deadline passed, the connection broke, the
     *  server answered 5xx. It is unknown whether the write was committed. Not a denial:
     *  the request stays the one that is out, with its id and body; the surface reports
     *  STATE_UNCERTAIN and offers `retryState()`. The deadline is the host's policy;
     *  the session has no timer of its own for this. */
    | { type: "uncertain"; operationId: string; reason?: string }
    /** `operationId`: present when the snapshot answers an initState request (its id). A
     *  snapshot without one synchronises the state and answers no particular request. */
    | { type: "snapshot"; revision: number; state: Record<string, JsonValue>; operationId?: string }
    /**
     * The HOST withdrew a local edit before it left the host: an operation the surface
     * handed over (or still holds behind one) that the host's own queue dropped and never
     * sent to the server. NOT an answer of the server: nothing was refused and nothing was
     * saved. The session takes the named operation and the edits made after it (they were
     * computed on it) out of what it shows and hands them back as `droppedOperations`
     * with `reason` (DroppedReason: one of the DropReason values, or the host's own
     * word of 1 to 64 UTF-16 units passed on as it is; anything else becomes
     * "unspecified"). An operation that is in flight AHEAD of the named one is
     * not touched: it is still waited for and answered by its own receipt. `revision` /
     * `state`: the confirmed state the host holds; a newer one than the surface's is taken
     * as a confirmed state from elsewhere (the rules of a snapshot, and its fence), an
     * equal or older one moves nothing. `draftOperations`: the edit as the host kept it,
     * handed on with the dropped entry for the person's draft. No STATE_DENIED: an id
     * that is not waiting is a STALE_RECEIPT and changes nothing.
     */
    | { type: "withdrawn"; operationId: string; reason: DroppedReason; draftOperations?: readonly StateOperation[]; revision: number; state: Record<string, JsonValue> }
  );

/** The answer to an emitAction. `state` (with `committedStateRevision`) is applied like a snapshot. */
export interface ResultReceipt extends ReceiptIdentity {
  requestId: string;
  status: string;
  committedStateRevision?: number;
  state?: Record<string, JsonValue>;
}

// ---- host interfaces ---------------------------------------------------------------------

/** Timers of the host, for a surface that arms itself (optional) and for coalescePerFrame. */
export interface HostScheduler {
  setTimer(callback: () => void, ms: number): unknown;
  clearTimer(id: unknown): void;
  requestFrame(callback: () => void): number;
  cancelFrame(id: number): void;
}

export interface SurfaceHost {
  /** A monotonic clock in ms. The guest's `performance.now()` and timer deadlines follow
   *  it (minus the time the surface spent frozen, see setVisibility). */
  now(): number;
  /** console.* of the guest, and the guest runtime's own warnings. */
  log?(level: string, message: string): void;
  /** With it the surface runs its own ticks (a frame callback or one timer to the next
   *  deadline) and hands the results to `onFrame`. Without it the host calls `tick()`. */
  scheduler?: HostScheduler;
  /** A result that did not come back from a call of the host: a self-armed tick, or the
   *  deferred run of a coalescing policy. */
  onFrame?(result: FrameResult): void;
  /**
   * Remote resources are denied by default: a URL the page would load (an image, a
   * poster, a media source) is in a tree only when this returns a URL for it, and then
   * the URL it returns is the one in the tree (the host's proxy, or the same URL when it
   * allows it). null / undefined: RESOURCE_BLOCKED, and an image is replaced by its alt
   * text. Synchronous; called while a frame is validated. CSS never loads anything.
   */
  resolveResource?(url: string, kind: ResourceKind): string | null | undefined;
  /** What a resolved URL may be and the trusted base of relative paths (@genui/validator,
   *  ResourcePolicy): https without credentials by default; http origins, blob URLs of
   *  this surface and a resourceBase only when listed here. */
  resourcePolicy?: ResourcePolicy;
  /** web-open/1: the host's published classes (ValidateOptions.publicClasses). Every other
   *  guest class is namespaced to the surface. */
  publicClasses?: Readonly<Record<string, string>>;
  /** The digest of a source, in the form the host passes to finishSource (synchronous). */
  digest?(source: string): string;
  /** Ids for operations and requests: unique across mounts and reloads (a random id, or
   *  the host's own sequence). Default: `<sessionInstanceId>.<n>`, the session instance id
   *  being unrepeatable (random, made in prepare()) and n one counter for all surfaces of
   *  that prepare(). An id that is not a non-empty string of at most 200 characters, or
   *  that this surface already used, is refused: the write / action is then unavailable
   *  (UNSUPPORTED_CAPABILITY) rather than sent under an id that could collide. */
  newId?(kind: "operation" | "request"): string;
}

export interface SurfaceLimits {
  /** QuickJS memory limit of the surface's runtime, bytes. Default 32 MiB (the prototype's, which was shared). */
  memoryBytes?: number;
  /** Default 256 KiB. */
  stackBytes?: number;
  /** One guest call (load / render / dispatch / tick), ms. Default 50: a stop for runaway code, not a frame budget. */
  callBudgetMs?: number;
  /** Characters of source one revision may have. Default 262144. */
  maxSourceChars?: number;
  /** Unconfirmed shared-state operations. Default 32. */
  maxPendingOperations?: number;
  /** Requests (actions) without a result. Default 32. */
  maxPendingRequests?: number;
  /** UTF-8 bytes of one frame's JSON text; a larger frame is refused before it is parsed. Default 1 MiB. */
  maxFrameBytes?: number;
  /** How far the guest's clock jumps when the surface becomes visible again, at most.
   *  Default 0: the clock goes on from the point where it stopped. A host may choose a
   *  value in 0..1000 ms (anything else is brought into that range) and says so in its
   *  manifest; an overdue interval still runs once, not once per missed period. */
  maxCatchUpMs?: number;
}

export interface CompilerFeatures {
  /** Statements are compiled and run once; a chunk that changes no code skips the guest. Default true. */
  incremental?: boolean;
  /** Cache cells and tree references while streaming (the prototype's "stream-cache"). Default false. */
  cells?: boolean;
}

export interface SurfaceOptions {
  surfaceId: string;
  surfaceGeneration?: number;
  catalog: Catalog;
  /** The surface's profile, fixed here for its whole life: "portable/1" (default) or
   *  "web-open/1" (lower-case tags are HTML / SVG elements under the catalog's open
   *  policy, or the protocol's default floor when the catalog has none). */
  profile?: Profile;
  /** "portable/1" only: the version of the portable primitives this surface draws, fixed
   *  here for its whole life. Default "portable-primitives/1"; "portable-primitives/2"
   *  adds a span's group opacity. The host names a version its renderer draws (and, for
   *  a tree that leaves this host, one the other end lists too). A version this session
   *  does not know is a ConfigurationError at createSurface, never another version. */
  primitivesVersion?: PrimitivesVersion;
  /** Named capabilities. `false` switches an implemented one off (sharedState, reply,
   *  openLink): the program's request is then EFFECT_SUPPRESSED. A name this session
   *  does not implement (useAction, actionResults, modules, reducedMotion, anything
   *  else) is answered with an UNSUPPORTED_CAPABILITY diagnostic on the first call and is
   *  false in `surface.capabilities()`: it is never accepted and ignored. */
  capabilities?: Record<string, unknown>;
  /**
   * Which of the surface's effects the host EXECUTES (ruling 15(8)): `state` (proposeState
   * / initState go to a host that answers with receipts), `action` (emitAction),
   * `navigation` (navigate). `false`: there is no such host adapter. The request is then
   * not emitted and not accepted locally: UNSUPPORTED_CAPABILITY, a shared value the
   * handler set is taken back, `surface.capabilities()` says false. Local state (useState,
   * useReducer, timers) is not affected.
   *
   * Default: all true. The session cannot see whether its caller executes the effects it
   * is handed (they are data in FrameResult.effects); a caller that does not must say so
   * here. `SproutSurface` sets each from the adapter functions its host gave.
   */
  adapters?: { state?: boolean; action?: boolean; navigation?: boolean };
  /**
   * What the host GUARANTEES about its state store (ruling 5). `revisionFence: true`:
   * every write of this surface is one monotonic compare-and-set on the state revision,
   * and a request repeated with the same id is never executed twice. Only then may a
   * confirmed snapshot of a revision strictly greater than an unanswered request's
   * expected revision release that request (it can no longer add a write after the
   * snapshot): its dependent overlay is withdrawn, new interactions start from the
   * confirmed base, and its late receipt is only reconciled (it moves nothing back and
   * brings no old value back). Default false: an unanswered request blocks later writes
   * until it is answered, however long that takes; no local timeout releases it.
   */
  stateGuarantees?: { revisionFence?: boolean };
  /** The confirmed shared state, when the host has it already. Default: revision 0, {}. */
  initialState?: { revision: number; state: Record<string, JsonValue> };
  /** The version of the shared state's shape, echoed in initState. Default 1. */
  stateSchemaVersion?: number;
  limits?: SurfaceLimits;
  host: SurfaceHost;
  /** Default: immediate(). */
  scheduling?: SchedulingPolicy;
  compiler?: CompilerFeatures;
  /** Prefix of the ids the validator writes. Default "gu-". */
  idPrefix?: string;
}

export interface Visibility {
  visible: boolean;
  foreground: boolean;
  /**
   * The host's trusted motion policy (it reads the platform's preference, or its own
   * setting): true = reduce. The guest's requestAnimationFrame queue is then paused
   * (callbacks are not run and nothing is replayed when it ends; setTimeout /
   * setInterval go on) and useReducedMotion() is true, so a program can draw a static
   * pose. A change renders at once. What CSS and SVG animation do is the renderer's.
   * This covers the MANAGED animation paths only: a program can still change what it
   * draws from a timer.
   */
  reducedMotion: boolean;
}

export interface SurfaceSchedule {
  /** The guest waits for a frame callback. */
  frame: boolean;
  /** The next timer deadline on the host's clock (`host.now()`), or null. */
  nextAt: number | null;
  /** Timers are paused for being over their budget until this time on the host's clock; 0 when not. */
  pausedUntil: number;
  /** Ticks do not run: the surface is not visible or not in the foreground. */
  frozen: boolean;
}

/**
 * An event of the committed frame: which node, which event, the binding it had there,
 * and the handler's arguments. THE one form (SPEC section 15, item 10): surfaceId +
 * surfaceGeneration (the surface's own when left out), epoch, frameRevision, nodeId, name,
 * handler, args. `args` is always an array (absent = []); an event-like value in it is
 * `{ $event: fields }`. Each event has one argument schema (@genui/protocol events.ts);
 * arguments that do not fit refuse the whole dispatch with INVALID_EVENT and the guest is
 * not called: nothing is cut or partly passed.
 */
export interface DispatchInput extends SurfaceEvent {
  args?: readonly unknown[];
}

export interface Surface {
  setSource(input: { revision: number; source: string; finished?: boolean }): FrameResult;
  appendSource(input: { revision: number; offset: number; text: string }): FrameResult;
  finishSource(input: { revision: number; digest?: string; length?: number }): FrameResult;
  /**
   * The unfinished revision will not be completed: its transport was cancelled (a
   * person's Stop, the server's cancellation) or failed (a network error, a deadline,
   * the end of the response without the explicit completion). Terminal for the
   * revision: status "cancelled" / "error", the last preview stays as a read-only
   * picture (inert), no timer runs, nothing is sent; SOURCE_ABANDONED says so once. Text
   * or a completion that arrives for this revision afterwards (a late event of the old
   * stream) is refused with SOURCE_ABANDONED and changes nothing: it can never finish
   * it. A new source revision starts normally. A finished revision cannot be abandoned
   * (SOURCE_STALE); a repeated call is a no-op.
   */
  abandonSource(input: { revision: number; state: "cancelled" | "error"; message?: string }): FrameResult;
  dispatch(input: DispatchInput): FrameResult;
  tick(nowMs?: number): FrameResult;
  setVisibility(visibility: Partial<Visibility>): FrameResult;
  applyState(receipt: StateReceipt): FrameResult;
  applyResult(receipt: ResultReceipt): FrameResult;
  dispose(): void;
  /** The last frame that came out, or null. */
  current(): SurfaceFrame | null;
  status(): SurfaceStatus;
  /** See FrameResult.inert. */
  inert(): boolean;
  inertReason(): InertReason | null;
  /** What this surface can do: every known capability, true only when it is implemented
   *  and not switched off. */
  capabilities(): Record<string, boolean>;
  schedule(): SurfaceSchedule;
  /**
   * The diagnostics that repeat, merged: a timer callback that throws and the timer cap
   * are a diagnostic of a FrameResult the first time only (per guest instance, which is
   * per source revision: a new revision, and the instance a finish makes, start empty);
   * every later one only raises `count` here. The guest runtime keeps the table and
   * bounds it (32 entries, 300 UTF-16 units of text each, 8192 UTF-8 bytes in all):
   * `suppressed` counts the reports that did not fit and were neither stored nor
   * reported. Read it when the counts are shown; it runs nothing of the program.
   */
  repeatedDiagnostics(): RepeatedDiagnostics;
  /** Unconfirmed operations, oldest first: the one that is out (`sent`) and the ones that
   *  wait behind it, shown locally. */
  pendingOperations(): { operationId: string; baseRevision: number; operations: StateOperation[]; sent: boolean }[];
  /** The request that is out without an answer (after an `uncertain` receipt), with the
   *  id and the body it was sent with; null when there is none. */
  uncertainOperation(): { operationId: string; baseRevision: number; operations: StateOperation[]; attempts: number; withdrawn: boolean } | null;
  /**
   * The retry entry (ruling 5): sends the uncertain request AGAIN as it was: the same
   * operationId, the same baseRevision, the same operations (a proposeState effect in
   * the result). Never a new id, never a recomputed body. The host's store answers a
   * repeated id from its record. Nothing happens when no request is uncertain.
   * The whole effect is the one of the first send, also its envelope: after a source
   * switch the retry still carries the sourceRevision of the program that wrote it.
   * (At a source switch the old program's unconfirmed writes lose their overlay and are
   * handed back as droppedOperations with STATE_CONFLICT; what was not sent is never
   * sent; the one request that is out is still waited for and only reconciled.)
   */
  retryState(): FrameResult;
  /** QuickJS's account of the surface's runtime: bytes in use, and its limit. */
  memory(): { used: number; limit: number };
}

// ---- prepare -----------------------------------------------------------------------------

/** Makes the guest of one surface. The default is @genui/runtime's QuickJS (wasm, or
 *  asm.js as its fallback) with a runtime per surface; another engine implements this. */
export interface GuestRuntimeFactory {
  createGuest(hostNames: string[], callbacks: BlockCallbacks, options: BlockOptions): SandboxBlock;
  /** For reports: which engine this is. */
  readonly engine: string;
  /** false: guests share one runtime (limits are then shared too). */
  readonly isolated: boolean;
  /** Which guest runtime script the guests evaluate, when the factory knows (the default
   *  factory: @genui/runtime's canonical asset, dist/guest-runtime.js). */
  readonly guestRuntime?: GuestRuntimeIdentity;
}

/** The identity of a guest runtime script: its version (package version + the digest's
 *  first 12 characters), the sha256 of its bytes, and the host ABI it expects. */
export interface GuestRuntimeIdentity {
  readonly guestRuntimeVersion: string;
  readonly sha256: string;
  readonly abiVersion: number;
  /** true: prepare() computed the digest of the script it evaluates and it is `sha256`.
   *  false / absent: not verified here (no WebCrypto digest on this platform, or an
   *  injected factory); `sha256` is then only what the build says. */
  readonly digestVerified?: boolean;
}

export interface CompilerApi {
  StreamCompiler: typeof import("@genui/compiler").StreamCompiler;
  compileStrict: typeof import("@genui/compiler").compileStrict;
  /** The way back from a place in compileStrict's code to the source: the line of a
   *  RUNTIME_ERROR. A compiler without it gives such diagnostics no line. */
  sourcePositionOf?: typeof import("@genui/compiler").sourcePositionOf;
}

export interface PrepareOptions {
  /** The page's budget for guest instances, across every surface of this prepare(). A
   *  finishSource that must run the strict program in a new instance needs room for a
   *  second one for the moment of the switch: without it the finish fails with
   *  LIMIT_EXCEEDED (final-invalid) instead of going over. createSurface throws
   *  BudgetError. Default: no budget (unlimited). */
  budget?: { maxGuests?: number; maxGuestMemoryBytes?: number };
  /** The unrepeatable id of this session instance, in front of every default operation /
   *  request id. Default: 128 random bits from the platform's crypto. Where there is no
   *  crypto and none is given, default ids are unavailable (see SurfaceHost.newId). */
  sessionInstanceId?: string;
  /** Passed to @genui/runtime's initEngine (wasm URL, forced asm.js). */
  engine?: EngineOptions;
  /** Use this instead of the QuickJS of @genui/runtime (nothing of it is loaded then). */
  runtime?: GuestRuntimeFactory | (() => Promise<GuestRuntimeFactory>);
  /** Default: @genui/compiler, running in the host's JS engine. */
  compiler?: CompilerApi;
}

export interface Prepared {
  /** See PrepareOptions.sessionInstanceId; null when default ids are unavailable. */
  readonly sessionInstanceId: string | null;
  readonly engine: string;
  readonly isolated: boolean;
  /** ms `prepare` took. */
  readonly prepareMs: number;
  /** The guest runtime the surfaces of this prepare() run on; null when an injected
   *  factory does not say. For a host's manifest and for comparing with another host. */
  readonly guestRuntime: GuestRuntimeIdentity | null;
  createSurface(options: SurfaceOptions): Surface;
}
