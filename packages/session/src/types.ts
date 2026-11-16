/**
 * The public types of @genui/session. Everything here is plain data or a small host
 * interface; nothing refers to React, the DOM, a socket or a message id.
 */
import type { Catalog, Diagnostic, DiagnosticCode, DiagnosticPhase, JsonValue, PROTOCOL, VNode } from "@genui/protocol";
import type { BlockCallbacks, BlockOptions, EngineOptions, SandboxBlock } from "@genui/runtime";
import type { TreeStats } from "@genui/validator";
import type { SurfaceEvent } from "./eventValidity";
import type { SchedulingPolicy } from "./scheduling";

// ---- diagnostics ---------------------------------------------------------------------

/** Codes the session makes that are not in the closed list of genui.tree/1 (they never
 *  travel inside a frame; see NOTES.md, DECISION NEEDED). */
export const SESSION_DIAGNOSTIC_CODES = [
  /** appendSource skipped text: `offset` is past what the surface has. Nothing was applied. */
  "SOURCE_GAP",
  /** The text does not continue the revision's source: an edit needs a new revision. */
  "SOURCE_CONFLICT",
  /** An older revision, or more text for a revision that was finished. */
  "SOURCE_STALE",
  "SOURCE_TOO_LARGE",
  /** finishSource: the length or digest the host gave is not that of the text received. */
  "SOURCE_DIGEST_MISMATCH",
  /** finishSource got a digest and the host gave no `digest` function: it was not checked. */
  "SOURCE_DIGEST_UNCHECKED",
  /** dispatch: the handler is not one of the tree the surface holds now. */
  "STALE_EVENT",
  /** A receipt for an operation / request the surface does not wait for, or an older state. */
  "STALE_RECEIPT",
  /** The surface is disposed: the call did nothing. */
  "SURFACE_DISPOSED",
  /** The guest asked for something that leaves the sandbox where that is not allowed
   *  (streaming preview, render, module body, a timer for an action): dropped, not queued. */
  "EFFECT_SUPPRESSED",
  "STATE_CONFLICT",
  "STATE_DENIED",
  /** More than `maxPendingOperations` unconfirmed writes: this one was not taken. */
  "STATE_QUEUE_FULL",
  /** raft.openLink with a URL that is not http(s). */
  "LINK_BLOCKED",
  /** tick while the surface is not visible / not in the foreground: nothing ran. */
  "NOT_VISIBLE",
] as const;
export type SessionDiagnosticCode = (typeof SESSION_DIAGNOSTIC_CODES)[number];
export type SessionDiagnosticPhase = DiagnosticPhase | "source" | "state";

export interface SessionDiagnostic extends Omit<Diagnostic, "code" | "phase"> {
  code: DiagnosticCode | SessionDiagnosticCode;
  phase: SessionDiagnosticPhase;
}

// ---- frames ---------------------------------------------------------------------------

/** The complete envelope: the guest's fields and the ones the session stamps. */
export interface SurfaceEnvelope {
  protocol: typeof PROTOCOL;
  surfaceId: string;
  /** The host's persistent generation of this surface id, echoed (absent when not given). */
  surfaceGeneration?: number;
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
  /** finishSource: the complete source does not compile (or is not the source that was
   *  sent). The last valid tree stays; it is a preview, not the product. */
  | "final-invalid"
  /** The finished program compiled but could not be loaded or rendered. */
  | "error"
  | "disposed";

export interface FrameResult {
  /** A new frame came out of this call. false: the tree the host holds stays as it is. */
  changed: boolean;
  /** The new frame; null exactly when `changed` is false. */
  frame: SurfaceFrame | null;
  diagnostics: SessionDiagnostic[];
  /** What the guest asked of the host in this call. Data: the session executes none of it. */
  effects: Effect[];
  status: SurfaceStatus;
  /** With a coalescing policy: the source was taken, its frame comes through `host.onFrame`. */
  deferred?: boolean;
}

// ---- effects ---------------------------------------------------------------------------

export interface StateOperation {
  op: "set";
  key: string;
  value: JsonValue;
}

export type Effect =
  /** A useSharedState setter ran. `baseRevision`: the confirmed revision the surface held. */
  | { type: "proposeState"; surfaceId: string; surfaceGeneration?: number; sourceRevision: number; operationId: string; baseRevision: number; operations: StateOperation[] }
  /** Once after a successful finishSource while no saved state exists (revision 0): the
   *  defaults of the program's useSharedState keys, for a create-if-absent. */
  | { type: "initState"; surfaceId: string; surfaceGeneration?: number; sourceRevision: number; expectedRevision: 0; state: Record<string, JsonValue> }
  /** raft.reply(text) -> action "reply", payload { text }. */
  | { type: "emitAction"; surfaceId: string; surfaceGeneration?: number; sourceRevision: number; action: string; requestId: string; expectedStateRevision: number; payload: JsonValue }
  /** raft.openLink(url), http(s) only. */
  | { type: "navigate"; surfaceId: string; url: string };

/** What the host answers a proposeState / initState with, or a state someone else saved. */
export type StateReceipt =
  | { type: "accepted"; operationId: string; revision: number; state: Record<string, JsonValue> }
  | { type: "conflict"; operationId: string; revision: number; state: Record<string, JsonValue> }
  | { type: "denied"; operationId: string; code: string }
  | { type: "snapshot"; revision: number; state: Record<string, JsonValue> };

/** The answer to an emitAction. `state` (with `committedStateRevision`) is applied like a snapshot. */
export interface ResultReceipt {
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
  /** The digest of a source, in the form the host passes to finishSource (synchronous). */
  digest?(source: string): string;
  /** Ids for operations and requests. Default: `<surfaceId>/<n>`, unique within this mount only. */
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
  /** How far the guest's clock jumps when the surface becomes visible again, at most. Default 1000 ms. */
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
  /** Reserved: named capabilities the host grants. Not read yet (see NOTES.md). */
  capabilities?: Record<string, unknown>;
  /** The confirmed shared state, when the host has it already. Default: revision 0, {}. */
  initialState?: { revision: number; state: Record<string, JsonValue> };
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

/** An event of the committed frame: which node, which event, and the binding it had there. */
export interface DispatchInput extends SurfaceEvent {
  /** The fields of an input / pointer / key event (`value`, `checked`, `key`, ...). */
  event?: unknown;
  /** Instead of `event`: the plain arguments of a component event (`onCheckedChange(true)`). */
  args?: readonly unknown[];
}

export interface Surface {
  setSource(input: { revision: number; source: string; finished?: boolean }): FrameResult;
  appendSource(input: { revision: number; offset: number; text: string }): FrameResult;
  finishSource(input: { revision: number; digest?: string; length?: number }): FrameResult;
  dispatch(input: DispatchInput): FrameResult;
  tick(nowMs?: number): FrameResult;
  setVisibility(visibility: Partial<Visibility>): FrameResult;
  applyState(receipt: StateReceipt): FrameResult;
  applyResult(receipt: ResultReceipt): FrameResult;
  dispose(): void;
  /** The last frame that came out, or null. */
  current(): SurfaceFrame | null;
  status(): SurfaceStatus;
  schedule(): SurfaceSchedule;
  /** Operations sent as effects and not answered yet, oldest first. */
  pendingOperations(): { operationId: string; baseRevision: number; operations: StateOperation[] }[];
  /** QuickJS's account of the surface's runtime, bytes. */
  memory(): { used: number; malloc: number };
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
}

export interface CompilerApi {
  StreamCompiler: typeof import("@genui/compiler").StreamCompiler;
  compileStrict: typeof import("@genui/compiler").compileStrict;
}

export interface PrepareOptions {
  /** Passed to @genui/runtime's initEngine (wasm URL, forced asm.js). */
  engine?: EngineOptions;
  /** Use this instead of the QuickJS of @genui/runtime (nothing of it is loaded then). */
  runtime?: GuestRuntimeFactory | (() => Promise<GuestRuntimeFactory>);
  /** Default: @genui/compiler, running in the host's JS engine. */
  compiler?: CompilerApi;
}

export interface Prepared {
  readonly engine: string;
  readonly isolated: boolean;
  /** ms `prepare` took. */
  readonly prepareMs: number;
  createSurface(options: SurfaceOptions): Surface;
}
